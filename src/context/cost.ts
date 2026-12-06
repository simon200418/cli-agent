/**
 * Usage accumulation and USD pricing.
 *
 * Input and output tokens are priced separately — on most providers output is
 * several times dearer, so a single blended rate would make the end-of-run
 * number wrong in the direction that matters.
 *
 * The tracker also distinguishes "the provider said zero" from "the provider
 * said nothing". Cost is this agent's headline feature; a $0.0000 that really
 * means "unknown" is worse than no number at all, so unreported calls are
 * counted rather than coerced to zero.
 */

import type { ProviderPricing, Usage } from "../types.js";

const PER_MILLION = 1_000_000;

export interface CostTracker {
  /**
   * Add one model call's usage to the session totals. Pass `undefined` for a
   * figure the provider did not report; when every figure is undefined the
   * call is counted as unreported and contributes nothing.
   */
  record(
    inputTokens: number | undefined,
    outputTokens: number | undefined,
    cachedInputTokens?: number | undefined,
  ): void;
  /** Session totals so far. */
  totals(): Usage;
}

/** USD cost of a single call. Exported so callers can price without recording. */
export function costOf(
  pricing: ProviderPricing,
  inputTokens: number,
  outputTokens: number,
): number {
  const input = (sane(inputTokens) * pricing.inputPerMTok) / PER_MILLION;
  const output = (sane(outputTokens) * pricing.outputPerMTok) / PER_MILLION;
  return input + output;
}

/** A negative or non-finite count is nonsense; treat it as zero. */
function sane(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/** True when the provider gave us a usable number for this field. */
function reported(value: number | undefined): boolean {
  return value !== undefined && Number.isFinite(value);
}

export function createCostTracker(pricing: ProviderPricing): CostTracker {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let costUsd = 0;
  let reportedCalls = 0;
  let unreportedCalls = 0;

  return {
    record(
      input: number | undefined,
      output: number | undefined,
      cached?: number | undefined,
    ): void {
      // A call is "reported" when the provider named at least one of the two
      // billable figures. Cached input alone is not enough: it is a subset of
      // an input count we would then be missing.
      if (!reported(input) && !reported(output)) {
        unreportedCalls += 1;
        return;
      }
      reportedCalls += 1;
      const i = sane(input);
      const o = sane(output);
      inputTokens += i;
      outputTokens += o;
      cachedInputTokens += sane(cached);
      costUsd += costOf(pricing, i, o);
    },
    totals(): Usage {
      return {
        inputTokens,
        outputTokens,
        cachedInputTokens,
        costUsd,
        reportedCalls,
        unreportedCalls,
      };
    },
  };
}
