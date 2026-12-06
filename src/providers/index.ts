/**
 * Provider resolution.
 *
 * Turns a pair of optional strings into a ready-to-use ProviderSpec, or
 * throws an error that tells the user exactly what to fix. Every failure
 * path names the valid options or the env var to set; none of them fall
 * back to a default silently, because a silent fallback bills the user
 * for a model they did not ask for.
 */

import type { ProviderSpec } from "../types.js";
import {
  DEFAULT_PROVIDER_ID,
  MODEL_ENV_VAR,
  PROVIDER_ENV_VAR,
  PROVIDERS,
  findModel,
  findProvider,
  type ModelEntry,
  type ProviderEntry,
} from "./registry.js";

export {
  PROVIDERS,
  DEFAULT_PROVIDER_ID,
  PROVIDER_ENV_VAR,
  MODEL_ENV_VAR,
  OLLAMA_BASE_URL_ENV_VAR,
  OLLAMA_DEFAULT_BASE_URL,
  OPENROUTER_CONTEXT_WINDOW_ENV_VAR,
  OPENROUTER_DEFAULT_CONTEXT_WINDOW,
  UNKNOWN_PRICING,
  isPricingKnown,
  ollamaBaseUrl,
  ollamaUnreachableMessage,
  openrouterPassThroughContextWindow,
} from "./registry.js";
export type { ModelEntry, ProviderEntry } from "./registry.js";

/** Thrown for every resolution failure, so callers can print without a stack. */
export class ProviderResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderResolutionError";
  }
}

function trimmed(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v === undefined || v === "" ? undefined : v;
}

function providerIds(): string {
  return PROVIDERS.map((p) => p.id).join(", ");
}

function modelIds(provider: ProviderEntry): string {
  return provider.models.map((m) => m.id).join(", ");
}

/**
 * The whole catalogue, for `--list-models`.
 *
 * Safe to call without credentials: no client is constructed.
 */
export function listProviders(): readonly ProviderEntry[] {
  return PROVIDERS;
}

/**
 * Resolve provider and model.
 *
 * Order: explicit argument > env var > built-in default. The model is
 * resolved against the chosen provider, so `--provider openai` with
 * AGENT_MODEL set to a Claude id fails loudly rather than guessing.
 */
export function resolveProvider(
  providerId?: string,
  modelId?: string,
): ProviderSpec {
  const wantedProvider =
    trimmed(providerId) ??
    trimmed(process.env[PROVIDER_ENV_VAR]) ??
    DEFAULT_PROVIDER_ID;

  const provider = findProvider(wantedProvider);
  if (provider === undefined) {
    throw new ProviderResolutionError(
      `Unknown provider "${wantedProvider}". Valid providers: ${providerIds()}.`,
    );
  }

  const wantedModel =
    trimmed(modelId) ??
    trimmed(process.env[MODEL_ENV_VAR]) ??
    provider.defaultModelId;

  // A provider whose real catalogue is too large and too fast-moving to pin
  // down in source (today only OpenRouter) gets a second chance to claim the
  // id. Providers without passThroughModel are unaffected: their catalogue is
  // the whole truth and an id outside it is still an error.
  const model: ModelEntry | undefined =
    findModel(provider, wantedModel) ?? provider.passThroughModel?.(wantedModel);
  if (model === undefined) {
    const hint =
      provider.passThroughHint === undefined
        ? ""
        : ` ${provider.passThroughHint}`;
    throw new ProviderResolutionError(
      `Unknown model "${wantedModel}" for provider "${provider.id}". ` +
        `Valid models: ${modelIds(provider)}.${hint}`,
    );
  }

  // The key requirement is per-provider, not global. A provider declares
  // apiKeyEnvVar: null when it genuinely has no credential to check - today
  // only local Ollama. Providers that do name a var are checked exactly as
  // before: no key, no model.
  let apiKey: string | undefined;
  if (provider.apiKeyEnvVar !== null) {
    apiKey = trimmed(process.env[provider.apiKeyEnvVar]);
    if (apiKey === undefined) {
      throw new ProviderResolutionError(
        `Missing API key for ${provider.label}. ` +
          `Set the ${provider.apiKeyEnvVar} environment variable ` +
          `(e.g. export ${provider.apiKeyEnvVar}=...) and run again.`,
      );
    }
  }

  return {
    id: provider.id,
    modelId: model.id,
    model: provider.createModel(model.id, apiKey),
    contextWindow: model.contextWindow,
    pricing: model.pricing,
  };
}
