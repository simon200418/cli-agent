/**
 * The model catalogue.
 *
 * Pure data plus the factory needed to turn an entry into an AI SDK model.
 * Nothing here reads the environment or constructs a client, so the
 * catalogue can be printed (`--list-models`) without any API key present.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type { ProviderPricing } from "../types.js";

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
