/**
 * The context manager: the conversation's token budget, in one object.
 *
 * It owns three things the loop must not own itself — how big the
 * conversation is, when to shape it, and what the session has cost — so the
 * loop stays a loop. The shaping itself is a pipeline; see compact.ts.
 */

import type { ModelMessage } from "ai";
import type {
  CompactionEvent,
  ContextManager,
  ProviderSpec,
  Usage,
} from "../types.js";
import { createCostTracker } from "./cost.js";
import { createTokenCounter } from "./tokens.js";
import {
  DEFAULT_PRESERVE_TURNS,
  DEFAULT_SHAPERS,
  createModelSummarizer,
  runPipeline,
  type Shaper,
  type ShaperContext,
  type Summarizer,
} from "./compact.js";

/** Fraction of the context window at which compaction triggers. */
export const DEFAULT_COMPACT_THRESHOLD = 0.75;

/**
 * Fraction of the context window the pipeline shapes *down to*. It must sit
 * well below the trigger, or the next turn re-crosses the threshold and the
 * session compacts on every step.
 */
export const DEFAULT_TARGET_FRACTION = 0.45;

export interface ContextManagerOptions {
  /** Model used for summarisation, context window, and pricing. */
  readonly provider: ProviderSpec;
  /**
   * Compact once the conversation exceeds this fraction of the context
   * window. Default 0.75 — low enough to leave room for the next turn's tool
   * output and the model's reply.
   */
  readonly compactThreshold?: number;
  /** Fraction of the window the pipeline aims to land under. Default 0.45. */
  readonly targetFraction?: number;
  /**
   * How many recent blocks survive verbatim. A "block" is an atomic group:
   * an assistant tool call and its results are one block, never split.
   * Default 6.
   */
  readonly preserveTurns?: number;
  /** Override the summariser; the default calls provider.model in a fork. */
  readonly summarize?: Summarizer;
  /** Override the pipeline. Default: snip, microcompact, collapse. */
  readonly shapers?: readonly Shaper[];
}

export function createContextManager(
  opts: ContextManagerOptions,
): ContextManager {
  const { provider } = opts;
  const threshold = clampFraction(
    opts.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD,
  );
  const target = Math.min(
    threshold,
    clampFraction(opts.targetFraction ?? DEFAULT_TARGET_FRACTION),
  );
  const preserveTurns = Math.max(
    0,
    Math.floor(opts.preserveTurns ?? DEFAULT_PRESERVE_TURNS),
  );

  const counter = createTokenCounter();
  const cost = createCostTracker(provider.pricing);
  const summarize: Summarizer =
    opts.summarize ?? createModelSummarizer(provider);
  const shapers = opts.shapers ?? DEFAULT_SHAPERS;

  let compactions = 0;

  const countTokens = (messages: readonly ModelMessage[]): number =>
    counter.messages(messages);

  const shaperContext: ShaperContext = {
    count: countTokens,
    budget: provider.contextWindow * target,
    preserveTurns,
    summarize,
  };

  return {
    countTokens,

    shouldCompact(messages: readonly ModelMessage[]): boolean {
      return countTokens(messages) > provider.contextWindow * threshold;
    },

    async compact(messages: readonly ModelMessage[]): Promise<{
      messages: ModelMessage[];
      event: CompactionEvent;
    }> {
      const tokensBefore = countTokens(messages);
      const result = await runPipeline(messages, shaperContext, shapers);

      // The model call the pipeline may have made is part of the session's
      // bill; hiding it would make the cost report a lie.
      if (result.usage) {
        cost.record(result.usage.inputTokens, result.usage.outputTokens);
      }
      if (result.applied.length > 0) compactions += 1;

      return {
        messages: result.messages,
        event: {
          droppedMessages: result.dropped,
          tokensBefore,
          tokensAfter: countTokens(result.messages),
        },
      };
    },

    recordUsage(
      inputTokens: number | undefined,
      outputTokens: number | undefined,
      cachedInputTokens?: number | undefined,
    ): void {
      cost.record(inputTokens, outputTokens, cachedInputTokens);
    },

    totals(): Usage {
      return cost.totals();
    },

    compactionCount(): number {
      return compactions;
    },
  };
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_COMPACT_THRESHOLD;
  return Math.min(0.99, Math.max(0.05, value));
}

export { createCostTracker, costOf } from "./cost.js";
export { createTokenCounter, messageToText } from "./tokens.js";
export {
  DEFAULT_PRESERVE_TURNS,
  DEFAULT_SHAPERS,
  SNIP_CHAR_THRESHOLD,
  SUMMARY_CLOSE,
  SUMMARY_OPEN,
  SUMMARY_SYSTEM_PROMPT,
  buildSummarizationContext,
  collapseShaper,
  microcompactShaper,
  planCompaction,
  runPipeline,
  segmentIntoBlocks,
  snipShaper,
  type Shaper,
  type ShaperContext,
  type ShaperResult,
  type Summarizer,
} from "./compact.js";
