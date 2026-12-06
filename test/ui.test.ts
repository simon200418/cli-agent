import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";

import {
  createRenderer,
  truncate,
  summarizeInput,
  stripLeadingToolName,
} from "../src/ui/index.js";
import {
  createColors,
  shouldUseColor,
  stripAnsi,
  type OutputLike,
} from "../src/ui/colors.js";
import { UNREPORTED } from "../src/ui/renderer.js";
import type { Renderer, Usage } from "../src/types.js";

/**
 * A Usage with the reporting bookkeeping filled in. Defaults to "the
 * provider reported one call", which is the ordinary case.
 */
function usage(partial: Partial<Usage>): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    costUsd: 0,
    reportedCalls: 1,
    unreportedCalls: 0,
    ...partial,
  };
}

/** Collects everything the renderer writes. Never touches real stdout. */
class Spy implements OutputLike {
  readonly chunks: string[] = [];
  readonly isTTY: boolean;

  constructor(isTTY = false) {
    this.isTTY = isTTY;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  get text(): string {
    return this.chunks.join("");
  }
}

function make(options: {
  color?: boolean;
  argWidth?: number;
  outputWidth?: number;
} = {}): { r: Renderer; out: Spy } {
  const out = new Spy();
  const r = createRenderer({ out, color: options.color ?? false, ...options });
  return { r, out };
}

/** A real Writable plus a scripted stdin, for prompt()/confirm(). */
function makeIo(lines: string[]): { r: Renderer; read(): string } {
  const chunks: string[] = [];
  const out = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  const input = Readable.from(lines);
  const r = createRenderer({ out, input, color: false });
  return { r, read: () => chunks.join("") };
}

// ---------------------------------------------------------------------------
// colors
// ---------------------------------------------------------------------------

test("shouldUseColor: off unless the stream is a TTY", () => {
  assert.equal(shouldUseColor(new Spy(false), {}), false);
  assert.equal(shouldUseColor(new Spy(true), {}), true);
  assert.equal(shouldUseColor(undefined, {}), false);
});

test("shouldUseColor: NO_COLOR wins over a TTY", () => {
  assert.equal(shouldUseColor(new Spy(true), { NO_COLOR: "1" }), false);
  assert.equal(shouldUseColor(new Spy(true), { NO_COLOR: "" }), true);
  assert.equal(
    shouldUseColor(new Spy(true), { NO_COLOR: "1", FORCE_COLOR: "1" }),
    false,
  );
});

test("shouldUseColor: FORCE_COLOR enables on a pipe, FORCE_COLOR=0 does not", () => {
  assert.equal(shouldUseColor(new Spy(false), { FORCE_COLOR: "1" }), true);
  assert.equal(shouldUseColor(new Spy(false), { FORCE_COLOR: "0" }), false);
});

test("createColors(false) is the identity", () => {
  const c = createColors(false);
  assert.equal(c.enabled, false);
  assert.equal(c.red("x"), "x");
  assert.equal(c.bold("x"), "x");
  assert.equal(createColors(true).red("x"), "\u001b[31mx\u001b[39m");
});

test("renderer writes no escape sequences when colour is disabled", () => {
  const { r, out } = make({ color: false });
  r.toolStart("read_file", { path: "src/types.ts" });
  r.toolEnd("read_file", { ok: true, output: "203 lines" });
  r.compaction({ droppedMessages: 12, tokensBefore: 90000, tokensAfter: 21000 });
  r.error(new Error("boom"));
  r.sessionSummary(usage({ inputTokens: 1, outputTokens: 2, costUsd: 3 }), 1);
  assert.equal(out.text.includes("\u001b["), false);
  assert.equal(stripAnsi(out.text), out.text);
});

test("renderer emits escape sequences when colour is enabled", () => {
  const { r, out } = make({ color: true });
  r.toolEnd("bash", { ok: false, output: "exit 1" });
  assert.ok(out.text.includes("\u001b["));
  assert.ok(stripAnsi(out.text).includes("FAILED"));
});

// ---------------------------------------------------------------------------
// truncation
// ---------------------------------------------------------------------------

test("truncate marks the cut and respects the budget", () => {
  assert.equal(truncate("short", 10), "short");
  assert.equal(truncate("abcdefghij", 10), "abcdefghij");
  assert.equal(truncate("abcdefghijk", 10), "abcdefg...");
  assert.equal(truncate("abcdefghijk", 10).length, 10);
  assert.equal(truncate("abc", 0), "");
  assert.equal(truncate("abcdef", 2), "ab");
});

test("summarizeInput picks the most meaningful argument", () => {
  assert.equal(summarizeInput({ path: "a.ts", offset: 3 }), "a.ts");
  assert.equal(summarizeInput({ offset: 3, command: "ls -la" }), "ls -la");
  assert.equal(summarizeInput({ weird: "value" }), "value");
  assert.equal(summarizeInput("raw\n  string"), "raw string");
  assert.equal(summarizeInput(undefined), "");
  assert.equal(summarizeInput({}), "{}");
});

test("toolStart is one line and truncates the argument", () => {
  const { r, out } = make({ argWidth: 20 });
  r.toolStart("bash", { command: "x".repeat(200) });
  const text = out.text;
  assert.equal(text.split("\n").filter((l) => l.length > 0).length, 1);
  assert.ok(text.includes("bash"));
  assert.ok(text.includes("..."));
  assert.ok(text.trimEnd().length < 60);
});

test("toolEnd prefers display over output and truncates", () => {
  const { r, out } = make({ outputWidth: 30 });
  r.toolEnd("read_file", {
    ok: true,
    output: "N".repeat(5000),
    display: "read 203 lines",
  });
  assert.ok(out.text.includes("read 203 lines"));
  assert.equal(out.text.includes("NNNN"), false);
  assert.ok(out.text.includes("ok"));

  const second = make({ outputWidth: 30 });
  second.r.toolEnd("bash", { ok: false, output: "E".repeat(500) });
  const line = second.out.text.trimEnd();
  assert.ok(line.includes("FAILED"));
  assert.ok(line.endsWith("..."));
  assert.ok(line.length < 80);
});

test("toolEnd does not repeat a tool name the summary already carries", () => {
  const { r, out } = make();
  r.toolEnd("grep", {
    ok: true,
    output: "...",
    display: "grep retry: 11 matches",
  });
  const line = out.text.trimEnd();
  assert.equal(line, "  ok grep retry: 11 matches");
  assert.equal(/grep.*grep/.test(line), false);
});

test("toolEnd keeps a summary that merely starts with similar letters", () => {
  const { r, out } = make();
  r.toolEnd("read_file", { ok: true, output: "read_files are fine" });
  assert.ok(out.text.includes("read_file read_files are fine"));
});

test("stripLeadingToolName only strips on a separator boundary", () => {
  assert.equal(stripLeadingToolName("grep", "grep x: 1 match"), "x: 1 match");
  assert.equal(stripLeadingToolName("grep", "grep: no matches"), "no matches");
  assert.equal(stripLeadingToolName("grep", "grepped the tree"), "grepped the tree");
  assert.equal(stripLeadingToolName("grep", "grep"), "");
  assert.equal(stripLeadingToolName("bash", "exit 0"), "exit 0");
});

test("log is a progress note, not a tool call", () => {
  const { r, out } = make();
  r.log("edited src/foo.ts");
  const line = out.text.trimEnd();
  assert.equal(line, "  - edited src/foo.ts");
  // The old behaviour printed this as a tool named "log".
  assert.equal(line.includes("* log"), false);
  assert.equal(line.startsWith("*"), false);
});

test("banner states provider, model, cwd, window and the --yes guard", () => {
  const { r, out } = make();
  r.banner({
    provider: "anthropic",
    model: "claude-opus-5",
    cwd: "/tmp/project",
    contextWindow: 200000,
    autoApprove: false,
  });
  const text = out.text;
  assert.ok(text.includes("anthropic/claude-opus-5"));
  assert.ok(text.includes("/tmp/project"));
  assert.ok(text.includes("200k ctx"));
  assert.ok(text.includes("confirmations on"));
  assert.equal(text.includes("--yes"), false);

  const second = make();
  second.r.banner({
    provider: "openai",
    model: "gpt-5",
    cwd: "/tmp/project",
    contextWindow: 400000,
    autoApprove: true,
  });
  assert.ok(second.out.text.includes("--yes"));
  assert.ok(second.out.text.toLowerCase().includes("auto-approve on"));
});

test("toolEnd collapses multi-line output onto one line", () => {
  const { r, out } = make();
  r.toolEnd("bash", { ok: true, output: "line one\nline two\n\nline three" });
  assert.equal(out.text.split("\n").filter((l) => l.length > 0).length, 1);
  assert.ok(out.text.includes("line one line two line three"));
});

// ---------------------------------------------------------------------------
// streaming
// ---------------------------------------------------------------------------

test("assistantDelta streams verbatim with no added newline", () => {
  const { r, out } = make();
  r.assistantDelta("Hello");
  r.assistantDelta(", world");
  assert.equal(out.text, "Hello, world");
  assert.deepEqual(out.chunks, ["Hello", ", world"]);
  r.assistantEnd();
  assert.equal(out.text, "Hello, world\n");
});

test("assistantEnd does not double a newline already written", () => {
  const { r, out } = make();
  r.assistantDelta("done\n");
  r.assistantEnd();
  assert.equal(out.text, "done\n");
});

test("toolStart breaks a half-written stream line first", () => {
  const { r, out } = make();
  r.assistantDelta("thinking");
  r.toolStart("bash", { command: "ls" });
  assert.ok(out.text.startsWith("thinking\n"));
});

// ---------------------------------------------------------------------------
// compaction + summary
// ---------------------------------------------------------------------------

test("compaction is loud and reports messages and tokens", () => {
  const { r, out } = make();
  r.compaction({ droppedMessages: 12, tokensBefore: 90000, tokensAfter: 21000 });
  const text = out.text;
  assert.ok(text.includes("COMPACTED"));
  assert.ok(text.includes("12 message(s) dropped"));
  assert.ok(text.includes("90000"));
  assert.ok(text.includes("21000"));
  assert.ok(text.includes("69000 saved"));
  assert.ok(text.includes("77%"));
  assert.ok(text.split("\n").length >= 4);
});

test("compaction survives a zero token count without dividing by zero", () => {
  const { r, out } = make();
  r.compaction({ droppedMessages: 0, tokensBefore: 0, tokensAfter: 0 });
  assert.ok(out.text.includes("0%"));
});

test("sessionSummary tabulates tokens, 4dp cost and compactions", () => {
  const { r, out } = make();
  r.sessionSummary(
    usage({ inputTokens: 123456, outputTokens: 7890, costUsd: 0.123456 }),
    3,
  );
  const text = out.text;
  assert.ok(text.includes("input tokens"));
  assert.ok(text.includes("123456"));
  assert.ok(text.includes("output tokens"));
  assert.ok(text.includes("7890"));
  assert.ok(text.includes("$0.1235"));
  assert.ok(/compactions\s+3/.test(text));
});

test("sessionSummary pads a whole-dollar cost to 4 decimals", () => {
  const { r, out } = make();
  r.sessionSummary(usage({ inputTokens: 0, outputTokens: 0, costUsd: 2 }), 0);
  assert.ok(out.text.includes("$2.0000"));
});

// A zero that means "unknown" is a false claim about money, so the two cases
// must not render alike. These assertions are the guard on that.

test("sessionSummary says so when no call reported usage", () => {
  const { r, out } = make();
  r.sessionSummary(usage({ reportedCalls: 0, unreportedCalls: 3 }), 0);
  const text = out.text;
  assert.ok(text.includes(UNREPORTED));
  assert.ok(/input tokens\s+not reported/.test(text));
  assert.ok(/output tokens\s+not reported/.test(text));
  assert.ok(/total cost\s+not reported/.test(text));
  // Crucially: no confident numbers anywhere in the token or cost rows.
  assert.equal(text.includes("$0.0000"), false);
  assert.equal(/input tokens\s+0/.test(text), false);
});

test("sessionSummary renders a true zero differently from an unknown", () => {
  const zero = make();
  zero.r.sessionSummary(
    usage({ inputTokens: 0, outputTokens: 0, costUsd: 0, reportedCalls: 1 }),
    0,
  );
  const unknown = make();
  unknown.r.sessionSummary(usage({ reportedCalls: 0, unreportedCalls: 1 }), 0);

  assert.ok(/input tokens\s+0/.test(zero.out.text));
  assert.ok(zero.out.text.includes("$0.0000"));
  assert.equal(zero.out.text.includes(UNREPORTED), false);
  assert.notEqual(zero.out.text, unknown.out.text);
});

test("sessionSummary flags a partial report rather than quietly undercounting", () => {
  const { r, out } = make();
  r.sessionSummary(
    usage({ inputTokens: 161, outputTokens: 17, reportedCalls: 2, unreportedCalls: 1 }),
    0,
  );
  assert.ok(out.text.includes("161"));
  assert.ok(/usage missing\s+1 of 3 calls/.test(out.text));
});

test("sessionSummary breaks out cached input only when there is some", () => {
  const withCache = make();
  withCache.r.sessionSummary(
    usage({ inputTokens: 161, outputTokens: 17, cachedInputTokens: 5 }),
    0,
  );
  assert.ok(/of which cached\s+5/.test(withCache.out.text));

  const without = make();
  without.r.sessionSummary(usage({ inputTokens: 161, outputTokens: 17 }), 0);
  assert.equal(without.out.text.includes("of which cached"), false);
});

test("error renders an Error and a non-Error alike", () => {
  const { r, out } = make();
  r.error(new Error("kaboom"));
  r.error("plain string");
  r.error({ code: 42 });
  assert.ok(out.text.includes("Error: kaboom"));
  assert.ok(out.text.includes("plain string"));
  assert.ok(out.text.includes("42"));
  // Stack is trimmed, not dumped whole.
  const frames = out.text.split("\n").filter((l) => l.trim().startsWith("at "));
  assert.ok(frames.length > 0 && frames.length <= 4);
});

// ---------------------------------------------------------------------------
// prompt / confirm
// ---------------------------------------------------------------------------

test("confirm defaults to NO on a bare newline", async () => {
  const io = makeIo(["\n"]);
  assert.equal(await io.r.confirm("delete src/"), false);
  assert.ok(io.read().includes("[y/N]"));
  io.r.close();
});

test("confirm defaults to NO on EOF", async () => {
  const io = makeIo([]);
  assert.equal(await io.r.confirm("delete src/"), false);
  io.r.close();
});

test("confirm defaults to NO on anything that is not yes", async () => {
  const io = makeIo(["maybe\n", "Y\n", "yes\n", "n\n"]);
  assert.equal(await io.r.confirm("q1"), false);
  assert.equal(await io.r.confirm("q2"), true);
  assert.equal(await io.r.confirm("q3"), true);
  assert.equal(await io.r.confirm("q4"), false);
  io.r.close();
});

test("confirm is NO after close", async () => {
  const io = makeIo(["y\n"]);
  io.r.close();
  assert.equal(await io.r.confirm("delete src/"), false);
});

test("prompt returns the trimmed line", async () => {
  const io = makeIo(["  fix the build  \n"]);
  assert.equal(await io.r.prompt(), "fix the build");
  io.r.close();
});

test("prompt returns null on EOF and on /exit", async () => {
  const eof = makeIo([]);
  assert.equal(await eof.r.prompt(), null);
  eof.r.close();

  const exit = makeIo(["/exit\n", "/quit\n"]);
  assert.equal(await exit.r.prompt(), null);
  assert.equal(await exit.r.prompt(), null);
  exit.r.close();
});

test("close is idempotent", () => {
  const io = makeIo(["x\n"]);
  io.r.close();
  io.r.close();
});
