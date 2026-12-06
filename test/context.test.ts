import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModelMessage } from "ai";
import type { ProviderSpec } from "../src/types.js";
import {
  SNIP_CHAR_THRESHOLD,
  SUMMARY_OPEN,
  collapseShaper,
  createContextManager,
  microcompactShaper,
  runPipeline,
  segmentIntoBlocks,
  snipShaper,
  type Shaper,
  type ShaperContext,
  type Summarizer,
} from "../src/context/index.js";
import { createTokenCounter } from "../src/context/tokens.js";
import { costOf, createCostTracker } from "../src/context/cost.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const provider: ProviderSpec = {
  id: "test",
  // A bare string is a valid LanguageModel in the AI SDK; the tests always
  // inject a summariser, so the model is never actually invoked.
  model: "test-model",
  modelId: "test-model",
  contextWindow: 1000,
  pricing: { inputPerMTok: 3, outputPerMTok: 15 },
};

const stubSummary =
  "## Task\nship it\n## Done\nedited src/a.ts\n## Learned\nbuild is tsc\n## Remaining\nrun tests";

const stubSummarizer: Summarizer = async () => ({
  text: stubSummary,
  usage: { inputTokens: 100, outputTokens: 20 },
});

function manager(
  opts: Partial<Parameters<typeof createContextManager>[0]> = {},
) {
  return createContextManager({ provider, summarize: stubSummarizer, ...opts });
}

const counter = createTokenCounter();

function shaperCtx(overrides: Partial<ShaperContext> = {}): ShaperContext {
  return {
    count: (messages) => counter.messages(messages),
    budget: 450,
    preserveTurns: 2,
    summarize: stubSummarizer,
    ...overrides,
  };
}

function systemMsg(text: string): ModelMessage {
  return { role: "system", content: text };
}

function userMsg(text: string): ModelMessage {
  return { role: "user", content: text };
}

function assistantText(text: string): ModelMessage {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function assistantToolCall(
  id: string,
  name: string,
  input: unknown,
): ModelMessage {
  return {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: id, toolName: name, input }],
  };
}

function toolResult(id: string, name: string, output: string): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: id,
        toolName: name,
        output: { type: "text", value: output },
      },
    ],
  };
}

function toolError(id: string, name: string, message: string): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: id,
        toolName: name,
        output: { type: "error-text", value: message },
      },
    ],
  };
}

/** A realistic session: system prompt plus `turns` user/assistant/tool cycles. */
function session(turns: number): ModelMessage[] {
  const messages: ModelMessage[] = [
    systemMsg("You are a coding agent. Obey the user."),
  ];
  for (let i = 0; i < turns; i++) {
    messages.push(
      userMsg(`please do step ${i} in src/mod${i}.ts, it is quite important`),
    );
    messages.push(
      assistantToolCall(`call-${i}`, "read_file", { path: `src/mod${i}.ts` }),
    );
    messages.push(
      toolResult(`call-${i}`, "read_file", `contents of module ${i} `.repeat(20)),
    );
    messages.push(assistantText(`done with step ${i}, I edited src/mod${i}.ts`));
  }
  return messages;
}

/**
 * The provider-API invariant: every tool-result must have its tool-call still
 * present, and every tool-call must still have its result.
 */
function assertToolPairing(messages: readonly ModelMessage[]): void {
  const opened = new Set<string>();
  const resolved = new Set<string>();

  for (const message of messages) {
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== "object" || part === null) continue;
      if (part.type === "tool-call") opened.add(part.toolCallId);
      if (part.type === "tool-result") {
        resolved.add(part.toolCallId);
        assert.ok(
          opened.has(part.toolCallId),
          `orphaned tool-result ${part.toolCallId}: its tool-call was dropped`,
        );
      }
    }
  }
  for (const id of opened) {
    assert.ok(resolved.has(id), `dangling tool-call ${id}: its result was dropped`);
  }
}

// ---------------------------------------------------------------------------
// Token counting
// ---------------------------------------------------------------------------

test("countTokens is stable and grows with content", () => {
  const ctx = manager();
  const small = [userMsg("hello")];
  const large = [userMsg("hello ".repeat(500))];

  assert.equal(ctx.countTokens(small), ctx.countTokens(small));
  assert.ok(ctx.countTokens(small) > 0);
  assert.ok(ctx.countTokens(large) > ctx.countTokens(small) * 10);
});

test("countTokens handles tool-call and tool-result parts", () => {
  const ctx = manager();
  const call = ctx.countTokens([
    assistantToolCall("c1", "bash", { command: "ls -la /tmp" }),
  ]);
  const result = ctx.countTokens([toolResult("c1", "bash", "file-a\nfile-b")]);

  assert.ok(call > 8, "tool call must cost more than framing alone");
  assert.ok(result > 8, "tool result must cost more than framing alone");

  const bigger = ctx.countTokens([
    assistantToolCall("c1", "bash", { command: "ls -la /tmp ".repeat(100) }),
  ]);
  assert.ok(bigger > call * 5, "the tool call's input must actually be counted");
});

test("countTokens degrades gracefully on unknown shapes", () => {
  const ctx = manager();
  const weird = [
    { role: "assistant", content: [{ type: "future-part", blob: { a: 1, b: [2] } }] },
    { role: "user", content: { not: "a string or array" } },
    { role: "user", content: [{ type: "image", image: "data:image/png;base64,AA" }] },
    { role: "user" },
  ] as unknown as ModelMessage[];

  assert.doesNotThrow(() => ctx.countTokens(weird));
  assert.ok(ctx.countTokens(weird) > 0);
});

test("countTokens stays fast on degenerate padding", () => {
  // Regression: the BPE merge loop is quadratic inside one whitespace/word
  // piece, so a 48KB run of one character used to hang the process outright.
  const ctx = manager();
  const padded = [
    userMsg("-".repeat(48_000)),
    userMsg(" ".repeat(48_000)),
    toolResult("c1", "cat", "=".repeat(100_000)),
  ];
  const started = Date.now();
  const tokens = ctx.countTokens(padded);
  assert.ok(Date.now() - started < 1_000, "counting must not take seconds");
  assert.ok(tokens > 1_000);
});

test("two counters agree on the same text", () => {
  const a = createTokenCounter();
  const b = createTokenCounter();
  assert.equal(a.text("the quick brown fox"), b.text("the quick brown fox"));
});

// ---------------------------------------------------------------------------
// Threshold
// ---------------------------------------------------------------------------

test("shouldCompact triggers at the configured fraction", () => {
  const ctx = manager({ compactThreshold: 0.75 });
  // contextWindow 1000 → threshold 750 tokens.
  assert.equal(ctx.shouldCompact([userMsg("short")]), false);
  assert.equal(ctx.shouldCompact([userMsg("word ".repeat(2000))]), true);
});

test("a lower threshold fires earlier than a higher one", () => {
  const messages = [userMsg("word ".repeat(300))]; // ~300 of a 1000 window
  assert.equal(manager({ compactThreshold: 0.2 }).shouldCompact(messages), true);
  assert.equal(manager({ compactThreshold: 0.9 }).shouldCompact(messages), false);
});

// ---------------------------------------------------------------------------
// Block segmentation
// ---------------------------------------------------------------------------

test("block segmentation never splits a tool call from its result", () => {
  const body = session(3).slice(1);
  const blocks = segmentIntoBlocks(body);
  assert.ok(blocks.length > 1);
  for (const block of blocks) {
    assertToolPairing(body.slice(block.start, block.end));
  }
});

test("block segmentation terminates on malformed conversations", () => {
  // Shapes the cursor could plausibly fail to advance past: orphaned tool
  // messages, an unresolved tool call, and messages with no content at all.
  const malformed = [
    toolResult("ghost", "read", "result with no call"),
    toolResult("ghost2", "read", "another"),
    assistantToolCall("never-answered", "bash", { command: "sleep" }),
    { role: "user" },
    { role: "assistant", content: null },
    ...Array.from({ length: 50 }, (_, i) => toolResult(`t${i}`, "read", "x")),
  ] as unknown as ModelMessage[];

  const started = Date.now();
  const blocks = segmentIntoBlocks(malformed);
  assert.ok(Date.now() - started < 1_000);
  // Every message lands in exactly one block, in order, with no gaps.
  assert.equal(blocks[0]?.start, 0);
  assert.equal(blocks[blocks.length - 1]?.end, malformed.length);
  for (let i = 1; i < blocks.length; i++) {
    assert.equal(blocks[i]?.start, blocks[i - 1]?.end, "blocks must tile the array");
  }
});

test("a parallel multi-call turn is one block", () => {
  const body: ModelMessage[] = [
    userMsg("look at both files"),
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "a", toolName: "read", input: { p: "a" } },
        { type: "tool-call", toolCallId: "b", toolName: "read", input: { p: "b" } },
      ],
    },
    toolResult("a", "read", "aaa"),
    toolResult("b", "read", "bbb"),
    assistantText("both read"),
  ];
  const blocks = segmentIntoBlocks(body);
  // user | (call,call,result,result) | text
  assert.deepEqual(
    blocks.map((b) => [b.start, b.end]),
    [
      [0, 1],
      [1, 4],
      [4, 5],
    ],
  );
});

// ---------------------------------------------------------------------------
// Shaper: snip
// ---------------------------------------------------------------------------

function giantSession(): ModelMessage[] {
  return [
    systemMsg("system prompt"),
    userMsg("read the big file"),
    assistantToolCall("big", "read_file", { path: "src/huge.ts" }),
    toolResult("big", "read_file", "x".repeat(SNIP_CHAR_THRESHOLD * 8)),
    assistantText("that file is large; the important symbol is createFoo"),
  ];
}

test("snip stubs huge tool results without touching pairing", async () => {
  const input = giantSession();
  const before = counter.messages(input);
  const result = await snipShaper.apply(input, shaperCtx({ preserveTurns: 1 }));

  assert.equal(result.changed, true);
  assert.equal(result.dropped, 0, "snip rewrites, it never removes messages");
  assert.equal(result.messages.length, input.length);
  assertToolPairing(result.messages);
  assert.ok(counter.messages(result.messages) < before / 10);
  assert.equal(result.messages[0]?.role, "system");
  assert.ok(
    JSON.stringify(result.messages).includes("elided to save context"),
    "the stub must say what was removed",
  );
});

test("snip leaves the preserved tail and small results alone", async () => {
  const small = session(2);
  assert.equal((await snipShaper.apply(small, shaperCtx())).changed, false);

  // With the giant inside the preserved tail, it must survive verbatim.
  const input = giantSession();
  const result = await snipShaper.apply(input, shaperCtx({ preserveTurns: 10 }));
  assert.equal(result.changed, false);
});

// ---------------------------------------------------------------------------
// Shaper: microcompact
// ---------------------------------------------------------------------------

test("microcompact drops failed and repeated tool turns, keeping pairing", async () => {
  const input: ModelMessage[] = [
    systemMsg("system prompt"),
    userMsg("find the config loader"),
    assistantToolCall("g1", "grep", { pattern: "loadConfig" }),
    toolError("g1", "grep", "error: no matches found"),
    assistantToolCall("g2", "bash", { command: "npm run nope" }),
    toolError("g2", "bash", "command failed with exit code 1"),
    assistantToolCall("g3", "grep", { pattern: "loadConfig" }),
    toolResult("g3", "grep", "src/config.ts:12"),
    assistantText("found it in src/config.ts"),
    userMsg("good, now edit it"),
    assistantText("editing"),
  ];

  const result = await microcompactShaper.apply(
    input,
    shaperCtx({ preserveTurns: 2 }),
  );

  assert.equal(result.changed, true);
  assert.ok(result.dropped > 0);
  assertToolPairing(result.messages);

  const flat = JSON.stringify(result.messages);
  assert.ok(flat.includes("context note"), "a note must record what was dropped");
  assert.ok(!flat.includes("npm run nope") || flat.includes("context note"));
  // Assistant prose carries decisions and must survive.
  assert.ok(flat.includes("found it in src/config.ts"));
  assert.equal(result.messages[0]?.role, "system");
  // The tail is verbatim.
  assert.deepEqual(result.messages.slice(-2), input.slice(-2));
});

test("microcompact leaves a healthy conversation alone", async () => {
  const result = await microcompactShaper.apply(session(4), shaperCtx());
  assert.equal(result.changed, false, "successful, distinct turns are not low-value");
});

// ---------------------------------------------------------------------------
// Pipeline ordering
// ---------------------------------------------------------------------------

test("the pipeline stops before the model call when a cheap shaper suffices", async () => {
  let calls = 0;
  const spy: Summarizer = async () => {
    calls += 1;
    return { text: "summary", usage: { inputTokens: 1, outputTokens: 1 } };
  };

  const result = await runPipeline(
    giantSession(),
    shaperCtx({ preserveTurns: 1, summarize: spy, budget: 450 }),
  );

  assert.deepEqual(result.applied, ["snip"]);
  assert.equal(calls, 0, "collapse must not run once the budget is met");
  assert.equal(result.usage, undefined);
});

test("the pipeline reaches collapse when cheap shapers are not enough", async () => {
  const result = await runPipeline(session(8), shaperCtx({ preserveTurns: 2 }));
  assert.ok(result.applied.includes("collapse"));
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20 });
  assertToolPairing(result.messages);
});

test("the pipeline does nothing when already under budget", async () => {
  const input = session(1);
  const result = await runPipeline(
    input,
    shaperCtx({ budget: 1_000_000, preserveTurns: 0 }),
  );
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.messages, input);
});

test("every shaper preserves pairing and the system prompt", async () => {
  const shapers: Shaper[] = [snipShaper, microcompactShaper, collapseShaper];
  const inputs = [session(5), giantSession()];
  for (const shaper of shapers) {
    for (const input of inputs) {
      for (const preserveTurns of [0, 1, 3, 7]) {
        const result = await shaper.apply(input, shaperCtx({ preserveTurns }));
        assertToolPairing(result.messages);
        assert.equal(
          result.messages.filter((m) => m.role === "system").length,
          1,
          `${shaper.name} dropped the system prompt`,
        );
        assert.equal(result.messages[0]?.role, "system");
        const first = result.messages.find((m) => m.role !== "system");
        assert.notEqual(
          first?.role,
          "tool",
          `${shaper.name} left a tool message at the head`,
        );
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Compaction through the manager
// ---------------------------------------------------------------------------

test("compaction preserves tool-call / tool-result pairing at every cut", async () => {
  for (let preserve = 0; preserve <= 12; preserve++) {
    const ctx = manager({ preserveTurns: preserve });
    const { messages } = await ctx.compact(session(5));
    assertToolPairing(messages);
    const first = messages.find((m) => m.role !== "system");
    assert.notEqual(first?.role, "tool", `preserve=${preserve} left a tool message first`);
  }
});

test("the system prompt survives compaction verbatim", async () => {
  const ctx = manager({ preserveTurns: 2 });
  const input = session(6);
  const { messages } = await ctx.compact(input);

  const systems = messages.filter((m) => m.role === "system");
  assert.equal(systems.length, 1);
  assert.equal(systems[0]?.content, "You are a coding agent. Obey the user.");
  assert.equal(messages[0]?.role, "system", "system prompt must stay at the front");
});

test("token count drops after compaction", async () => {
  const ctx = manager({ preserveTurns: 2 });
  const input = session(8);
  const before = ctx.countTokens(input);
  const { messages, event } = await ctx.compact(input);

  assert.equal(event.tokensBefore, before);
  assert.ok(event.tokensAfter < event.tokensBefore, "compaction must free tokens");
  assert.equal(ctx.countTokens(messages), event.tokensAfter);
  assert.ok(event.droppedMessages > 0);
  assert.equal(messages.length, input.length - event.droppedMessages);
});

test("the summary message carries the model's summary", async () => {
  const ctx = manager({ preserveTurns: 2 });
  const { messages } = await ctx.compact(session(5));
  const summary = messages.find(
    (m) => typeof m.content === "string" && m.content.includes(SUMMARY_OPEN),
  );
  assert.ok(summary, "a synthetic summary message must be present");
  assert.equal(summary?.role, "user");
  assert.ok(String(summary?.content).includes("src/a.ts"), "file paths must survive");
});

test("the most recent turns survive verbatim", async () => {
  const ctx = manager({ preserveTurns: 4 });
  const input = session(6);
  const { messages } = await ctx.compact(input);
  assert.deepEqual(messages.slice(-4), input.slice(-4));
});

test("summarisation runs in a forked context, not the live conversation", async () => {
  let seen: { system: string; messages: ModelMessage[] } | null = null;
  const ctx = createContextManager({
    provider,
    preserveTurns: 2,
    summarize: async ({ fork }) => {
      seen = fork;
      return { text: stubSummary };
    },
  });
  const input = session(6);
  await ctx.compact(input);

  assert.ok(seen, "the summariser must be handed a fork");
  const fork = seen as unknown as { system: string; messages: ModelMessage[] };
  assert.ok(fork.system.includes("## Task"), "the four headings are requested");
  assert.ok(fork.system.includes("## Remaining"));
  assert.equal(fork.messages.length, 1, "the fork is self-contained");
  assert.equal(fork.messages[0]?.role, "user");
  // The fork must not replay the live conversation's own messages.
  assert.equal(fork.messages.filter((m) => m.role === "system").length, 0);
  assert.equal(fork.messages.filter((m) => m.role === "tool").length, 0);
  assert.ok(String(fork.messages[0]?.content).includes("src/mod0.ts"));
});

test("compaction is a no-op when there is nothing older than the tail", async () => {
  const ctx = manager({ preserveTurns: 50 });
  const input = session(2);
  const { messages, event } = await ctx.compact(input);

  assert.deepEqual(messages, input);
  assert.equal(event.droppedMessages, 0);
  assert.equal(event.tokensBefore, event.tokensAfter);
  assert.equal(ctx.compactionCount(), 0, "a no-op must not count as a compaction");
});

test("four compaction cycles keep the thread and stay valid", async () => {
  const ctx = manager({ preserveTurns: 4 });
  let messages: ModelMessage[] = session(6);

  for (let cycle = 0; cycle < 4; cycle++) {
    const before = ctx.countTokens(messages);
    const result = await ctx.compact(messages);
    messages = result.messages;
    assert.ok(result.event.tokensAfter < before, `cycle ${cycle} freed nothing`);
    assertToolPairing(messages);
    assert.equal(messages[0]?.role, "system");
    assert.ok(
      messages.some((m) => String(m.content).includes(SUMMARY_OPEN)),
      "the thread must carry a summary forward",
    );
    messages = [...messages, ...session(4).slice(1)];
  }

  assert.equal(ctx.compactionCount(), 4);
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
});

test("a failing summariser degrades instead of throwing", async () => {
  const ctx = createContextManager({
    provider,
    preserveTurns: 2,
    summarize: async () => {
      throw new Error("provider 500");
    },
  });
  const { messages, event } = await ctx.compact(session(5));
  assert.ok(event.droppedMessages > 0);
  assert.ok(messages.some((m) => String(m.content).includes(SUMMARY_OPEN)));
  assertToolPairing(messages);
});

// ---------------------------------------------------------------------------
// Usage and cost
// ---------------------------------------------------------------------------

test("recordUsage accumulates input and output at separate prices", () => {
  const ctx = manager();
  ctx.recordUsage(1_000_000, 0);
  assert.equal(ctx.totals().costUsd, 3);
  ctx.recordUsage(0, 1_000_000);
  assert.equal(ctx.totals().costUsd, 18);
  assert.deepEqual(ctx.totals(), {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cachedInputTokens: 0,
    costUsd: 18,
    reportedCalls: 2,
    unreportedCalls: 0,
  });
});

test("cost tracker ignores nonsense usage numbers", () => {
  const tracker = createCostTracker({ inputPerMTok: 3, outputPerMTok: 15 });
  tracker.record(Number.NaN, -5);
  assert.deepEqual(tracker.totals(), {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    costUsd: 0,
    // NaN is not a report, but -5 is a (nonsense) one, so the call still
    // counted as reported — it is clamped, not treated as unknown.
    reportedCalls: 1,
    unreportedCalls: 0,
  });
  assert.equal(costOf({ inputPerMTok: 3, outputPerMTok: 15 }, 500_000, 100_000), 3);
});

test("a call that reports nothing is counted, not totalled as zero", () => {
  const ctx = manager();
  ctx.recordUsage(undefined, undefined);
  ctx.recordUsage(undefined, undefined);
  const totals = ctx.totals();
  assert.equal(totals.reportedCalls, 0);
  assert.equal(totals.unreportedCalls, 2);
  assert.equal(totals.inputTokens, 0);
  assert.equal(totals.costUsd, 0);
});

test("a reported zero is distinguishable from an unreported call", () => {
  const reportedZero = manager();
  reportedZero.recordUsage(0, 0);
  assert.equal(reportedZero.totals().reportedCalls, 1);
  assert.equal(reportedZero.totals().unreportedCalls, 0);

  const silent = manager();
  silent.recordUsage(undefined, undefined);
  assert.equal(silent.totals().reportedCalls, 0);
  assert.equal(silent.totals().unreportedCalls, 1);

  assert.notDeepEqual(reportedZero.totals(), silent.totals());
});

test("recordUsage accumulates cached input tokens separately", () => {
  const ctx = manager();
  ctx.recordUsage(161, 17, 5);
  ctx.recordUsage(200, 20, 10);
  const totals = ctx.totals();
  assert.equal(totals.inputTokens, 361);
  assert.equal(totals.cachedInputTokens, 15);
  // Cached input is a subset of input, never added on top of it.
  assert.ok(totals.cachedInputTokens < totals.inputTokens);
});

test("a partly reporting session totals only what was reported", () => {
  const ctx = manager();
  ctx.recordUsage(100, 10);
  ctx.recordUsage(undefined, undefined);
  const totals = ctx.totals();
  assert.equal(totals.inputTokens, 100);
  assert.equal(totals.reportedCalls, 1);
  assert.equal(totals.unreportedCalls, 1);
});

test("compaction bills its own summarisation call", async () => {
  const ctx = manager({ preserveTurns: 2 });
  await ctx.compact(session(5));
  const totals = ctx.totals();
  assert.equal(totals.inputTokens, 100);
  assert.equal(totals.outputTokens, 20);
  assert.ok(totals.costUsd > 0);
  assert.equal(ctx.compactionCount(), 1);
});
