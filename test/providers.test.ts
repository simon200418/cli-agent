import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { costOf } from "../src/context/cost.js";

import {
  listProviders,
  resolveProvider,
  ProviderResolutionError,
  MODEL_ENV_VAR,
  PROVIDER_ENV_VAR,
  OLLAMA_BASE_URL_ENV_VAR,
  OLLAMA_DEFAULT_BASE_URL,
  OPENROUTER_CONTEXT_WINDOW_ENV_VAR,
  OPENROUTER_DEFAULT_CONTEXT_WINDOW,
  UNKNOWN_PRICING,
  isPricingKnown,
  ollamaBaseUrl,
  ollamaUnreachableMessage,
  openrouterPassThroughContextWindow,
} from "../src/providers/index.js";

const TOUCHED = [
  PROVIDER_ENV_VAR,
  MODEL_ENV_VAR,
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  OLLAMA_BASE_URL_ENV_VAR,
  OPENROUTER_CONTEXT_WINDOW_ENV_VAR,
] as const;

/** Every keyed provider, with the env var resolveProvider demands for it. */
const KEYED_PROVIDERS = [
  ["anthropic", "ANTHROPIC_API_KEY", "Anthropic"],
  ["openai", "OPENAI_API_KEY", "OpenAI"],
  ["openrouter", "OPENROUTER_API_KEY", "OpenRouter"],
  ["google", "GOOGLE_GENERATIVE_AI_API_KEY", "Google"],
  ["groq", "GROQ_API_KEY", "Groq"],
  ["deepseek", "DEEPSEEK_API_KEY", "DeepSeek"],
  ["xai", "XAI_API_KEY", "xAI"],
] as const;

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const key of TOUCHED) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of TOUCHED) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("listProviders", () => {
  test("exposes every provider the agent can run on", () => {
    const ids = listProviders().map((p) => p.id);
    assert.deepEqual(
      [...ids].sort(),
      [
        "anthropic",
        "deepseek",
        "google",
        "groq",
        "ollama",
        "openai",
        "openrouter",
        "xai",
      ],
    );
  });

  test("needs no credentials", () => {
    assert.ok(listProviders().length > 0);
  });

  test("anthropic carries exactly the Claude 5 ids and defaults to sonnet", () => {
    const anthropic = listProviders().find((p) => p.id === "anthropic");
    assert.ok(anthropic);
    assert.deepEqual(
      anthropic.models.map((m) => m.id),
      ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
    );
    assert.equal(anthropic.defaultModelId, "claude-sonnet-5-5");
  });

  test("every model has a positive window and priced-or-free pricing", () => {
    for (const provider of listProviders()) {
      assert.ok(provider.models.length > 0, `${provider.id} has no models`);
      // Hosted providers bill; a local provider is free. Zero is a real
      // price here, not a missing one, so only keyed providers must be > 0.
      const mustCost = provider.apiKeyEnvVar !== null;
      for (const model of provider.models) {
        assert.ok(model.contextWindow > 0, `${model.id} window`);
        // Nothing printed by --list-models may carry the unknown-price
        // sentinel: a catalogue entry exists only because someone read a
        // published rate for it. UNKNOWN_PRICING is produced at resolve time
        // for pass-through ids and must never leak into the printed list.
        assert.ok(isPricingKnown(model.pricing), `${model.id} price is unknown`);
        assert.ok(model.pricing.inputPerMTok >= 0, `${model.id} input price`);
        assert.ok(model.pricing.outputPerMTok >= 0, `${model.id} output price`);
        if (mustCost) {
          assert.ok(model.pricing.inputPerMTok > 0, `${model.id} input price`);
          assert.ok(model.pricing.outputPerMTok > 0, `${model.id} output`);
        }
      }
      assert.ok(
        provider.models.some((m) => m.id === provider.defaultModelId),
        `${provider.id} default model is not in its catalogue`,
      );
    }
  });
});

describe("resolveProvider resolution order", () => {
  test("defaults to anthropic/claude-sonnet-5-5", () => {
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    const spec = resolveProvider();
    assert.equal(spec.id, "anthropic");
    assert.equal(spec.modelId, "claude-sonnet-5-5");
    assert.equal(spec.contextWindow, 1_000_000);
    assert.deepEqual(spec.pricing, { inputPerMTok: 2.0, outputPerMTok: 10.0 });
    assert.ok(spec.model);
  });

  test("env vars override the default", () => {
    process.env["OPENAI_API_KEY"] = "test-key";
    process.env[PROVIDER_ENV_VAR] = "openai";
    process.env[MODEL_ENV_VAR] = "gpt-5.4-mini";
    const spec = resolveProvider();
    assert.equal(spec.id, "openai");
    assert.equal(spec.modelId, "gpt-5.4-mini");
  });

  test("explicit args override env vars", () => {
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env[PROVIDER_ENV_VAR] = "openai";
    process.env[MODEL_ENV_VAR] = "gpt-5.4";
    const spec = resolveProvider("anthropic", "claude-opus-5-5");
    assert.equal(spec.id, "anthropic");
    assert.equal(spec.modelId, "claude-opus-5-5");
  });

  test("an explicit provider falls back to that provider's default model", () => {
    process.env["OPENAI_API_KEY"] = "test-key";
    const spec = resolveProvider("openai");
    assert.equal(spec.modelId, "gpt-5.4");
  });

  test("blank strings are treated as absent", () => {
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env[PROVIDER_ENV_VAR] = "   ";
    const spec = resolveProvider("  ", "  ");
    assert.equal(spec.id, "anthropic");
    assert.equal(spec.modelId, "claude-sonnet-5-5");
  });
});

describe("resolveProvider failures", () => {
  test("missing ANTHROPIC_API_KEY names the variable", () => {
    assert.throws(
      () => resolveProvider("anthropic"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        assert.match(err.message, /ANTHROPIC_API_KEY/);
        return true;
      },
    );
  });

  test("missing OPENAI_API_KEY names the variable", () => {
    assert.throws(
      () => resolveProvider("openai"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        assert.match(err.message, /OPENAI_API_KEY/);
        return true;
      },
    );
  });

  test("a whitespace-only key counts as missing", () => {
    process.env["ANTHROPIC_API_KEY"] = "   ";
    assert.throws(() => resolveProvider("anthropic"), /ANTHROPIC_API_KEY/);
  });

  test("unknown provider lists the valid providers", () => {
    assert.throws(
      () => resolveProvider("gemini"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        assert.match(err.message, /gemini/);
        assert.match(err.message, /anthropic/);
        assert.match(err.message, /openai/);
        return true;
      },
    );
  });

  test("unknown model lists that provider's valid models", () => {
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    assert.throws(
      () => resolveProvider("anthropic", "claude-opus-9"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        assert.match(err.message, /claude-opus-9/);
        assert.match(err.message, /claude-sonnet-5-5/);
        assert.match(err.message, /claude-haiku-5-5/);
        return true;
      },
    );
  });

  test("a model from the wrong provider is rejected, not silently accepted", () => {
    process.env["OPENAI_API_KEY"] = "test-key";
    assert.throws(
      () => resolveProvider("openai", "claude-sonnet-5-5"),
      ProviderResolutionError,
    );
  });

  test("an unknown model is rejected before the API key is checked", () => {
    assert.throws(
      () => resolveProvider("anthropic", "claude-opus-9"),
      /Unknown model/,
    );
  });
});

describe("every keyed provider", () => {
  for (const [id, envVar, label] of KEYED_PROVIDERS) {
    test(`${id} resolves once ${envVar} is set`, () => {
      process.env[envVar] = "test-key";
      const spec = resolveProvider(id);
      assert.equal(spec.id, id);
      assert.ok(spec.model, `${id} built no model`);
      assert.ok(spec.contextWindow > 0, `${id} window`);
      assert.ok(isPricingKnown(spec.pricing), `${id} default model price`);
    });

    test(`${id} without ${envVar} fails by naming the variable`, () => {
      assert.throws(
        () => resolveProvider(id),
        (err: unknown) => {
          assert.ok(err instanceof ProviderResolutionError);
          assert.match(err.message, new RegExp(envVar));
          assert.ok(
            err.message.includes(label),
            `${id} error should name "${label}", got: ${err.message}`,
          );
          return true;
        },
      );
    });

    test(`${id} treats a whitespace-only ${envVar} as missing`, () => {
      process.env[envVar] = "   ";
      assert.throws(() => resolveProvider(id), new RegExp(envVar));
    });
  }
});

describe("the new hosted catalogues", () => {
  test("google carries the Gemini 4 line and defaults to neon", () => {
    const google = listProviders().find((p) => p.id === "google");
    assert.ok(google);
    assert.deepEqual(
      google.models.map((m) => m.id),
      [
        "gemini-4-carbon",
        "gemini-4-neon",
        "gemini-4-hydrogen",
        "gemini-3.5-flash-lite",
      ],
    );
    assert.equal(google.defaultModelId, "gemini-4-neon");
    process.env["GOOGLE_GENERATIVE_AI_API_KEY"] = "test-key";
    const spec = resolveProvider("google", "gemini-4-carbon");
    assert.deepEqual(spec.pricing, { inputPerMTok: 4.0, outputPerMTok: 20.0 });
  });

  test("groq carries its priced models only", () => {
    const groq = listProviders().find((p) => p.id === "groq");
    assert.ok(groq);
    assert.deepEqual(
      groq.models.map((m) => m.id),
      ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"],
    );
    process.env["GROQ_API_KEY"] = "test-key";
    const spec = resolveProvider("groq", "qwen/qwen3.8-27b");
    assert.equal(spec.contextWindow, 131_072);
    assert.deepEqual(spec.pricing, { inputPerMTok: 0.8, outputPerMTok: 4.0 });
  });

  test("groq omits the Llama models rather than invent a price for them", () => {
    // Groq publishes "Contact Sales" instead of a per-token rate for its
    // Llama tier. Listing them would mean fabricating the cost line, so the
    // catalogue leaves them out and the error says the id is unknown.
    process.env["GROQ_API_KEY"] = "test-key";
    assert.throws(
      () => resolveProvider("groq", "llama-3.3-70b-versatile"),
      ProviderResolutionError,
    );
  });

  test("deepseek defaults to flash and prices the peak tier", () => {
    process.env["DEEPSEEK_API_KEY"] = "test-key";
    const spec = resolveProvider("deepseek");
    assert.equal(spec.modelId, "deepseek-flash");
    assert.deepEqual(spec.pricing, { inputPerMTok: 0.3, outputPerMTok: 1.2 });
    assert.equal(
      resolveProvider("deepseek", "deepseek-v4-pro").pricing.inputPerMTok,
      1.32,
    );
  });

  test("xai defaults to grok-4.7 and carries the 1M-window grok-4.3", () => {
    process.env["XAI_API_KEY"] = "test-key";
    const spec = resolveProvider("xai");
    assert.equal(spec.modelId, "grok-4.7");
    assert.equal(spec.contextWindow, 500_000);
    assert.equal(resolveProvider("xai", "grok-4.3").contextWindow, 1_000_000);
  });

  test("each new provider rejects a model belonging to another", () => {
    for (const [id, envVar] of KEYED_PROVIDERS) {
      if (id === "openrouter") continue; // pass-through; covered separately.
      process.env[envVar] = "test-key";
      assert.throws(
        () => resolveProvider(id, "no-such-model-anywhere"),
        /Unknown model/,
        `${id} accepted a bogus id`,
      );
    }
  });

  test("the unknown-provider error names every provider", () => {
    assert.throws(
      () => resolveProvider("bedrock"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        for (const provider of listProviders()) {
          assert.match(err.message, new RegExp(provider.id));
        }
        return true;
      },
    );
  });
});

describe("openrouter pass-through", () => {
  test("a curated id resolves with its published price", () => {
    process.env["OPENROUTER_API_KEY"] = "test-key";
    const spec = resolveProvider("openrouter");
    assert.equal(spec.modelId, "anthropic/claude-sonnet-5.5");
    assert.equal(spec.contextWindow, 1_000_000);
    assert.deepEqual(spec.pricing, { inputPerMTok: 2.0, outputPerMTok: 10.0 });
    assert.ok(isPricingKnown(spec.pricing));
  });

  test("an id nobody listed is accepted, not rejected", () => {
    process.env["OPENROUTER_API_KEY"] = "test-key";
    // Not in the curated catalogue, and deliberately not a model anyone has
    // heard of: the point is that the router's catalogue, not this file,
    // decides what exists.
    const spec = resolveProvider("openrouter", "some-lab/some-model-9000");
    assert.equal(spec.id, "openrouter");
    assert.equal(spec.modelId, "some-lab/some-model-9000");
    assert.ok(spec.model);
  });

  test("a pass-through model reports its price as unknown, not as zero", () => {
    process.env["OPENROUTER_API_KEY"] = "test-key";
    const spec = resolveProvider("openrouter", "meta-llama/llama-3.3-70b-instruct");
    assert.equal(isPricingKnown(spec.pricing), false);
    assert.ok(Number.isNaN(spec.pricing.inputPerMTok));
    assert.ok(Number.isNaN(spec.pricing.outputPerMTok));
    // The distinction that matters: zero would read as "this run was free".
    assert.notDeepEqual(spec.pricing, { inputPerMTok: 0, outputPerMTok: 0 });
  });

  test("an unknown price propagates as NaN rather than a plausible figure", () => {
    const cost = costOf(UNKNOWN_PRICING, 1_000_000, 1_000_000);
    assert.ok(Number.isNaN(cost), "unknown pricing must not produce a number");
    assert.equal(cost.toFixed(4), "NaN");
    // A known price must still be a real number, or the sentinel is useless.
    assert.equal(costOf({ inputPerMTok: 2, outputPerMTok: 10 }, 1e6, 1e6), 12);
  });

  test("a pass-through id uses the assumed window, overridable by env", () => {
    process.env["OPENROUTER_API_KEY"] = "test-key";
    assert.equal(
      resolveProvider("openrouter", "some-lab/some-model-9000").contextWindow,
      OPENROUTER_DEFAULT_CONTEXT_WINDOW,
    );
    process.env[OPENROUTER_CONTEXT_WINDOW_ENV_VAR] = "262144";
    assert.equal(openrouterPassThroughContextWindow(), 262_144);
    assert.equal(
      resolveProvider("openrouter", "some-lab/some-model-9000").contextWindow,
      262_144,
    );
    // Nonsense falls back rather than poisoning the compaction threshold.
    for (const bad of ["0", "-5", "lots", "1.5", "   "]) {
      process.env[OPENROUTER_CONTEXT_WINDOW_ENV_VAR] = bad;
      assert.equal(
        openrouterPassThroughContextWindow(),
        OPENROUTER_DEFAULT_CONTEXT_WINDOW,
        `"${bad}" should not be accepted as a window`,
      );
    }
  });

  test("a vendorless id is still a typo, and says so usefully", () => {
    process.env["OPENROUTER_API_KEY"] = "test-key";
    assert.throws(
      () => resolveProvider("openrouter", "gpt-4o"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        assert.match(err.message, /gpt-4o/);
        assert.match(err.message, /vendor\/model/);
        return true;
      },
    );
  });

  test("the pass-through applies to openrouter alone", () => {
    for (const provider of listProviders()) {
      const expected = provider.id === "openrouter";
      assert.equal(
        provider.passThroughModel !== undefined,
        expected,
        `${provider.id} pass-through`,
      );
    }
  });

  test("fixed-catalogue providers reject a namespaced id outright", () => {
    // The same string shape the router accepts must NOT slip past a provider
    // whose catalogue is complete.
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["OPENAI_API_KEY"] = "test-key";
    assert.throws(
      () => resolveProvider("anthropic", "anthropic/claude-sonnet-5.5"),
      /Unknown model/,
    );
    assert.throws(() => resolveProvider("openai", "openai/gpt-6.2-sol"), /Unknown model/);
    assert.throws(() => resolveProvider("ollama", "some-lab/some-model"), /Unknown model/);
  });

  test("an unknown model is still rejected before the key is checked", () => {
    // No OPENROUTER_API_KEY in the environment here.
    assert.throws(() => resolveProvider("openrouter", "gpt-4o"), /Unknown model/);
  });
});

describe("ollama (local, keyless)", () => {
  test("resolves with no credentials in the environment at all", () => {
    // beforeEach has already deleted every key this suite touches.
    const spec = resolveProvider("ollama");
    assert.equal(spec.id, "ollama");
    assert.ok(spec.model);
  });

  test("defaults to qwen2.5-coder:7b", () => {
    const spec = resolveProvider("ollama");
    assert.equal(spec.modelId, "qwen2.5-coder:7b");
    assert.equal(spec.contextWindow, 32_768);
  });

  test("is free, so the cost line reads $0.0000", () => {
    const spec = resolveProvider("ollama");
    assert.deepEqual(spec.pricing, { inputPerMTok: 0, outputPerMTok: 0 });
  });

  test("declares no api key env var", () => {
    const ollama = listProviders().find((p) => p.id === "ollama");
    assert.ok(ollama);
    assert.equal(ollama.apiKeyEnvVar, null);
    assert.deepEqual(
      ollama.models.map((m) => m.id),
      ["qwen2.5-coder:7b", "llama3.1:8b", "qwen2.5-coder:14b"],
    );
  });

  test("carries llama3.1:8b and qwen2.5-coder:14b", () => {
    assert.equal(resolveProvider("ollama", "llama3.1:8b").contextWindow, 131_072);
    assert.equal(
      resolveProvider("ollama", "qwen2.5-coder:14b").contextWindow,
      32_768,
    );
  });

  test("an unknown ollama model is rejected and lists the valid ones", () => {
    assert.throws(
      () => resolveProvider("ollama", "mistral:7b"),
      (err: unknown) => {
        assert.ok(err instanceof ProviderResolutionError);
        assert.match(err.message, /mistral:7b/);
        assert.match(err.message, /qwen2\.5-coder:7b/);
        assert.match(err.message, /llama3\.1:8b/);
        return true;
      },
    );
  });

  test("resolves via env vars like any other provider", () => {
    process.env[PROVIDER_ENV_VAR] = "ollama";
    process.env[MODEL_ENV_VAR] = "llama3.1:8b";
    const spec = resolveProvider();
    assert.equal(spec.id, "ollama");
    assert.equal(spec.modelId, "llama3.1:8b");
  });

  test("base url defaults to localhost:11434/v1 and is overridable", () => {
    assert.equal(ollamaBaseUrl(), OLLAMA_DEFAULT_BASE_URL);
    assert.equal(OLLAMA_DEFAULT_BASE_URL, "http://localhost:11434/v1");
    process.env[OLLAMA_BASE_URL_ENV_VAR] = "http://10.0.0.2:11434/v1";
    assert.equal(ollamaBaseUrl(), "http://10.0.0.2:11434/v1");
    process.env[OLLAMA_BASE_URL_ENV_VAR] = "   ";
    assert.equal(ollamaBaseUrl(), OLLAMA_DEFAULT_BASE_URL);
  });

  test("an unreachable server is explained, not dumped as a socket error", () => {
    const message = ollamaUnreachableMessage(
      "qwen2.5-coder:7b",
      OLLAMA_DEFAULT_BASE_URL,
    );
    assert.match(message, /ollama serve/);
    assert.match(message, /ollama pull qwen2\.5-coder:7b/);
    assert.match(message, /localhost:11434/);
    assert.doesNotMatch(message, /ECONNREFUSED/);
  });
});
