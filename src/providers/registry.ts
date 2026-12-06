/**
 * The model catalogue.
 *
 * Pure data plus the factory needed to turn an entry into an AI SDK model.
 * Nothing here reads the environment or constructs a client, so the
 * catalogue can be printed (`--list-models`) without any API key present.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import type { ProviderPricing } from "../types.js";

/**
 * The price of a model the catalogue does not know.
 *
 * NaN, not zero. Zero is a claim - "this call was free" - and it is the one
 * claim a cost display must never make wrongly. NaN propagates through
 * `costOf` into the session total, where `toFixed` renders it `NaN` rather
 * than a dollar figure, so an unpriced run reads as unpriced instead of as
 * cheap. Nothing in the printed catalogue carries this: it is produced only
 * for a pass-through model id resolved at run time (see `passThroughModel`).
 */
export const UNKNOWN_PRICING: ProviderPricing = {
  inputPerMTok: Number.NaN,
  outputPerMTok: Number.NaN,
};

/** False when the rates are the `UNKNOWN_PRICING` sentinel. */
export function isPricingKnown(pricing: ProviderPricing): boolean {
  return (
    Number.isFinite(pricing.inputPerMTok) &&
    Number.isFinite(pricing.outputPerMTok)
  );
}

/** One concrete model offered by a provider. */
export interface ModelEntry {
  readonly id: string;
  /** One line for `--list-models`. */
  readonly description: string;
  /** Total context window in tokens; drives the compaction threshold. */
  readonly contextWindow: number;
  readonly pricing: ProviderPricing;
}

/** One provider and every model the agent will run on it. */
export interface ProviderEntry {
  readonly id: string;
  readonly label: string;
  /**
   * Env var holding the credential, checked before a model is built.
   *
   * `null` means the provider needs no credential at all. That is not a
   * relaxed check for the hosted providers: it is a per-provider fact.
   * A local Ollama server listens on localhost and authenticates nobody,
   * so there is no key to demand and demanding one would make the
   * provider unusable for its entire purpose.
   */
  readonly apiKeyEnvVar: string | null;
  /** Model id used when none is given. */
  readonly defaultModelId: string;
  readonly models: readonly ModelEntry[];
  /**
   * Accept a model id that is NOT in `models`.
   *
   * Omitted - the normal case - means the catalogue is the whole truth and an
   * unknown id is a typo worth rejecting loudly. A provider defines this only
   * when its real catalogue cannot be pinned down in source: OpenRouter fronts
   * hundreds of models that change weekly, so a fixed list there would reject
   * most of what the user is paying for.
   *
   * Return undefined to reject the id anyway. Returning an entry means the
   * agent will run on it with whatever context window and pricing the entry
   * states - which, for an id nobody has verified, is `UNKNOWN_PRICING`.
   */
  passThroughModel?(modelId: string): ModelEntry | undefined;
  /** Extra line appended to the "unknown model" error, when one helps. */
  readonly passThroughHint?: string;
  /**
   * Build an AI SDK model. Called only after the API key is verified,
   * so `apiKey` is undefined only when `apiKeyEnvVar` is null.
   */
  createModel(modelId: string, apiKey: string | undefined): LanguageModel;
}

const anthropicModels: readonly ModelEntry[] = [
  {
    id: "claude-opus-5-5",
    description: "Most capable; deep reasoning and long-horizon agentic work.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 4.0, outputPerMTok: 20.0 },
  },
  {
    id: "claude-sonnet-5-5",
    description: "Balanced speed and capability; the default for this agent.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 2.0, outputPerMTok: 10.0 },
  },
  {
    id: "claude-haiku-5-5",
    description: "Fast and cheap; good for narrow or high-volume turns.",
    contextWindow: 1_000_000,
    // Rates below are the <=100K-prompt tier. Anthropic charges a higher tier
    // ($0.50 / $2.50 per MTok) once the prompt exceeds 100K tokens, which this
    // flat two-number shape cannot express, so long sessions under-report cost.
    // TODO verify: confirm the 100K tier break and whether ProviderPricing
    // should grow a long-prompt tier before trusting Haiku cost totals.
    pricing: { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  },
];

// TODO verify: every OpenAI figure below (context window and both prices) is a
// plausible placeholder, not a confirmed rate. Check the gpt-5.4 family rows on
// https://platform.openai.com/docs/pricing and the context windows on the model
// pages before relying on cost totals or the compaction threshold.
const openaiModels: readonly ModelEntry[] = [
  {
    id: "gpt-5.4",
    description: "Current general-purpose chat model; the OpenAI default here.",
    contextWindow: 400_000, // TODO verify: gpt-5.4 total context window.
    pricing: { inputPerMTok: 1.25, outputPerMTok: 10.0 }, // TODO verify
  },
  {
    id: "gpt-5.4-mini",
    description: "Cheaper, faster sibling of gpt-5.4.",
    contextWindow: 400_000, // TODO verify: gpt-5.4-mini total context window.
    pricing: { inputPerMTok: 0.25, outputPerMTok: 2.0 }, // TODO verify
  },
  {
    id: "gpt-5.4-nano",
    description: "Smallest and cheapest; narrow, high-volume turns.",
    contextWindow: 400_000, // TODO verify: gpt-5.4-nano total context window.
    pricing: { inputPerMTok: 0.05, outputPerMTok: 0.4 }, // TODO verify
  },
];

// ---------------------------------------------------------------------------
// Ollama (local)
// ---------------------------------------------------------------------------
//
// WHAT THIS PROVIDER IS FOR, PLAINLY: running the agent end to end without a
// paid API key. Small local models are substantially weaker at multi-step tool
// calling than frontier models. They drop tool calls, emit malformed arguments,
// repeat a step instead of advancing, and stop early. Their context windows are
// also far smaller, so compaction fires much sooner than it would on a hosted
// model. Use this provider to verify the plumbing - that the loop runs, tools
// execute, the compaction trigger fires, and session resume rebuilds the
// conversation. Do NOT use it to judge how good the agent is. A task this
// provider fails is not evidence of an agent bug, and a task it passes is not
// evidence the agent is good.
//
// Ollama speaks the OpenAI chat-completions API at <baseURL>/v1, which is why
// the openai-compatible adapter is the right client here.

/** Env var overriding the Ollama endpoint. */
export const OLLAMA_BASE_URL_ENV_VAR = "OLLAMA_BASE_URL";

/** Where Ollama listens by default; `/v1` is its OpenAI-compatible surface. */
export const OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434/v1";

export function ollamaBaseUrl(): string {
  const configured = process.env[OLLAMA_BASE_URL_ENV_VAR]?.trim();
  return configured === undefined || configured === ""
    ? OLLAMA_DEFAULT_BASE_URL
    : configured;
}

/**
 * The message a user sees instead of `ECONNREFUSED 127.0.0.1:11434`.
 *
 * A raw connection error sends people hunting through the agent's own code.
 * The actual fix is two commands, so say the two commands.
 */
export function ollamaUnreachableMessage(
  modelId: string,
  baseUrl: string,
): string {
  return (
    `Cannot reach Ollama at ${baseUrl}.\n` +
    `Start the server and pull the model, then run again:\n` +
    `  ollama serve\n` +
    `  ollama pull ${modelId}\n` +
    `If Ollama is listening somewhere else, set ${OLLAMA_BASE_URL_ENV_VAR} ` +
    `(it must end in /v1).`
  );
}

// Local inference is free: no tokens are billed to anyone. The cost line will
// therefore read $0.0000 for every turn on this provider. That is accurate,
// not a bug in the usage accounting - electricity is not on the invoice.
const FREE: ProviderPricing = { inputPerMTok: 0, outputPerMTok: 0 };

const ollamaModels: readonly ModelEntry[] = [
  {
    id: "qwen2.5-coder:7b",
    description: "Local coding model; the Ollama default here. Free.",
    // TODO verify: the usable window depends on how the model was pulled and
    // on Ollama's num_ctx, which commonly defaults LOWER than the model's
    // maximum. Check `ollama show qwen2.5-coder:7b` before trusting this.
    contextWindow: 32_768,
    pricing: FREE,
  },
  {
    id: "llama3.1:8b",
    description: "Local general-purpose model. Free.",
    // TODO verify: same caveat - num_ctx can cap this far below 131072.
    contextWindow: 131_072,
    pricing: FREE,
  },
  {
    id: "qwen2.5-coder:14b",
    description: "Larger local coding model; slower, somewhat steadier. Free.",
    // TODO verify: same caveat as the 7b entry.
    contextWindow: 32_768,
    pricing: FREE,
  },
];

/**
 * Wrap fetch so a dead server surfaces the hint instead of a socket error.
 *
 * This is the lazy reachability check: resolveProvider stays synchronous
 * (callers pass its result straight into the loop), and the first request
 * the model makes is where unreachability actually shows up.
 */
function ollamaFetch(modelId: string, baseUrl: string): typeof fetch {
  return async (input, init) => {
    try {
      return await fetch(input, init);
    } catch (cause) {
      throw new Error(ollamaUnreachableMessage(modelId, baseUrl), { cause });
    }
  };
}

// ---------------------------------------------------------------------------
// OpenRouter (one key, hundreds of models)
// ---------------------------------------------------------------------------
//
// OpenRouter is a router, not a lab: one OPENROUTER_API_KEY reaches models from
// Anthropic, OpenAI, Google, DeepSeek, Meta, Z.ai and dozens more, under
// `vendor/model` ids. Its catalogue was 739 models when this list was written
// and it changes weekly, so a fixed list in source would be wrong within days
// and would reject most of what the key can actually reach. The curated entries
// below exist for `--list-models` - a starting point with verified prices - and
// `passThroughModel` below carries everything else.
//
// Prices read from https://openrouter.ai/models on 2026-12-06, USD per MTok.
// TODO verify: that page and https://openrouter.ai/api/v1/models disagree about
// id spelling - the JSON endpoint returns suffixed ids such as
// "anthropic/claude-sonnet-5.5[1m]" and doubled prefixes such as
// "anthropic/google/gemini-4-neon[1m]", while the HTML catalogue shows the
// plain ids used below. The plain ids are the documented request form, but
// confirm against a live call before trusting either spelling.
const openrouterModels: readonly ModelEntry[] = [
  {
    id: "anthropic/claude-sonnet-5.5",
    description: "Claude Sonnet 5.5 via OpenRouter; the default here.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 2.0, outputPerMTok: 10.0 },
  },
  {
    id: "anthropic/claude-opus-5.5",
    description: "Claude Opus 5.5 via OpenRouter; most capable, dearest.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 4.0, outputPerMTok: 20.0 },
  },
  {
    id: "openai/gpt-6.2-sol",
    description: "OpenAI GPT-6.2 Sol via OpenRouter.",
    contextWindow: 1_100_000,
    pricing: { inputPerMTok: 2.0, outputPerMTok: 10.0 },
  },
  {
    id: "google/gemini-4-neon",
    description: "Google Gemini 4 Neon via OpenRouter.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 3.0, outputPerMTok: 15.0 },
  },
  {
    id: "deepseek/deepseek-v4.1-flash",
    description: "DeepSeek V4.1 Flash via OpenRouter; very cheap, strong code.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 0.0501, outputPerMTok: 0.2004 },
  },
  {
    id: "z-ai/glm-5.3",
    description: "Z.ai GLM-5.3 via OpenRouter; cheap open-weights general model.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 0.0697, outputPerMTok: 1.4 },
  },
];

/** Overrides the context window assumed for a pass-through OpenRouter model. */
export const OPENROUTER_CONTEXT_WINDOW_ENV_VAR = "OPENROUTER_CONTEXT_WINDOW";

/**
 * Window assumed for a pass-through model, when the env var says nothing.
 *
 * This is a guess and is labelled as one. Guessing too HIGH is the dangerous
 * direction: compaction would never fire and the provider would reject an
 * oversized prompt outright. Guessing low only makes the agent compact sooner
 * than it had to, which costs efficiency rather than the run, so the default
 * sits at a floor most routed models clear rather than at the 1M the headline
 * models offer.
 */
export const OPENROUTER_DEFAULT_CONTEXT_WINDOW = 128_000;

export function openrouterPassThroughContextWindow(): number {
  const raw = process.env[OPENROUTER_CONTEXT_WINDOW_ENV_VAR]?.trim();
  if (raw === undefined || raw === "") return OPENROUTER_DEFAULT_CONTEXT_WINDOW;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : OPENROUTER_DEFAULT_CONTEXT_WINDOW;
}

/** OpenRouter ids are `vendor/model`, optionally `vendor/model:variant`. */
const OPENROUTER_ID_SHAPE = /^[^\s/:]+\/[^\s/]+$/;

/**
 * Turn any plausible OpenRouter id into a runnable entry.
 *
 * The shape check is not pedantry: it is the difference between "you asked for
 * a model this router does not list" and "you typed `gpt-4o` where an
 * OpenRouter id goes". A bare vendor-less id is always the second, and catching
 * it here produces a useful error instead of a 404 three seconds into a run.
 */
function openrouterPassThrough(modelId: string): ModelEntry | undefined {
  if (!OPENROUTER_ID_SHAPE.test(modelId)) return undefined;
  return {
    id: modelId,
    description: "Pass-through OpenRouter model; price and window unverified.",
    contextWindow: openrouterPassThroughContextWindow(),
    // Nobody has checked what this model costs, so the session total will read
    // $NaN rather than a number. That is the honest answer: see UNKNOWN_PRICING.
    pricing: UNKNOWN_PRICING,
  };
}

// ---------------------------------------------------------------------------
// Google (Gemini)
// ---------------------------------------------------------------------------
//
// Prices and ids read from https://aistudio.google.com/docs/pricing and
// https://aistudio.google.com/docs/models on 2026-12-06, paid tier, USD/MTok.
// Note that gemini-2.5-pro and gemini-2.5-flash are published as deprecated and
// are deliberately absent.
const googleModels: readonly ModelEntry[] = [
  {
    id: "gemini-4-carbon",
    description: "Most capable Gemini; deep reasoning and long-horizon work.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 4.0, outputPerMTok: 20.0 },
  },
  {
    id: "gemini-4-neon",
    description: "Balanced Gemini; the Google default here.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 3.0, outputPerMTok: 15.0 },
  },
  {
    id: "gemini-4-hydrogen",
    description: "Cheaper, faster Gemini 4; good for narrower turns.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
  },
  {
    id: "gemini-3.5-flash-lite",
    description: "Cheapest Gemini; high-volume, low-difficulty turns.",
    // TODO verify: the models page states no context window for this id. 1M is
    // inferred from its Gemini siblings, NOT read from Google's docs. Check
    // https://aistudio.google.com/docs/models before trusting the compaction
    // threshold on this model.
    contextWindow: 1_048_576,
    pricing: { inputPerMTok: 0.3, outputPerMTok: 2.5 },
  },
];

// ---------------------------------------------------------------------------
// Groq (fast inference)
// ---------------------------------------------------------------------------
//
// Ids, windows and prices read from https://console.groq.com/docs/models on
// 2026-12-06, USD/MTok.
//
// WHAT IS MISSING AND WHY: Groq's Llama models - llama-3.3-70b-versatile and
// llama-3.1-8b-instant - are listed as Enterprise and show "Contact Sales"
// instead of a per-token price. There is no published rate to put here, and a
// made-up one would silently falsify every cost line on this provider, so they
// are omitted rather than priced by guesswork. Add them the day Groq publishes
// a rate. The Qwen entry below is Groq's current Qwen offering and IS priced.
const groqModels: readonly ModelEntry[] = [
  {
    id: "openai/gpt-oss-120b",
    description: "Open-weights 120B on Groq; the fast default here.",
    contextWindow: 131_072,
    pricing: { inputPerMTok: 0.33, outputPerMTok: 0.71 },
  },
  {
    id: "openai/gpt-oss-20b",
    description: "Smaller open-weights model on Groq; cheapest and fastest.",
    contextWindow: 131_072,
    pricing: { inputPerMTok: 0.17, outputPerMTok: 0.36 },
  },
  {
    id: "qwen/qwen3.8-27b",
    description: "Qwen 3.8 27B on Groq. Preview tier, so availability may move.",
    contextWindow: 131_072,
    pricing: { inputPerMTok: 0.8, outputPerMTok: 4.0 },
  },
];

// ---------------------------------------------------------------------------
// DeepSeek
// ---------------------------------------------------------------------------
//
// Prices read from https://api-docs.deepseek.com/quick_start/pricing on
// 2026-12-06, USD/MTok, cache-miss input.
//
// TODO verify: DeepSeek bills peak and off-peak, and off-peak is HALF of peak
// (peak is 01:00-04:00 and 06:00-10:00 UTC on weekdays). The flat two-number
// ProviderPricing shape cannot express a time-of-day rate, so the PEAK rate is
// used below and an off-peak session OVER-reports its cost by 2x. Over-reporting
// is the safe direction, but confirm the window before quoting these totals.
// Cache hits are ~2% of the miss rate and are not modelled either.
const deepseekModels: readonly ModelEntry[] = [
  {
    id: "deepseek-flash",
    description: "DeepSeek Flash; cheap, strong at code. The default here.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 0.3, outputPerMTok: 1.2 },
  },
  {
    id: "deepseek-v4-pro",
    description: "DeepSeek V4 Pro; more capable, several times the price.",
    // TODO verify: the pricing table prints one "1M" across both rows, so this
    // window is read from a shared cell rather than a row of its own.
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 1.32, outputPerMTok: 3.96 },
  },
];

// ---------------------------------------------------------------------------
// xAI (Grok)
// ---------------------------------------------------------------------------
//
// Ids, windows and prices read from https://docs.grok.com/docs/models on
// 2026-12-06, USD/MTok.
//
// TODO verify: xAI prices in two tiers and the break is per REQUEST, not per
// token - a prompt that reaches 200K tokens is billed at double for all of its
// tokens. The rates below are the sub-200K tier, so a long-context session
// UNDER-reports by 2x, which is the wrong direction to be wrong in. Check
// whether ProviderPricing should grow a long-prompt tier before trusting Grok
// totals on large prompts.
const xaiModels: readonly ModelEntry[] = [
  {
    id: "grok-4.7",
    description: "Latest Grok and xAI's recommended model; the default here.",
    contextWindow: 500_000,
    pricing: { inputPerMTok: 2.0, outputPerMTok: 6.0 },
  },
  {
    id: "grok-4.6",
    description: "Previous Grok 4.x; same price, pinned for reproducibility.",
    contextWindow: 500_000,
    pricing: { inputPerMTok: 2.0, outputPerMTok: 6.0 },
  },
  {
    id: "grok-4.3",
    description: "Cheaper Grok with a 1M window; good for long, simple context.",
    contextWindow: 1_000_000,
    pricing: { inputPerMTok: 1.25, outputPerMTok: 2.5 },
  },
];

export const PROVIDERS: readonly ProviderEntry[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    defaultModelId: "claude-sonnet-5-5",
    models: anthropicModels,
    createModel(modelId, apiKey) {
      return createAnthropic({ apiKey })(modelId);
    },
  },
  {
    id: "openai",
    label: "OpenAI",
    apiKeyEnvVar: "OPENAI_API_KEY",
    defaultModelId: "gpt-5.4",
    models: openaiModels,
    createModel(modelId, apiKey) {
      return createOpenAI({ apiKey })(modelId);
    },
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    apiKeyEnvVar: "OPENROUTER_API_KEY",
    defaultModelId: "anthropic/claude-sonnet-5.5",
    models: openrouterModels,
    passThroughModel: openrouterPassThrough,
    passThroughHint:
      "OpenRouter also accepts any id from https://openrouter.ai/models " +
      "in vendor/model form, e.g. meta-llama/llama-3.3-70b-instruct. " +
      "Its price is unknown to this agent, so the cost total will read $NaN.",
    createModel(modelId, apiKey) {
      return createOpenRouter({ apiKey }).chat(modelId);
    },
  },
  {
    id: "google",
    label: "Google",
    apiKeyEnvVar: "GOOGLE_GENERATIVE_AI_API_KEY",
    defaultModelId: "gemini-4-neon",
    models: googleModels,
    createModel(modelId, apiKey) {
      return createGoogleGenerativeAI({ apiKey })(modelId);
    },
  },
  {
    id: "groq",
    label: "Groq",
    apiKeyEnvVar: "GROQ_API_KEY",
    defaultModelId: "openai/gpt-oss-120b",
    models: groqModels,
    createModel(modelId, apiKey) {
      return createGroq({ apiKey })(modelId);
    },
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    apiKeyEnvVar: "DEEPSEEK_API_KEY",
    defaultModelId: "deepseek-flash",
    models: deepseekModels,
    createModel(modelId, apiKey) {
      return createDeepSeek({ apiKey })(modelId);
    },
  },
  {
    id: "xai",
    label: "xAI",
    apiKeyEnvVar: "XAI_API_KEY",
    defaultModelId: "grok-4.7",
    models: xaiModels,
    createModel(modelId, apiKey) {
      return createXai({ apiKey })(modelId);
    },
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    // No credential: a local Ollama server authenticates nobody.
    apiKeyEnvVar: null,
    defaultModelId: "qwen2.5-coder:7b",
    models: ollamaModels,
    createModel(modelId) {
      const baseURL = ollamaBaseUrl();
      return createOpenAICompatible({
        name: "ollama",
        baseURL,
        // Without this the adapter omits `stream_options.include_usage` from
        // the request, so a STREAMED chat completion comes back with no usage
        // chunk at all and the SDK resolves every token count as undefined.
        // The same model answers a non-streamed call with full usage, which
        // is why the numbers look present when probed with curl and vanish in
        // a real session. The loop streams, so this flag is what makes cost
        // accounting work on this provider.
        includeUsage: true,
        fetch: ollamaFetch(modelId, baseURL),
      }).chatModel(modelId);
    },
  },
];

/** Provider used when neither argument nor environment says otherwise. */
export const DEFAULT_PROVIDER_ID = "anthropic";

/** Env vars consulted by resolveProvider, in that order. */
export const PROVIDER_ENV_VAR = "AGENT_PROVIDER";
export const MODEL_ENV_VAR = "AGENT_MODEL";

export function findProvider(providerId: string): ProviderEntry | undefined {
  return PROVIDERS.find((p) => p.id === providerId);
}

export function findModel(
  provider: ProviderEntry,
  modelId: string,
): ModelEntry | undefined {
  return provider.models.find((m) => m.id === modelId);
}
