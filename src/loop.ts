/**
 * The agent loop.
 *
 * One turn is: append the user's message, then repeat
 *
 *   compact if needed -> call the model -> stream text -> run tool calls
 *   -> append tool results
 *
 * until the model stops asking for tools or the step budget runs out. The
 * loop owns control flow and nothing else: token accounting lives in the
 * ContextManager, printing in the Renderer, durability in the SessionStore.
 * That is what keeps it small enough to read in one sitting.
 */

import { tool as defineTool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { streamText } from "ai";
import type { z } from "zod";

import type { AgentConfig, AgentTool, ToolContext, ToolResult } from "./types.js";

// ---------------------------------------------------------------------------
// The model call, behind a seam
// ---------------------------------------------------------------------------

/** One event off the model stream. Narrowed structurally so fakes are trivial. */
export interface StreamPart {
  readonly type: string;
  readonly text?: string;
}

/**
 * Usage as a provider hands it back, before normalisation.
 *
 * Every field is optional because every field really can be absent: a
 * provider that never sends a usage chunk resolves this object with all keys
 * present and all values `undefined`. The `promptTokens`/`completionTokens`
 * pair is the older AI SDK spelling; accepting both means an SDK bump cannot
 * silently reset this agent's cost report to zero.
 */
export interface RawUsage {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly promptTokens?: number | undefined;
  readonly completionTokens?: number | undefined;
}

/** Usage in this agent's own vocabulary. `undefined` means "not reported". */
export interface NormalizedUsage {
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly cachedInputTokens: number | undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Map whatever the provider reported onto {inputTokens, outputTokens,
 * cachedInputTokens}.
 *
 * Absence is preserved deliberately. Coercing a missing figure to 0 here is
 * exactly how a session comes to report "input tokens 0" against a provider
 * that billed for 161 of them.
 */
export function normalizeUsage(usage: RawUsage | null | undefined): NormalizedUsage {
  if (usage === null || usage === undefined) {
    return { inputTokens: undefined, outputTokens: undefined, cachedInputTokens: undefined };
  }
  return {
    inputTokens: finite(usage.inputTokens) ?? finite(usage.promptTokens),
    outputTokens: finite(usage.outputTokens) ?? finite(usage.completionTokens),
    cachedInputTokens: finite(usage.cachedInputTokens),
  };
}

export interface ModelStreamResult {
  readonly fullStream: AsyncIterable<StreamPart>;
  /**
   * Resolves only once the stream has drained — awaiting it before the
   * `fullStream` loop finishes yields undefined figures.
   */
  readonly usage: Promise<RawUsage | null | undefined>;
  readonly response: Promise<{ messages: ModelMessage[] }>;
  readonly toolCalls: Promise<readonly ModelToolCall[]>;
}

export interface ModelToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
}

export interface ModelCallOptions {
  readonly model: LanguageModel;
  readonly messages: ModelMessage[];
  readonly tools: ToolSet;
  readonly abortSignal?: AbortSignal;
}

/**
 * How the loop reaches a model. The default is AI SDK `streamText`; tests
 * pass a fake, which is the only reason this indirection exists.
 */
export type ModelCaller = (options: ModelCallOptions) => ModelStreamResult;

export const defaultModelCaller: ModelCaller = (options) => {
  const result = streamText({
    model: options.model,
    messages: options.messages,
    tools: options.tools,
    // The system prompt is messages[0] BY DESIGN, not by oversight. The
    // ContextManager counts tokens over the message list and the compaction
    // pipeline shapes that same list, and both must see the system prompt:
    // it is the largest fixed cost in the window and it has to survive every
    // shaper verbatim (invariant A in context/compact.ts). Hoisting it into
    // streamText's `system` option would hide it from the token count and
    // from compaction. The SDK's warning about prompt injection targets
    // system messages built from untrusted input; this one is a constant in
    // src/prompt.ts, so the warning is correct in general and wrong here.
    // Scoped to this call, so a genuine future warning still surfaces.
    allowSystemInMessages: true,
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
  });
  return {
    fullStream: result.fullStream,
    usage: result.usage,
    response: result.response,
    toolCalls: result.toolCalls,
  };
};

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface RunTurnOptions {
  /**
   * The live conversation, mutated in place so the caller keeps the same
   * array across turns and across compactions. Omitted means a throwaway
   * single-turn conversation.
   */
  readonly messages?: ModelMessage[];
  readonly callModel?: ModelCaller;
  /** Aborted on Ctrl-C; cancels the in-flight model call. */
  readonly signal?: AbortSignal;
}

/** Minimal shape of `process`, so SIGINT can be faked in tests. */
export interface SignalSource {
  on(event: "SIGINT", listener: () => void): unknown;
  off(event: "SIGINT", listener: () => void): unknown;
}

export interface RunSessionOptions extends RunTurnOptions {
  /** Defaults to `process`. Pass `null` to skip SIGINT handling entirely. */
  readonly signals?: SignalSource | null;
}

// ---------------------------------------------------------------------------
// Tool plumbing
// ---------------------------------------------------------------------------

/** AI SDK tool definitions with no `execute`, so the SDK hands calls back to us. */
export function toToolSet(tools: readonly AgentTool<never>[]): ToolSet {
  const set: Record<string, unknown> = {};
  for (const t of tools) {
    set[t.name] = defineTool({
      description: t.description,
      inputSchema: t.parameters as unknown as z.ZodType<unknown>,
    });
  }
  return set as ToolSet;
}

export function createToolContext(config: AgentConfig): ToolContext {
  const { renderer } = config;
  return {
    cwd: config.cwd,
    confirm: async (summary: string): Promise<boolean> =>
      config.autoApprove ? true : renderer.confirm(summary),
    log: (message: string): void => renderer.log(message),
  };
}

function failure(output: string): ToolResult {
  return { ok: false, output };
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Run one tool call. Nothing in here is allowed to throw: a tool that blows
 * up becomes a failed ToolResult so the model can read the error and adapt,
 * which is strictly more useful than killing the session.
 */
export async function executeToolCall(
  call: ModelToolCall,
  tools: ReadonlyMap<string, AgentTool<never>>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const t = tools.get(call.toolName);
  if (t === undefined) {
    const known = [...tools.keys()].join(", ");
    return failure(`Unknown tool "${call.toolName}". Available tools: ${known}.`);
  }

  const parsed = t.parameters.safeParse(call.input);
  if (!parsed.success) {
    return failure(
      `Invalid arguments for "${call.toolName}": ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  try {
    return await t.execute(parsed.data, ctx);
  } catch (error) {
    return failure(`Tool "${call.toolName}" threw: ${describeError(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Abort handling
// ---------------------------------------------------------------------------

export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  return false;
}

// ---------------------------------------------------------------------------
// One turn
// ---------------------------------------------------------------------------

/**
 * Drive the model until it stops calling tools.
 *
 * Returns when the model answers without a tool call, when the step budget
 * is exhausted, or when the turn is aborted.
 */
export async function runTurn(
  config: AgentConfig,
  userInput: string,
  options: RunTurnOptions = {},
): Promise<void> {
  const { renderer, context, session } = config;
  const messages = options.messages ?? [];
  const callModel = options.callModel ?? defaultModelCaller;
  const signal = options.signal;

  const toolSet = toToolSet(config.tools);
  const byName = new Map(config.tools.map((t) => [t.name, t]));
  const ctx = createToolContext(config);

  const userMessage: ModelMessage = { role: "user", content: userInput };
  messages.push(userMessage);
  await session.append(userMessage);

  const maxSteps = Math.max(1, Math.floor(config.maxStepsPerTurn));

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted === true) return;

    // Compaction happens before the call, never after: the point is to keep
    // the request that is about to go out inside the window.
    if (context.shouldCompact(messages)) {
      const { messages: compacted, event } = await context.compact(messages);
      messages.splice(0, messages.length, ...compacted);
      renderer.compaction(event);
      await session.appendCompaction(event);
    }

    const result = callModel({
      model: config.provider.model,
      messages,
      tools: toolSet,
      ...(signal === undefined ? {} : { abortSignal: signal }),
    });

    let streamed = false;
    try {
      for await (const part of result.fullStream) {
        if (part.type === "text-delta" && typeof part.text === "string" && part.text !== "") {
          renderer.assistantDelta(part.text);
          streamed = true;
        }
      }
    } catch (error) {
      if (streamed) renderer.assistantEnd();
      if (isAbort(error, signal)) return;
      throw error;
    }
    if (streamed) renderer.assistantEnd();

    // Awaited only now: on a streamed response the SDK resolves usage from
    // the final chunk, so reading it before the loop above drains gives
    // nothing. What it reports when the provider sent no usage chunk is
    // passed through as undefined rather than coerced to 0.
    const usage = normalizeUsage(await result.usage);
    context.recordUsage(usage.inputTokens, usage.outputTokens, usage.cachedInputTokens);

    // The SDK hands back the assistant message (and any tool-call parts) in
    // provider-native shape; appending it verbatim keeps the next request
    // valid without the loop knowing anything about the provider.
    const response = await result.response;
    for (const message of response.messages) {
      messages.push(message);
      await session.append(message);
    }

    const toolCalls = await result.toolCalls;
    if (toolCalls.length === 0) return;

    const parts: ToolResultContentPart[] = [];
    for (const call of toolCalls) {
      renderer.toolStart(call.toolName, call.input);
      const toolResult = await executeToolCall(call, byName, ctx);
      renderer.toolEnd(call.toolName, toolResult);
      parts.push({
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: { type: "text", value: toolResult.output },
      });
    }

    const toolMessage = { role: "tool", content: parts } as ModelMessage;
    messages.push(toolMessage);
    await session.append(toolMessage);
  }

  // Budget exhausted. Tell both the human and the model, so a follow-up turn
  // starts from an honest record rather than a silent truncation.
  renderer.error(
    new Error(
      `Stopped after ${maxSteps} steps in one turn. ` +
        `Raise --max-steps or narrow the task.`,
    ),
  );
  const note: ModelMessage = {
    role: "user",
    content: `[system] Turn halted after ${maxSteps} steps without a final answer.`,
  };
  messages.push(note);
  await session.append(note);
}

interface ToolResultContentPart {
  readonly type: "tool-result";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly output: { readonly type: "text"; readonly value: string };
}

// ---------------------------------------------------------------------------
// The REPL
// ---------------------------------------------------------------------------

/**
 * Read instructions until EOF or Ctrl-C.
 *
 * The first SIGINT aborts the in-flight model call and ends the session
 * cleanly; the caller prints the summary. Provider errors are reported and
 * the prompt comes back, because a transient 429 is not a reason to lose the
 * conversation.
 */
export async function runSession(
  config: AgentConfig,
  options: RunSessionOptions = {},
): Promise<void> {
  const { renderer } = config;
  const messages = options.messages ?? [];
  const signals = options.signals === undefined ? (process as SignalSource) : options.signals;

  // Stated before the first prompt so the user can see which model, which
  // directory, and whether --yes removed the confirmation guard.
  renderer.banner({
    provider: config.provider.id,
    model: config.provider.modelId,
    cwd: config.cwd,
    contextWindow: config.provider.contextWindow,
    autoApprove: config.autoApprove,
  });

  let interrupted = false;
  let inFlight: AbortController | null = null;

  const onSigint = (): void => {
    interrupted = true;
    inFlight?.abort();
  };
  signals?.on("SIGINT", onSigint);

  try {
    while (!interrupted) {
      const input = await renderer.prompt();
      if (input === null) break;
      const trimmed = input.trim();
      if (trimmed === "") continue;
      if (interrupted) break;

      const controller = new AbortController();
      inFlight = controller;
      // An externally supplied signal is chained in rather than replacing the
      // per-turn controller, so Ctrl-C still cancels.
      if (options.signal !== undefined) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
      const turnOptions: RunTurnOptions = {
        messages,
        signal: controller.signal,
        ...(options.callModel === undefined ? {} : { callModel: options.callModel }),
      };
      try {
        await runTurn(config, trimmed, turnOptions);
      } catch (error) {
        if (isAbort(error, controller.signal)) break;
        renderer.error(error);
      } finally {
        inFlight = null;
      }
    }
  } finally {
    signals?.off("SIGINT", onSigint);
  }
}
