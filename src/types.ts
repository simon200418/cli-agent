/**
 * Shared contracts for the CLI coding agent.
 *
 * Every module in src/ depends on this file and nothing else depends on
 * the modules themselves. Changing a type here is a breaking change for
 * several modules at once, so treat it as the stable seam.
 */

import type { ModelMessage, LanguageModel } from "ai";
import type { z } from "zod";

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** Ambient state every tool handler is given. */
export interface ToolContext {
  /** Absolute path the agent is allowed to work in. */
  readonly cwd: string;
  /**
   * Ask the user to approve a side-effecting action. Implementations may
   * auto-approve when the session was started with --yes.
   * Returns true when the action may proceed.
   */
  confirm(summary: string): Promise<boolean>;
  /** Structured progress line, surfaced by the renderer. */
  log(message: string): void;
}

/** What a tool hands back to the loop. */
export interface ToolResult {
  /** False signals the model should see this as a failure and adapt. */
  readonly ok: boolean;
  /** Text fed back to the model as the tool message content. */
  readonly output: string;
  /** Optional short line for the human, when output is too noisy to show. */
  readonly display?: string;
}

/**
 * A tool the agent can call.
 *
 * `parameters` is a Zod schema; the loop converts it for the AI SDK, so
 * tool authors never touch provider-specific formats.
 */
export interface AgentTool<TInput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodType<TInput>;
  /** Side-effecting tools must call ctx.confirm() before acting. */
  execute(input: TInput, ctx: ToolContext): Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface ProviderPricing {
  /** USD per 1,000,000 input tokens. */
  readonly inputPerMTok: number;
  /** USD per 1,000,000 output tokens. */
  readonly outputPerMTok: number;
}

export interface ProviderSpec {
  /** Stable id used on the command line, e.g. "anthropic". */
  readonly id: string;
  /** Concrete model id, e.g. "claude-opus-5". */
  readonly modelId: string;
  /** Ready-to-use AI SDK model. */
  readonly model: LanguageModel;
  /** Total context window in tokens; drives the compaction threshold. */
  readonly contextWindow: number;
  readonly pricing: ProviderPricing;
}

// ---------------------------------------------------------------------------
// Context management
// ---------------------------------------------------------------------------

export interface Usage {
  /** Billed input tokens actually reported by the provider. */
  readonly inputTokens: number;
  /** Billed output tokens actually reported by the provider. */
  readonly outputTokens: number;
  /**
   * Cached input tokens, where the provider breaks them out. These are a
   * SUBSET of `inputTokens`, not an addition to it: cached input is usually
   * billed at a different rate, so it is reported separately rather than
   * folded into the headline number.
   */
  readonly cachedInputTokens: number;
  /** USD, priced from the reported tokens only. */
  readonly costUsd: number;
  /** Model calls whose usage the provider reported. */
  readonly reportedCalls: number;
  /**
   * Model calls that reported no usage at all. These contribute nothing to
   * the totals above, so a summary that shows a number while this is
   * non-zero is showing an UNDERCOUNT, and one where `reportedCalls` is zero
   * knows nothing at all. The renderer must say so rather than print 0.
   */
  readonly unreportedCalls: number;
}

export interface CompactionEvent {
  /** Messages dropped from the live conversation. */
  readonly droppedMessages: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
}

/**
 * Owns the conversation's token budget.
 *
 * This is the heart of the project: the success bar is a long-horizon
 * task spanning 3-4 compaction cycles without losing the thread.
 */
export interface ContextManager {
  /** Approximate token count for a message list. */
  countTokens(messages: readonly ModelMessage[]): number;
  /** True when the conversation has crossed the compaction threshold. */
  shouldCompact(messages: readonly ModelMessage[]): boolean;
  /**
   * Summarise the oldest turns into one synthetic message.
   * Must preserve the system prompt and the most recent turns verbatim.
   */
  compact(messages: readonly ModelMessage[]): Promise<{
    messages: ModelMessage[];
    event: CompactionEvent;
  }>;
  /**
   * Record usage from one model call.
   *
   * `undefined` means the provider reported nothing — which is NOT the same
   * as reporting zero, and is tracked separately so the summary can say
   * "not reported" instead of lying with a confident 0.
   */
  recordUsage(
    inputTokens: number | undefined,
    outputTokens: number | undefined,
    cachedInputTokens?: number | undefined,
  ): void;
  /** Session totals, for the end-of-run summary. */
  totals(): Usage;
  /** How many compactions have happened this session. */
  compactionCount(): number;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** What the startup banner states before the first prompt. */
export interface BannerInfo {
  /** Provider id, e.g. "anthropic". */
  readonly provider: string;
  /** Concrete model id being billed. */
  readonly model: string;
  /** Directory the agent is allowed to work in. */
  readonly cwd: string;
  /** Total context window in tokens. */
  readonly contextWindow: number;
  /** True when --yes removed the confirmation guard. */
  readonly autoApprove: boolean;
}

/**
 * Everything the agent shows the human. Keeping this behind an interface
 * means the loop never writes to stdout directly, so it stays testable.
 */
export interface Renderer {
  /** Printed once, before the first prompt: what this session will spend. */
  banner(info: BannerInfo): void;
  /** Streamed assistant text, token by token. */
  assistantDelta(text: string): void;
  /** Assistant finished a message. */
  assistantEnd(): void;
  toolStart(name: string, input: unknown): void;
  toolEnd(name: string, result: ToolResult): void;
  /** Progress note from a running tool. Not a tool call; backs ToolContext.log. */
  log(message: string): void;
  compaction(event: CompactionEvent): void;
  error(error: unknown): void;
  /** Printed once when the session ends. */
  sessionSummary(usage: Usage, compactions: number): void;
  /** Read the next user instruction. Returns null on EOF / exit. */
  prompt(): Promise<string | null>;
  /** Yes/no question; backs ToolContext.confirm. */
  confirm(summary: string): Promise<boolean>;
  close(): void;
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

export interface SessionMeta {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly cwd: string;
  readonly messageCount: number;
  /** First user instruction, truncated; used to label sessions in a list. */
  readonly title: string;
}

/**
 * Append-only JSONL on disk. No database.
 *
 * Compaction rewrites the live conversation but must NOT rewrite history:
 * the log keeps every original message so a session can be replayed or
 * audited after the fact.
 */
export interface SessionStore {
  readonly id: string;
  /** Persist one message as it happens. */
  append(message: ModelMessage): Promise<void>;
  /** Record that a compaction occurred, for replay fidelity. */
  appendCompaction(event: CompactionEvent): Promise<void>;
  /** Rebuild the live conversation for --resume. */
  load(): Promise<ModelMessage[]>;
  close(): Promise<void>;
}

export interface SessionIndex {
  list(): Promise<SessionMeta[]>;
  create(cwd: string): Promise<SessionStore>;
  open(id: string): Promise<SessionStore>;
  /** Most recently updated session, for `--resume` with no id. */
  latest(): Promise<SessionStore | null>;
}

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------

export interface AgentConfig {
  readonly provider: ProviderSpec;
  readonly tools: readonly AgentTool<never>[];
  readonly context: ContextManager;
  readonly renderer: Renderer;
  readonly session: SessionStore;
  readonly cwd: string;
  /** Skip confirmation prompts for side-effecting tools. */
  readonly autoApprove: boolean;
  /** Hard stop on runaway loops. */
  readonly maxStepsPerTurn: number;
}
