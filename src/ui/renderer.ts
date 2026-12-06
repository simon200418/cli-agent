/**
 * Terminal renderer.
 *
 * The loop never writes to stdout itself; it goes through this. Output is
 * injectable so tests can assert on exact bytes, and every decoration
 * degrades to plain ASCII when the stream is not a TTY or NO_COLOR is set.
 */

import * as readline from "node:readline/promises";
import type { Interface as ReadlineInterface } from "node:readline/promises";

import {
  createColors,
  shouldUseColor,
  type ColorEnv,
  type Colors,
  type OutputLike,
} from "./colors.js";
import type {
  BannerInfo,
  CompactionEvent,
  Renderer,
  ToolResult,
  Usage,
} from "../types.js";

/**
 * Shown in place of a token or cost figure the provider never reported.
 * Deliberately not "0": an unknown rendered as a number is a false claim
 * about money.
 */
export const UNREPORTED = "not reported by this provider";

/**
 * Shown when token counts are known but the model's per-token price is not,
 * which is the case for any OpenRouter model outside the curated catalogue.
 * Printing a number we cannot stand behind would be worse than printing none.
 */
export const PRICE_UNKNOWN = "price unknown for this model";

export interface RendererOptions {
  /** Where rendered text goes. Defaults to process.stdout. */
  readonly out?: OutputLike;
  /** Where prompt()/confirm() read from. Defaults to process.stdin. */
  readonly input?: NodeJS.ReadableStream;
  /** Force colour on or off. Defaults to auto-detection. */
  readonly color?: boolean;
  /** Env used for NO_COLOR / FORCE_COLOR detection. Defaults to process.env. */
  readonly env?: ColorEnv;
  /** Max characters shown for a tool argument. */
  readonly argWidth?: number;
  /** Max characters shown for a tool result. */
  readonly outputWidth?: number;
}

const DEFAULT_ARG_WIDTH = 64;
const DEFAULT_OUTPUT_WIDTH = 200;
const ELLIPSIS = "...";

/** Argument names worth showing, most informative first. */
const PREFERRED_KEYS = [
  "command",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "query",
  "url",
  "name",
  "content",
  "text",
] as const;

/** Shorten to `max` characters, marking the cut. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max <= ELLIPSIS.length) return text.slice(0, max);
  return text.slice(0, max - ELLIPSIS.length) + ELLIPSIS;
}

/** Collapse newlines and runs of whitespace so a value fits on one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Pick the single most meaningful argument of a tool call. */
export function summarizeInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return oneLine(input);
  if (typeof input !== "object") return oneLine(String(input));

  const record = input as Record<string, unknown>;
  for (const key of PREFERRED_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return oneLine(value);
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value.length > 0) return oneLine(value);
  }
  try {
    return oneLine(JSON.stringify(record) ?? "");
  } catch {
    return "";
  }
}

/**
 * Drop a leading copy of the tool name from the tool's own summary line.
 *
 * Several tools prefix their `display` with their own name ("grep foo: 9
 * matches"), and the renderer already prints the name, so without this the
 * line reads `ok grep grep foo: 9 matches`. Only a name followed by a
 * separator counts, so `read_file_list` is never mistaken for `read_file`.
 */
export function stripLeadingToolName(name: string, body: string): string {
  if (name.length === 0 || !body.startsWith(name)) return body;
  const rest = body.slice(name.length);
  if (rest.length === 0) return "";
  if (!/^[\s:]/.test(rest)) return body;
  return rest.replace(/^[\s:]+/, "");
}

const MAX_STACK_FRAMES = 4;

/** Headline plus at most a few stack frames; a full stack drowns the log. */
function formatError(error: unknown): { headline: string; frames: string[] } {
  if (error instanceof Error) {
    const headline = `${error.name}: ${error.message}`;
    const frames = (error.stack ?? "")
      .split("\n")
      .filter((l) => l.trimStart().startsWith("at "))
      .slice(0, MAX_STACK_FRAMES)
      .map((l) => l.trim());
    return { headline, frames };
  }
  if (typeof error === "string") return { headline: error, frames: [] };
  try {
    return { headline: JSON.stringify(error) ?? String(error), frames: [] };
  } catch {
    return { headline: String(error), frames: [] };
  }
}

class TerminalRenderer implements Renderer {
  private readonly out: OutputLike;
  private readonly input: NodeJS.ReadableStream;
  private readonly colors: Colors;
  private readonly argWidth: number;
  private readonly outputWidth: number;
  /** True when the cursor sits at column 0, so we know when to break a line. */
  private atLineStart = true;
  private rl: ReadlineInterface | null = null;
  private closed = false;

  constructor(options: RendererOptions = {}) {
    this.out = options.out ?? process.stdout;
    this.input = options.input ?? process.stdin;
    const enabled =
      options.color ?? shouldUseColor(this.out, options.env ?? process.env);
    this.colors = createColors(enabled);
    this.argWidth = options.argWidth ?? DEFAULT_ARG_WIDTH;
    this.outputWidth = options.outputWidth ?? DEFAULT_OUTPUT_WIDTH;
  }

  // -- low level ----------------------------------------------------------

  private write(text: string): void {
    if (text.length === 0) return;
    this.out.write(text);
    this.atLineStart = text.endsWith("\n");
  }

  private line(text = ""): void {
    this.write(`${text}\n`);
  }

  /** Break the current line if streamed text left the cursor mid-line. */
  private ensureLineStart(): void {
    if (!this.atLineStart) this.write("\n");
  }

  // -- Renderer -----------------------------------------------------------

  assistantDelta(text: string): void {
    // Straight through: no buffering, no per-chunk newline.
    this.write(text);
  }

  assistantEnd(): void {
    this.ensureLineStart();
  }

  toolStart(name: string, input: unknown): void {
    this.ensureLineStart();
    const c = this.colors;
    const arg = truncate(summarizeInput(input), this.argWidth);
    const head = `${c.cyan("*")} ${c.bold(name)}`;
    this.line(arg.length > 0 ? `${head} ${c.dim(arg)}` : head);
  }

  toolEnd(name: string, result: ToolResult): void {
    this.ensureLineStart();
    const c = this.colors;
    const mark = result.ok ? c.green("ok") : c.red("FAILED");
    const raw = result.display ?? result.output;
    const body = truncate(
      stripLeadingToolName(name, oneLine(raw ?? "")),
      this.outputWidth,
    );
    const head = `  ${mark} ${c.dim(name)}`;
    this.line(body.length > 0 ? `${head} ${c.dim(body)}` : head);
  }

  log(message: string): void {
    // Deliberately unlike toolStart: a progress note is something a tool
    // says while it runs, not a tool call of its own.
    this.ensureLineStart();
    const c = this.colors;
    const body = oneLine(message);
    if (body.length === 0) return;
    this.line(`  ${c.dim("-")} ${c.dim(body)}`);
  }

  banner(info: BannerInfo): void {
    this.ensureLineStart();
    const c = this.colors;
    const window = `${Math.round(info.contextWindow / 1000)}k ctx`;
    this.line(
      `${c.bold("cli-agent")} ${c.cyan(`${info.provider}/${info.model}`)} ${c.dim(window)}`,
    );
    const guard = info.autoApprove
      ? c.yellow("auto-approve ON (--yes): tools run without confirmation")
      : c.dim("confirmations on");
    this.line(`  ${c.dim(info.cwd)}  ${guard}`);
  }

  compaction(event: CompactionEvent): void {
    this.ensureLineStart();
    const c = this.colors;
    const saved = event.tokensBefore - event.tokensAfter;
    const pct =
      event.tokensBefore > 0
        ? Math.round((saved / event.tokensBefore) * 100)
        : 0;
    const rule = "-".repeat(60);
    this.line(c.yellow(rule));
    this.line(
      c.yellow(
        `${c.bold("CONTEXT COMPACTED")}  ${event.droppedMessages} message(s) dropped`,
      ),
    );
    this.line(
      c.yellow(
        `  tokens ${event.tokensBefore} -> ${event.tokensAfter} (${saved} saved, ${pct}%)`,
      ),
    );
    this.line(c.yellow(rule));
  }

  error(error: unknown): void {
    this.ensureLineStart();
    const { headline, frames } = formatError(error);
    this.line(`${this.colors.red("error:")} ${headline}`);
    for (const frame of frames) {
      this.line(this.colors.dim(`    ${frame}`));
    }
  }

  sessionSummary(usage: Usage, compactions: number): void {
    this.ensureLineStart();
    const c = this.colors;
    const rows: Array<readonly [string, string]> = [];

    // A session where the model was called but no call reported usage knows
    // nothing about what it spent. Printing 0 there would read as "this was
    // free", which is the one thing a cost display must never get wrong, so
    // the unknown is stated instead.
    if (usage.reportedCalls === 0 && usage.unreportedCalls > 0) {
      rows.push(["input tokens", UNREPORTED]);
      rows.push(["output tokens", UNREPORTED]);
      rows.push(["total cost", UNREPORTED]);
    } else {
      rows.push(["input tokens", String(usage.inputTokens)]);
      if (usage.cachedInputTokens > 0) {
        // Indented because it is a subset of the line above, not an addition
        // to it; most providers bill cached input at a reduced rate.
        rows.push(["  of which cached", String(usage.cachedInputTokens)]);
      }
      rows.push(["output tokens", String(usage.outputTokens)]);
      // A pass-through OpenRouter model has no published price at resolve
      // time, so the registry hands us NaN rather than a zero that would read
      // as "free". Say that in words; "$NaN" is honest but looks like a crash.
      rows.push([
        "total cost",
        Number.isFinite(usage.costUsd)
          ? `$${usage.costUsd.toFixed(4)}`
          : PRICE_UNKNOWN,
      ]);
      // A partial report is still an undercount; say by how many calls.
      if (usage.unreportedCalls > 0) {
        rows.push([
          "usage missing",
          `${usage.unreportedCalls} of ${usage.reportedCalls + usage.unreportedCalls} calls`,
        ]);
      }
    }
    rows.push(["compactions", String(compactions)]);

    const labelWidth = rows.reduce((max, row) => Math.max(max, row[0].length), 0);
    this.line(c.bold("session summary"));
    for (const [label, value] of rows) {
      this.line(`  ${label.padEnd(labelWidth)}  ${c.bold(value)}`);
    }
  }

  async prompt(): Promise<string | null> {
    const answer = await this.ask(this.colors.cyan("> "));
    if (answer === null) return null;
    const trimmed = answer.trim();
    if (trimmed === "/exit" || trimmed === "/quit") return null;
    return trimmed;
  }

  async confirm(summary: string): Promise<boolean> {
    // Destructive actions run through here, so anything but an explicit
    // yes means no: EOF, a blank line, or a closed stream all decline.
    const answer = await this.ask(`${summary} ${this.colors.dim("[y/N]")} `);
    if (answer === null) return false;
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  }

  close(): void {
    this.closed = true;
    if (this.rl !== null) {
      this.rl.close();
      this.rl = null;
    }
  }

  // -- input --------------------------------------------------------------

  /**
   * Lines read ahead of the question that wants them. Piped stdin arrives in
   * bursts, so without this queue every line after the first would be lost.
   */
  private readonly lines: string[] = [];
  private readonly waiting: Array<(line: string | null) => void> = [];
  private eof = false;

  private readlineInterface(): ReadlineInterface {
    if (this.rl === null) {
      this.rl = readline.createInterface({
        input: this.input,
        output: this.out as unknown as NodeJS.WritableStream,
        terminal: this.out.isTTY === true,
      });
      this.rl.on("line", (line: string) => {
        const waiter = this.waiting.shift();
        if (waiter) waiter(line);
        else this.lines.push(line);
      });
      this.rl.once("close", () => {
        this.eof = true;
        this.rl = null;
        let waiter = this.waiting.shift();
        while (waiter) {
          waiter(null);
          waiter = this.waiting.shift();
        }
      });
    }
    return this.rl;
  }

  /** Ask one question. Resolves null on EOF, close, or any read error. */
  private ask(query: string): Promise<string | null> {
    if (this.closed) return Promise.resolve(null);
    const rl = this.readlineInterface();
    // setPrompt + prompt keeps readline aware of the prompt width, so line
    // editing and redraws stay aligned on a TTY.
    rl.setPrompt(query);
    rl.prompt();
    this.atLineStart = true;

    const buffered = this.lines.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    if (this.eof) return Promise.resolve(null);

    return new Promise<string | null>((resolve) => {
      this.waiting.push(resolve);
    });
  }
}

export function createRenderer(options: RendererOptions = {}): Renderer {
  return new TerminalRenderer(options);
}
