/**
 * The compaction pipeline.
 *
 * Compaction is not one step. Context pressure comes in several shapes and
 * each has its own cheapest remedy, so the work is a list of *shapers* run in
 * ascending order of cost:
 *
 *   1. budget check  — is there pressure at all? If not, do nothing.
 *   2. snip          — one 200KB file read is not a history problem. Stub the
 *                      individual giants. No model call.
 *   3. microcompact  — drop runs of low-value turns (repeated greps, failed
 *                      commands) that carry no state. No model call.
 *   4. collapse      — summarise the oldest turns with the model. Costs money,
 *                      so it runs last and only if pressure remains.
 *
 * After every shaper the budget is re-checked and the pipeline stops as soon
 * as the conversation fits. That ordering is the whole point: the expensive
 * remedy is the last resort, not the first.
 *
 * Two invariants bind *every* shaper, not just collapse:
 *
 *   A. The system prompt survives verbatim. It is the agent's standing
 *      instructions; summarising it would change its behaviour mid-task.
 *   B. A tool call is never separated from its tool result. Providers reject
 *      an orphaned tool result and a dangling tool call alike, so the
 *      conversation is only ever cut on *block* boundaries.
 */

import type { ModelMessage } from "ai";
import { generateText } from "ai";
import type { ProviderSpec } from "../types.js";
import { messageToText } from "./tokens.js";

/** Marker wrapped around the synthetic summary, so it is legible in a log. */
export const SUMMARY_OPEN = "<conversation-summary>";
export const SUMMARY_CLOSE = "</conversation-summary>";

export const DEFAULT_PRESERVE_TURNS = 6;

/** A tool result longer than this is stubbed by the snip shaper. */
export const SNIP_CHAR_THRESHOLD = 6_000;
/** How much of a snipped result is kept as a reminder of what it was. */
const SNIP_KEEP_CHARS = 400;

/** Hard cap on how much old transcript is fed to the summariser, in chars. */
const TRANSCRIPT_CHAR_BUDGET = 60_000;
/** Per-message cap inside the transcript, so one huge dump cannot crowd it. */
const MESSAGE_CHAR_CAP = 4_000;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function roleOf(message: ModelMessage | undefined): string {
  return isRecord(message) && typeof message["role"] === "string"
    ? message["role"]
    : "";
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/** Tool call ids this message issues, and tool call ids it resolves. */
function toolIds(message: ModelMessage | undefined): {
  calls: string[];
  results: string[];
} {
  const calls: string[] = [];
  const results: string[] = [];
  if (!isRecord(message)) return { calls, results };
  const content: unknown = message["content"];
  if (!Array.isArray(content)) return { calls, results };

  for (const part of content) {
    if (!isRecord(part)) continue;
    const id = part["toolCallId"];
    if (typeof id !== "string") continue;
    if (part["type"] === "tool-call") calls.push(id);
    else if (part["type"] === "tool-result") results.push(id);
  }
  return { calls, results };
}

/**
 * Split a conversation into atomic blocks. A block is the smallest run of
 * messages that may not be cut apart: an assistant message that issues tool
 * calls stays glued to every message that resolves them, and a stray tool
 * message is glued to whatever precedes it.
 *
 * Returned as index ranges so callers can slice the original array. Every
 * shaper that removes messages removes whole blocks, which is what makes
 * invariant B hold by construction rather than by inspection.
 */
export function segmentIntoBlocks(
  messages: readonly ModelMessage[],
): Array<{ start: number; end: number }> {
  const blocks: Array<{ start: number; end: number }> = [];
  let i = 0;

  // The cursor advances unconditionally inside the inner loop, so this cannot
  // stall today. The guard is here so that if a future edit ever makes the
  // advance conditional, the agent fails with a readable diagnostic instead
  // of hanging a user's session in a loop nobody can see.
  const maxIterations = messages.length * 4 + 8;
  let iterations = 0;

  while (i < messages.length) {
    const start = i;
    const pending = new Set<string>();

    do {
      if (++iterations > maxIterations) {
        throw new Error(
          `segmentIntoBlocks failed to advance at index ${i} ` +
            `(role=${roleOf(messages[i]) || "unknown"}, ` +
            `blockStart=${start}, pending=${pending.size}, ` +
            `length=${messages.length})`,
        );
      }
      const { calls, results } = toolIds(messages[i]);
      for (const id of results) pending.delete(id);
      for (const id of calls) pending.add(id);
      i += 1;
    } while (
      i < messages.length &&
      (pending.size > 0 || roleOf(messages[i]) === "tool")
    );

    blocks.push({ start, end: i });
  }

  return blocks;
}

/** Split off system messages; they are never shaped. */
export function splitSystem(messages: readonly ModelMessage[]): {
  system: ModelMessage[];
  body: ModelMessage[];
} {
  const system: ModelMessage[] = [];
  const body: ModelMessage[] = [];
  for (const message of messages) {
    if (roleOf(message) === "system") system.push(message);
    else body.push(message);
  }
  return { system, body };
}

/**
 * Index into `body` at which the preserved tail begins. Always a block
 * boundary, and never a tool message.
 */
function tailStart(body: readonly ModelMessage[], preserveTurns: number): number {
  const blocks = segmentIntoBlocks(body);
  const keep = Math.max(0, Math.min(preserveTurns, blocks.length));
  let cut = blocks.length - keep;

  while (cut > 0) {
    const block = blocks[cut];
    if (block === undefined) break;
    if (roleOf(body[block.start]) !== "tool") break;
    cut -= 1; // Defensive: a tail must not open on a tool result.
  }
  if (cut <= 0) return 0;
  return blocks[cut]?.start ?? body.length;
}

// ---------------------------------------------------------------------------
// Shaper contract
// ---------------------------------------------------------------------------

export interface ShaperContext {
  /** Token count for a message list. */
  readonly count: (messages: readonly ModelMessage[]) => number;
  /** Token ceiling the pipeline is shaping towards. */
  readonly budget: number;
  /** How many trailing blocks are untouchable. */
  readonly preserveTurns: number;
  /** Used by the collapse shaper only. */
  readonly summarize: Summarizer;
}

export interface ShaperResult {
  readonly messages: ModelMessage[];
  /** Net messages removed from the live conversation. */
  readonly dropped: number;
  /** False when the shaper found nothing to do. */
  readonly changed: boolean;
  /** Set only by shapers that made a model call. */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface Shaper {
  readonly name: string;
  apply(
    messages: readonly ModelMessage[],
    ctx: ShaperContext,
  ): Promise<ShaperResult>;
}

function unchanged(messages: readonly ModelMessage[]): ShaperResult {
  return { messages: [...messages], dropped: 0, changed: false };
}

// ---------------------------------------------------------------------------
// Shaper 1: snip
// ---------------------------------------------------------------------------

/**
 * Replace individually huge tool results with a stub. One `cat` of a large
 * file can eat a quarter of the window on its own; that is not a history
 * problem and summarising the whole session to fix it would be absurd.
 *
 * Messages are rewritten in place, never removed, so pairing is untouched.
 */
export const snipShaper: Shaper = {
  name: "snip",
  async apply(messages, ctx) {
    const { system, body } = splitSystem(messages);
    const cut = tailStart(body, ctx.preserveTurns);
    let changed = false;

    const shaped = body.map((message, index) => {
      if (index >= cut) return message; // Preserved tail is verbatim.
      if (!isRecord(message)) return message;
      const content: unknown = message["content"];
      if (!Array.isArray(content)) return message;

      let touched = false;
      const parts = content.map((part: unknown) => {
        if (!isRecord(part) || part["type"] !== "tool-result") return part;
        const rendered = stringify(part["output"]);
        if (rendered.length <= SNIP_CHAR_THRESHOLD) return part;
        touched = true;
        const elided = rendered.length - SNIP_KEEP_CHARS;
        return {
          ...part,
          output: {
            type: "text",
            value: `${rendered.slice(0, SNIP_KEEP_CHARS)}\n…[${elided} characters of ${stringify(part["toolName"])} output elided to save context; re-run the tool if this detail is needed]`,
          },
        };
      });

      if (!touched) return message;
      changed = true;
      return { ...message, content: parts } as ModelMessage;
    });

    if (!changed) return unchanged(messages);
    return { messages: [...system, ...shaped], dropped: 0, changed: true };
  },
};

// ---------------------------------------------------------------------------
// Shaper 2: microcompact
// ---------------------------------------------------------------------------

/** Signature of a block's tool calls, used to spot repeats. */
function callSignature(block: readonly ModelMessage[]): string | null {
  const signatures: string[] = [];
  for (const message of block) {
    if (!isRecord(message)) continue;
    const content: unknown = message["content"];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isRecord(part) && part["type"] === "tool-call") {
        signatures.push(`${stringify(part["toolName"])}:${stringify(part["input"])}`);
      }
    }
  }
  return signatures.length > 0 ? signatures.join("|") : null;
}

/** True when a block's tool results all report failure. */
function blockFailed(block: readonly ModelMessage[]): boolean {
  let sawResult = false;
  let allFailed = true;
  for (const message of block) {
    if (!isRecord(message)) continue;
    const content: unknown = message["content"];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!isRecord(part) || part["type"] !== "tool-result") continue;
      sawResult = true;
      const output = part["output"];
      const kind = isRecord(output) ? output["type"] : undefined;
      const text = stringify(output).toLowerCase();
      const failed =
        kind === "error-text" ||
        kind === "error-json" ||
        /\b(error|not found|no such file|no matches|command failed|exit code [1-9])\b/.test(
          text,
        );
      if (!failed) allFailed = false;
    }
  }
  return sawResult && allFailed;
}

/** A block carries no durable state if it is pure tool traffic that failed or repeats. */
function isLowValue(
  block: readonly ModelMessage[],
  seen: Set<string>,
): { low: boolean; signature: string | null } {
  const signature = callSignature(block);
  if (signature === null) return { low: false, signature };

  // Any assistant prose in the block may hold a decision; keep it.
  for (const message of block) {
    if (roleOf(message) !== "assistant") continue;
    const content: unknown = isRecord(message) ? message["content"] : undefined;
    if (typeof content === "string" && content.trim() !== "") {
      return { low: false, signature };
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (isRecord(part) && part["type"] === "text" && stringify(part["text"]).trim() !== "") {
          return { low: false, signature };
        }
      }
    }
  }

  return { low: seen.has(signature) || blockFailed(block), signature };
}

/**
 * Collapse runs of low-value blocks into a single note. A failed command or a
 * grep the agent already ran teaches nothing the summary needs; the note
 * keeps the fact that it happened so the agent does not retry it.
 *
 * Whole blocks are removed, so pairing survives by construction.
 */
export const microcompactShaper: Shaper = {
  name: "microcompact",
  async apply(messages, ctx) {
    const { system, body } = splitSystem(messages);
    const cut = tailStart(body, ctx.preserveTurns);
    if (cut <= 0) return unchanged(messages);

    const blocks = segmentIntoBlocks(body);
    const seen = new Set<string>();
    const kept: ModelMessage[] = [];
    let run: string[] = [];
    let dropped = 0;

    const flush = (): void => {
      if (run.length === 0) return;
      kept.push({
        role: "user",
        content: `[context note] ${run.length} earlier low-value turn(s) were dropped to save context: ${run.join("; ")}. They produced no result worth keeping; do not repeat them blindly.`,
      });
      run = [];
    };

    for (const range of blocks) {
      const slice = body.slice(range.start, range.end);
      if (range.start >= cut) {
        flush();
        kept.push(...slice);
        continue;
      }

      const { low, signature } = isLowValue(slice, seen);
      if (signature !== null) seen.add(signature);

      if (low) {
        run.push(describeBlock(slice));
        dropped += slice.length;
        continue;
      }
      flush();
      kept.push(...slice);
    }
    flush();

    // One note per run costs a message; only worth it if we netted a saving.
    const net = body.length - kept.length;
    if (net <= 0) return unchanged(messages);

    return { messages: [...system, ...kept], dropped: net, changed: true };
  },
};

function describeBlock(block: readonly ModelMessage[]): string {
  const signature = callSignature(block) ?? "turn";
  return signature.length > 120 ? `${signature.slice(0, 120)}…` : signature;
}

// ---------------------------------------------------------------------------
// Shaper 3: collapse (the model call)
// ---------------------------------------------------------------------------

export interface SummarizeResult {
  readonly text: string;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

/**
 * Injectable summariser. It is handed a *forked* context — a message list
 * built only from the turns being summarised plus the instruction — never the
 * live conversation. The default implementation calls the provider's model.
 */
export type Summarizer = (args: {
  /** The turns being summarised, as they appear in the live conversation. */
  readonly messages: readonly ModelMessage[];
  /** Those turns rendered as text. */
  readonly transcript: string;
  /** The forked request: system prompt plus a self-contained message list. */
  readonly fork: { readonly system: string; readonly messages: ModelMessage[] };
}) => Promise<SummarizeResult>;

export const SUMMARY_SYSTEM_PROMPT = `You compress the early history of a coding agent's session so the agent can keep working after its context window fills.

You are given a transcript of the oldest turns. Produce a dense briefing under exactly these four headings:

## Task
The user's goal, in their terms, including any constraints or acceptance criteria they stated.

## Done
What has already been completed. Name every file that was created or modified, with its path, and say what changed in it.

## Learned
What was discovered about the codebase: file paths, module boundaries, key symbols, build and test commands, conventions, and anything that turned out to be false or a dead end.

## Remaining
What is still outstanding, including the immediate next step and any blockers or open questions.

Rules:
- Preserve every decision, file path, command, identifier, error message and version number that still matters. These are the facts the agent cannot reconstruct.
- Drop greetings, apologies, acknowledgements, restated instructions and narration of intent. They carry no state.
- Write terse declarative lines, not prose. No preamble, no closing remark.
- Never invent anything. If the transcript does not say, omit it.`;

/** Render old messages as a transcript, bounded in size. */
export function renderTranscript(messages: readonly ModelMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    let text = messageToText(message);
    if (text.length > MESSAGE_CHAR_CAP) {
      text = `${text.slice(0, MESSAGE_CHAR_CAP)}\n…[truncated ${text.length - MESSAGE_CHAR_CAP} chars]`;
    }
    lines.push(`### ${roleOf(message) || "unknown"}\n${text}`);
  }

  const joined = lines.join("\n\n");
  if (joined.length <= TRANSCRIPT_CHAR_BUDGET) return joined;

  // Middle-out: the start holds the task, the end holds current state.
  const half = Math.floor(TRANSCRIPT_CHAR_BUDGET / 2);
  return `${joined.slice(0, half)}\n\n…[${joined.length - TRANSCRIPT_CHAR_BUDGET} chars elided]…\n\n${joined.slice(joined.length - half)}`;
}

/**
 * Build the forked context for summarisation.
 *
 * The live conversation is never asked to summarise itself: that would append
 * an instruction the agent then has to reason around, and would put the
 * summary in the same context the summary exists to shrink. Instead the old
 * turns are flattened into one self-contained request. Flattening (rather
 * than replaying the raw messages) also keeps the fork valid without the tool
 * definitions those messages refer to.
 */
export function buildSummarizationContext(messages: readonly ModelMessage[]): {
  system: string;
  messages: ModelMessage[];
  transcript: string;
} {
  const transcript = renderTranscript(messages);
  return {
    system: SUMMARY_SYSTEM_PROMPT,
    transcript,
    messages: [
      {
        role: "user",
        content: `Transcript of the oldest turns of the session:\n\n${transcript}\n\nWrite the briefing now, under the four required headings.`,
      },
    ],
  };
}

/** The default summariser: one non-streaming call in a forked context. */
export function createModelSummarizer(provider: ProviderSpec): Summarizer {
  return async ({ fork }) => {
    const result = await generateText({
      model: provider.model,
      system: fork.system,
      messages: fork.messages,
    });
    return {
      text: result.text,
      usage: {
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
      },
    };
  };
}

/**
 * Last-resort summary when the model call fails. Losing some detail is bad;
 * killing the user's session because the summariser 500'd is worse.
 */
export function fallbackSummary(messages: readonly ModelMessage[]): string {
  const head = messages.slice(0, 2).map(messageToText).join("\n");
  const tail = messages.slice(-2).map(messageToText).join("\n");
  return [
    "## Task",
    head.slice(0, 1_000) || "(unrecorded)",
    "",
    "## Done",
    `${messages.length} earlier messages were compacted; the model summary was unavailable.`,
    "",
    "## Learned",
    "(unrecorded — summarisation failed)",
    "",
    "## Remaining",
    tail.slice(0, 1_000) || "(unrecorded)",
  ].join("\n");
}

/** Wrap summary text in the synthetic message the live conversation carries. */
export function summaryMessage(text: string): ModelMessage {
  return {
    role: "user",
    content: `${SUMMARY_OPEN}\nThis replaces the earlier turns of this session, which were dropped to free context. Treat it as established fact and continue the task.\n\n${text}\n${SUMMARY_CLOSE}`,
  };
}

export interface CompactionPlan {
  /** System messages, kept verbatim at the front. */
  readonly system: ModelMessage[];
  /** Messages fed to the summariser. */
  readonly toSummarize: ModelMessage[];
  /** Messages kept verbatim after the summary. */
  readonly preserved: ModelMessage[];
}

/** Decide the cut for the collapse shaper. Never splits a block. */
export function planCompaction(
  messages: readonly ModelMessage[],
  preserveTurns: number,
): CompactionPlan {
  const { system, body } = splitSystem(messages);
  const cut = tailStart(body, preserveTurns);
  if (cut <= 0) return { system, toSummarize: [], preserved: body };
  return {
    system,
    toSummarize: body.slice(0, cut),
    preserved: body.slice(cut),
  };
}

export const collapseShaper: Shaper = {
  name: "collapse",
  async apply(messages, ctx) {
    const plan = planCompaction(messages, ctx.preserveTurns);
    if (plan.toSummarize.length === 0) return unchanged(messages);

    const fork = buildSummarizationContext(plan.toSummarize);
    let text: string;
    let usage: SummarizeResult["usage"];
    try {
      const result = await ctx.summarize({
        messages: plan.toSummarize,
        transcript: fork.transcript,
        fork: { system: fork.system, messages: fork.messages },
      });
      text = result.text.trim();
      usage = result.usage;
      if (text === "") text = fallbackSummary(plan.toSummarize);
    } catch {
      text = fallbackSummary(plan.toSummarize);
    }

    const next: ModelMessage[] = [
      ...plan.system,
      summaryMessage(text),
      ...plan.preserved,
    ];
    const result: { -readonly [K in keyof ShaperResult]: ShaperResult[K] } = {
      messages: next,
      dropped: messages.length - next.length,
      changed: true,
    };
    if (usage) result.usage = usage;
    return result;
  },
};

/** The pipeline, cheapest remedy first. */
export const DEFAULT_SHAPERS: readonly Shaper[] = [
  snipShaper,
  microcompactShaper,
  collapseShaper,
];

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

export interface PipelineResult {
  readonly messages: ModelMessage[];
  /** Names of the shapers that changed something, in order. */
  readonly applied: string[];
  /** Net messages removed from the live conversation. */
  readonly dropped: number;
  /** Usage from any model call the pipeline made. */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

/**
 * Run the shapers in order, re-checking the budget between each. Stops as
 * soon as the conversation fits, so the model call at the end is only paid
 * for when the free remedies were not enough.
 */
export async function runPipeline(
  messages: readonly ModelMessage[],
  ctx: ShaperContext,
  shapers: readonly Shaper[] = DEFAULT_SHAPERS,
): Promise<PipelineResult> {
  let current: ModelMessage[] = [...messages];
  const applied: string[] = [];
  let usage: PipelineResult["usage"];

  for (const shaper of shapers) {
    if (ctx.count(current) <= ctx.budget) break; // Budget check.
    const result = await shaper.apply(current, ctx);
    if (!result.changed) continue;
    current = result.messages;
    applied.push(shaper.name);
    if (result.usage) usage = result.usage;
  }

  const out: {
    messages: ModelMessage[];
    applied: string[];
    dropped: number;
    usage?: PipelineResult["usage"];
  } = {
    messages: current,
    applied,
    dropped: messages.length - current.length,
  };
  if (usage) out.usage = usage;
  return out;
}
