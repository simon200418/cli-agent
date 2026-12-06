import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { ModelMessage } from "ai";

import {
  createToolContext,
  executeToolCall,
  isAbort,
  runSession,
  runTurn,
  toToolSet,
  type ModelCallOptions,
  type ModelCaller,
  type ModelStreamResult,
  type ModelToolCall,
  type RawUsage,
  type SignalSource,
  type StreamPart,
  normalizeUsage,
} from "../src/loop.js";
import type {
  AgentConfig,
  AgentTool,
  CompactionEvent,
  ContextManager,
  BannerInfo,
  Renderer,
  SessionStore,
  ToolResult,
  Usage,
} from "../src/types.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeStep {
  readonly text?: string;
  readonly toolCalls?: readonly ModelToolCall[];
  readonly usage?: RawUsage | null;
  /** Thrown while the stream is being consumed. */
  readonly throws?: Error;
}

interface FakeModel {
  readonly caller: ModelCaller;
  readonly calls: ModelCallOptions[];
  /** Deep copy of the message list as each call saw it. */
  readonly sentMessages: ModelMessage[][];
}

function fakeModel(steps: readonly FakeStep[]): FakeModel {
  const calls: ModelCallOptions[] = [];
  const sentMessages: ModelMessage[][] = [];
  let index = 0;

  const caller: ModelCaller = (options) => {
    calls.push(options);
    sentMessages.push(structuredClone(options.messages));
    const step: FakeStep = steps[index] ?? {};
    index += 1;

    const toolCalls = step.toolCalls ?? [];
    const assistant: ModelMessage = {
      role: "assistant",
      content:
        toolCalls.length === 0
          ? step.text ?? ""
          : toolCalls.map((c) => ({
              type: "tool-call" as const,
              toolCallId: c.toolCallId,
              toolName: c.toolName,
              input: c.input,
            })),
    };

    const result: ModelStreamResult = {
      fullStream: (async function* (): AsyncGenerator<StreamPart> {
        if (step.text !== undefined && step.text !== "") {
          for (const chunk of step.text.split(" ")) {
            yield { type: "text-delta", text: `${chunk} ` };
          }
        }
        if (step.throws !== undefined) throw step.throws;
      })(),
      usage: Promise.resolve(
        step.usage === undefined ? { inputTokens: 10, outputTokens: 5 } : step.usage,
      ),
      response: Promise.resolve({ messages: [assistant] }),
      toolCalls: Promise.resolve(toolCalls),
    };
    return result;
  };

  return { caller, calls, sentMessages };
}

interface FakeRenderer extends Renderer {
  readonly events: string[];
  readonly banners: BannerInfo[];
  readonly logs: string[];
  readonly text: string[];
  confirmAnswer: boolean;
  readonly confirmed: string[];
  queue: (string | null)[];
}

function fakeRenderer(queue: (string | null)[] = [null]): FakeRenderer {
  const events: string[] = [];
  const text: string[] = [];
  const confirmed: string[] = [];
  const banners: BannerInfo[] = [];
  const logs: string[] = [];
  const r: FakeRenderer = {
    events,
    text,
    confirmed,
    banners,
    logs,
    confirmAnswer: true,
    queue,
    banner(info: BannerInfo): void {
      banners.push(info);
    },
    log(message: string): void {
      logs.push(message);
    },
    assistantDelta(t: string): void {
      text.push(t);
    },
    assistantEnd(): void {
      events.push("assistantEnd");
    },
    toolStart(name: string): void {
      events.push(`toolStart:${name}`);
    },
    toolEnd(name: string, result: ToolResult): void {
      events.push(`toolEnd:${name}:${result.ok ? "ok" : "fail"}`);
    },
    compaction(event: CompactionEvent): void {
      events.push(`compaction:${event.droppedMessages}`);
    },
    error(error: unknown): void {
      events.push(`error:${error instanceof Error ? error.message : String(error)}`);
    },
    sessionSummary(): void {
      events.push("summary");
    },
    async prompt(): Promise<string | null> {
      return r.queue.length === 0 ? null : r.queue.shift() ?? null;
    },
    async confirm(summary: string): Promise<boolean> {
      confirmed.push(summary);
      return r.confirmAnswer;
    },
    close(): void {
      events.push("close");
    },
  };
  return r;
}

interface FakeSession extends SessionStore {
  readonly appended: ModelMessage[];
  readonly compactions: CompactionEvent[];
}

function fakeSession(): FakeSession {
  const appended: ModelMessage[] = [];
  const compactions: CompactionEvent[] = [];
  return {
    id: "test-session",
    appended,
    compactions,
    async append(message: ModelMessage): Promise<void> {
      appended.push(message);
    },
    async appendCompaction(event: CompactionEvent): Promise<void> {
      compactions.push(event);
    },
    async load(): Promise<ModelMessage[]> {
      return [];
    },
    async close(): Promise<void> {},
  };
}

interface FakeContext extends ContextManager {
  readonly recorded: Array<{
    input: number | undefined;
    output: number | undefined;
    cached: number | undefined;
  }>;
  compactNext: boolean;
}

function fakeContext(): FakeContext {
  const recorded: Array<{
    input: number | undefined;
    output: number | undefined;
    cached: number | undefined;
  }> = [];
  let compactions = 0;
  const ctx: FakeContext = {
    recorded,
    compactNext: false,
    countTokens: (messages) => messages.length,
    shouldCompact(): boolean {
      return ctx.compactNext;
    },
    async compact(messages) {
      ctx.compactNext = false;
      compactions += 1;
      const kept = messages.slice(-1);
      return {
        messages: [
          { role: "system", content: "summary of earlier work" },
          ...kept,
        ] as ModelMessage[],
        event: {
          droppedMessages: messages.length - kept.length,
          tokensBefore: 100,
          tokensAfter: 10,
        },
      };
    },
    recordUsage(
      input: number | undefined,
      output: number | undefined,
      cached?: number | undefined,
    ): void {
      recorded.push({ input, output, cached });
    },
    totals(): Usage {
      return {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0,
        reportedCalls: 0,
        unreportedCalls: 0,
      };
    },
    compactionCount(): number {
      return compactions;
    },
  };
  return ctx;
}

interface ToolSpy {
  readonly tool: AgentTool<never>;
  readonly inputs: unknown[];
  readonly confirmedWith: boolean[];
}

function spyTool(
  name: string,
  behaviour: (input: { value: string }) => Promise<ToolResult>,
  opts: { requiresConfirm?: boolean } = {},
): ToolSpy {
  const inputs: unknown[] = [];
  const confirmedWith: boolean[] = [];
  const tool: AgentTool<{ value: string }> = {
    name,
    description: `Test tool ${name}. Does nothing real.`,
    parameters: z.object({ value: z.string() }),
    async execute(input, ctx): Promise<ToolResult> {
      inputs.push(input);
      if (opts.requiresConfirm === true) {
        const ok = await ctx.confirm(`run ${name}`);
        confirmedWith.push(ok);
        if (!ok) return { ok: false, output: "declined" };
      }
      return behaviour(input);
    },
  };
  return { tool: tool as unknown as AgentTool<never>, inputs, confirmedWith };
}

interface Harness {
  readonly config: AgentConfig;
  readonly renderer: FakeRenderer;
  readonly session: FakeSession;
  readonly context: FakeContext;
  readonly messages: ModelMessage[];
}

function harness(
  tools: readonly AgentTool<never>[] = [],
  overrides: Partial<AgentConfig> = {},
  renderer = fakeRenderer(),
): Harness {
  const session = fakeSession();
  const context = fakeContext();
  const messages: ModelMessage[] = [{ role: "system", content: "system prompt" }];
  const config: AgentConfig = {
    provider: {
      id: "fake",
      modelId: "fake-model",
      model: "fake-model" as unknown as AgentConfig["provider"]["model"],
      contextWindow: 1000,
      pricing: { inputPerMTok: 1, outputPerMTok: 2 },
    },
    tools,
    context,
    renderer,
    session,
    cwd: "/tmp/agent",
    autoApprove: false,
    maxStepsPerTurn: 10,
    ...overrides,
  };
  return { config, renderer, session, context, messages };
}

// ---------------------------------------------------------------------------
// runTurn
// ---------------------------------------------------------------------------

test("a turn with no tool calls streams text and stops after one model call", async () => {
  const h = harness();
  const model = fakeModel([{ text: "hello there" }]);

  await runTurn(h.config, "hi", { messages: h.messages, callModel: model.caller });

  assert.equal(model.calls.length, 1);
  assert.equal(h.renderer.text.join("").trim(), "hello there");
  assert.deepEqual(h.renderer.events, ["assistantEnd"]);
  assert.deepEqual(h.messages[1], { role: "user", content: "hi" });
  assert.equal(h.messages.length, 3);
});

test("tool calls are executed and their results fed back to the model", async () => {
  const spy = spyTool("echo", async (input) => ({ ok: true, output: `got ${input.value}` }));
  const h = harness([spy.tool]);
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "echo", input: { value: "x" } }] },
    { text: "done" },
  ]);

  await runTurn(h.config, "do it", { messages: h.messages, callModel: model.caller });

  assert.equal(model.calls.length, 2);
  assert.deepEqual(spy.inputs, [{ value: "x" }]);
  assert.ok(h.renderer.events.includes("toolStart:echo"));
  assert.ok(h.renderer.events.includes("toolEnd:echo:ok"));

  const toolMessage = h.messages.find((m) => m.role === "tool");
  assert.ok(toolMessage !== undefined);
  assert.deepEqual(toolMessage.content, [
    {
      type: "tool-result",
      toolCallId: "c1",
      toolName: "echo",
      output: { type: "text", value: "got x" },
    },
  ]);

  // The second call must have seen the tool result.
  const second = model.sentMessages[1];
  assert.ok(second !== undefined);
  assert.equal(second.at(-1)?.role, "tool");
});

test("a throwing tool becomes a failed result instead of killing the turn", async () => {
  const spy = spyTool("boom", async () => {
    throw new Error("disk on fire");
  });
  const h = harness([spy.tool]);
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "boom", input: { value: "x" } }] },
    { text: "recovered" },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.ok(h.renderer.events.includes("toolEnd:boom:fail"));
  const toolMessage = h.messages.find((m) => m.role === "tool");
  const parts = toolMessage?.content as Array<{ output: { value: string } }>;
  assert.match(parts[0]?.output.value ?? "", /disk on fire/);
  assert.equal(model.calls.length, 2, "the loop kept going");
});

test("invalid tool arguments fail the call without reaching the handler", async () => {
  const spy = spyTool("echo", async () => ({ ok: true, output: "never" }));
  const h = harness([spy.tool]);
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "echo", input: { value: 42 } }] },
    { text: "ok" },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.deepEqual(spy.inputs, []);
  assert.ok(h.renderer.events.includes("toolEnd:echo:fail"));
});

test("an unknown tool name is reported back to the model", async () => {
  const spy = spyTool("echo", async () => ({ ok: true, output: "x" }));
  const h = harness([spy.tool]);
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "ghost", input: {} }] },
    { text: "ok" },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  const toolMessage = h.messages.find((m) => m.role === "tool");
  const parts = toolMessage?.content as Array<{ output: { value: string } }>;
  assert.match(parts[0]?.output.value ?? "", /Unknown tool "ghost"/);
});

test("confirmation routes to the renderer and a decline is honoured", async () => {
  const spy = spyTool("writer", async () => ({ ok: true, output: "wrote" }), {
    requiresConfirm: true,
  });
  const renderer = fakeRenderer();
  renderer.confirmAnswer = false;
  const h = harness([spy.tool], {}, renderer);
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "writer", input: { value: "x" } }] },
    { text: "ok" },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.deepEqual(renderer.confirmed, ["run writer"]);
  assert.deepEqual(spy.confirmedWith, [false]);
  assert.ok(renderer.events.includes("toolEnd:writer:fail"));
});

test("--yes auto-approves without asking the renderer", async () => {
  const spy = spyTool("writer", async () => ({ ok: true, output: "wrote" }), {
    requiresConfirm: true,
  });
  const h = harness([spy.tool], { autoApprove: true });
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "writer", input: { value: "x" } }] },
    { text: "ok" },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.deepEqual(h.renderer.confirmed, []);
  assert.deepEqual(spy.confirmedWith, [true]);
});

test("compaction runs before the model call and replaces the live messages", async () => {
  const h = harness();
  h.messages.push({ role: "user", content: "older" });
  h.context.compactNext = true;
  const model = fakeModel([{ text: "ok" }]);

  await runTurn(h.config, "now", { messages: h.messages, callModel: model.caller });

  assert.equal(h.session.compactions.length, 1);
  assert.ok(h.renderer.events.some((e) => e.startsWith("compaction:")));
  const sent = model.sentMessages[0];
  assert.ok(sent !== undefined);
  assert.equal(sent[0]?.content, "summary of earlier work");
  // The caller's array identity survives compaction.
  assert.equal(h.messages[0]?.content, "summary of earlier work");
});

test("usage is recorded after every model call", async () => {
  const spy = spyTool("echo", async () => ({ ok: true, output: "x" }));
  const h = harness([spy.tool]);
  const model = fakeModel([
    {
      toolCalls: [{ toolCallId: "c1", toolName: "echo", input: { value: "x" } }],
      usage: { inputTokens: 100, outputTokens: 20 },
    },
    { text: "done", usage: { inputTokens: 200, outputTokens: 30 } },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.deepEqual(h.context.recorded, [
    { input: 100, output: 20, cached: undefined },
    { input: 200, output: 30, cached: undefined },
  ]);
});

// ---------------------------------------------------------------------------
// Usage mapping (regression: a whole session once summarised as "0 tokens")
// ---------------------------------------------------------------------------

test("usage absent from the provider is recorded as unknown, not as zero", async () => {
  const h = harness();
  // What an OpenAI-compatible endpoint resolves when the stream carried no
  // usage chunk: every key present, every value undefined.
  const model = fakeModel([
    {
      text: "ok",
      usage: {
        inputTokens: undefined,
        outputTokens: undefined,
        cachedInputTokens: undefined,
      },
    },
  ]);
  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });
  assert.deepEqual(h.context.recorded, [
    { input: undefined, output: undefined, cached: undefined },
  ]);
});

test("a usage promise resolving null or absent is recorded as unknown", async () => {
  const h = harness();
  const model = fakeModel([{ text: "ok", usage: null }]);
  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });
  assert.deepEqual(h.context.recorded, [
    { input: undefined, output: undefined, cached: undefined },
  ]);
});

test("cached input tokens reach recordUsage when the provider breaks them out", async () => {
  const h = harness();
  // The shape Ollama's OpenAI-compatible endpoint returns once
  // stream_options.include_usage is requested: prompt_tokens 161,
  // completion_tokens 17, prompt_tokens_details.cached_tokens 5.
  const model = fakeModel([
    {
      text: "ok",
      usage: { inputTokens: 161, outputTokens: 17, cachedInputTokens: 5 },
    },
  ]);
  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });
  assert.deepEqual(h.context.recorded, [{ input: 161, output: 17, cached: 5 }]);
});

test("normalizeUsage accepts both AI SDK spellings and keeps absence absent", () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 161, outputTokens: 17 }), {
    inputTokens: 161,
    outputTokens: 17,
    cachedInputTokens: undefined,
  });
  // The older v5 pre-release / v4 names, so an SDK bump cannot silently
  // reset the cost report to zero.
  const legacy: RawUsage = { promptTokens: 161, completionTokens: 17 };
  assert.deepEqual(normalizeUsage(legacy), {
    inputTokens: 161,
    outputTokens: 17,
    cachedInputTokens: undefined,
  });
  assert.deepEqual(normalizeUsage({}), {
    inputTokens: undefined,
    outputTokens: undefined,
    cachedInputTokens: undefined,
  });
  assert.deepEqual(normalizeUsage(undefined), {
    inputTokens: undefined,
    outputTokens: undefined,
    cachedInputTokens: undefined,
  });
  // A provider that genuinely reports zero is NOT the same as silence.
  assert.deepEqual(normalizeUsage({ inputTokens: 0, outputTokens: 0 }), {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: undefined,
  });
  // NaN is not a number anyone can bill for.
  assert.equal(normalizeUsage({ inputTokens: Number.NaN }).inputTokens, undefined);
});

test("every message is persisted as it happens", async () => {
  const spy = spyTool("echo", async () => ({ ok: true, output: "x" }));
  const h = harness([spy.tool]);
  const model = fakeModel([
    { toolCalls: [{ toolCallId: "c1", toolName: "echo", input: { value: "x" } }] },
    { text: "done" },
  ]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.deepEqual(
    h.session.appended.map((m) => m.role),
    ["user", "assistant", "tool", "assistant"],
  );
});

test("the step budget stops a runaway tool loop", async () => {
  const spy = spyTool("echo", async () => ({ ok: true, output: "again" }));
  const h = harness([spy.tool], { maxStepsPerTurn: 3 });
  const forever: FakeStep = {
    toolCalls: [{ toolCallId: "c1", toolName: "echo", input: { value: "x" } }],
  };
  const model = fakeModel([forever, forever, forever, forever, forever]);

  await runTurn(h.config, "go", { messages: h.messages, callModel: model.caller });

  assert.equal(model.calls.length, 3);
  assert.ok(h.renderer.events.some((e) => e.startsWith("error:Stopped after 3 steps")));
});

test("an aborted stream ends the turn quietly", async () => {
  const h = harness();
  const controller = new AbortController();
  const abortError = new Error("aborted");
  abortError.name = "AbortError";
  const model = fakeModel([{ text: "part", throws: abortError }]);
  controller.abort();

  await runTurn(h.config, "go", {
    messages: h.messages,
    callModel: model.caller,
    signal: controller.signal,
  });

  assert.ok(!h.renderer.events.some((e) => e.startsWith("error:")));
});

test("a provider error that is not an abort propagates", async () => {
  const h = harness();
  const model = fakeModel([{ text: "x", throws: new Error("429 rate limited") }]);

  await assert.rejects(
    runTurn(h.config, "go", { messages: h.messages, callModel: model.caller }),
    /429 rate limited/,
  );
});

// ---------------------------------------------------------------------------
// runSession
// ---------------------------------------------------------------------------

function fakeSignals(): SignalSource & { fire(): void } {
  const listeners = new Set<() => void>();
  return {
    on(_event: "SIGINT", listener: () => void): unknown {
      listeners.add(listener);
      return this;
    },
    off(_event: "SIGINT", listener: () => void): unknown {
      listeners.delete(listener);
      return this;
    },
    fire(): void {
      for (const l of [...listeners]) l();
    },
  };
}

test("the REPL runs one turn per instruction and stops at EOF", async () => {
  const renderer = fakeRenderer(["first", "  ", "second", null]);
  const h = harness([], {}, renderer);
  const model = fakeModel([{ text: "a" }, { text: "b" }]);

  await runSession(h.config, {
    messages: h.messages,
    callModel: model.caller,
    signals: null,
  });

  assert.equal(model.calls.length, 2);
  assert.deepEqual(
    h.session.appended.filter((m) => m.role === "user").map((m) => m.content),
    ["first", "second"],
  );
});

test("conversation state carries across turns", async () => {
  const renderer = fakeRenderer(["one", "two", null]);
  const h = harness([], {}, renderer);
  const model = fakeModel([{ text: "a" }, { text: "b" }]);

  await runSession(h.config, {
    messages: h.messages,
    callModel: model.caller,
    signals: null,
  });

  const second = model.sentMessages[1];
  assert.ok(second !== undefined);
  assert.equal(second.filter((m) => m.role === "user").length, 2);
});

test("a provider error is reported and the prompt comes back", async () => {
  const renderer = fakeRenderer(["one", "two", null]);
  const h = harness([], {}, renderer);
  const model = fakeModel([
    { text: "x", throws: new Error("502 bad gateway") },
    { text: "recovered" },
  ]);

  await runSession(h.config, {
    messages: h.messages,
    callModel: model.caller,
    signals: null,
  });

  assert.ok(renderer.events.some((e) => e.includes("502 bad gateway")));
  assert.equal(model.calls.length, 2, "the session survived the error");
});

test("SIGINT aborts the in-flight call and ends the session", async () => {
  const signals = fakeSignals();
  const renderer = fakeRenderer(["one", "two", "three"]);
  const h = harness([], {}, renderer);

  const model: ModelCaller = (options) => {
    signals.fire(); // Ctrl-C arrives mid-call
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    return {
      fullStream: (async function* (): AsyncGenerator<StreamPart> {
        if (options.abortSignal?.aborted === true) throw abortError;
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
      response: Promise.resolve({ messages: [] }),
      toolCalls: Promise.resolve([]),
    };
  };

  await runSession(h.config, { messages: h.messages, callModel: model, signals });

  assert.equal(renderer.queue.length, 2, "only the first instruction ran");
  assert.ok(!renderer.events.some((e) => e.startsWith("error:")));
});

test("the SIGINT listener is removed when the session ends", async () => {
  const signals = fakeSignals();
  let registered = 0;
  const wrapped: SignalSource = {
    on(event: "SIGINT", listener: () => void): unknown {
      registered += 1;
      return signals.on(event, listener);
    },
    off(event: "SIGINT", listener: () => void): unknown {
      registered -= 1;
      return signals.off(event, listener);
    },
  };
  const h = harness([], {}, fakeRenderer([null]));

  await runSession(h.config, {
    messages: h.messages,
    callModel: fakeModel([]).caller,
    signals: wrapped,
  });

  assert.equal(registered, 0);
});

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

test("toToolSet exposes every tool by name with no execute", () => {
  const a = spyTool("alpha", async () => ({ ok: true, output: "" }));
  const b = spyTool("beta", async () => ({ ok: true, output: "" }));
  const set = toToolSet([a.tool, b.tool]);
  assert.deepEqual(Object.keys(set).sort(), ["alpha", "beta"]);
  assert.equal((set.alpha as { execute?: unknown }).execute, undefined);
});

test("executeToolCall surfaces a rejected promise as a failed result", async () => {
  const spy = spyTool("boom", async () => {
    throw new Error("nope");
  });
  const h = harness([spy.tool]);
  const ctx = createToolContext(h.config);
  const result = await executeToolCall(
    { toolCallId: "c1", toolName: "boom", input: { value: "x" } },
    new Map([["boom", spy.tool]]),
    ctx,
  );
  assert.equal(result.ok, false);
  assert.match(result.output, /nope/);
});

test("ctx.log reaches renderer.log and never renders as a tool named log", () => {
  const h = harness();
  const ctx = createToolContext(h.config);
  ctx.log("edited src/foo.ts");
  assert.deepEqual(h.renderer.logs, ["edited src/foo.ts"]);
  assert.equal(
    h.renderer.events.some((e) => e.includes("log")),
    false,
  );
});

test("runSession prints the banner before the first prompt", async () => {
  const h = harness([], {}, fakeRenderer([null]));
  await runSession(h.config, { messages: h.messages, signals: null });
  assert.equal(h.renderer.banners.length, 1);
  assert.deepEqual(h.renderer.banners[0], {
    provider: "fake",
    model: "fake-model",
    cwd: "/tmp/agent",
    contextWindow: 1000,
    autoApprove: false,
  });
});

test("isAbort recognises an aborted signal and AbortError by name", () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(isAbort(new Error("whatever"), controller.signal), true);
  const named = new Error("x");
  named.name = "AbortError";
  assert.equal(isAbort(named), true);
  assert.equal(isAbort(new Error("plain")), false);
});
