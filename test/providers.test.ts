import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  listProviders,
  resolveProvider,
  ProviderResolutionError,
  MODEL_ENV_VAR,
  PROVIDER_ENV_VAR,
  OLLAMA_BASE_URL_ENV_VAR,
  OLLAMA_DEFAULT_BASE_URL,
  ollamaBaseUrl,
  ollamaUnreachableMessage,
} from "../src/providers/index.js";

const TOUCHED = [
  PROVIDER_ENV_VAR,
  MODEL_ENV_VAR,
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  OLLAMA_BASE_URL_ENV_VAR,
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
  test("exposes anthropic, ollama and openai", () => {
    const ids = listProviders().map((p) => p.id);
    assert.deepEqual([...ids].sort(), ["anthropic", "ollama", "openai"]);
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
