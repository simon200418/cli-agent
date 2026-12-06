#!/usr/bin/env node
/**
 * Command-line entry point.
 *
 * Parses flags, builds the five collaborators the loop needs, runs the REPL,
 * and prints the cost summary on the way out. Everything here is wiring; no
 * agent behaviour lives in this file.
 */

import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

import { loadEnv } from "./env.js";
import { buildTools } from "./tools/index.js";
import { createContextManager } from "./context/index.js";
import { resolveProvider, listProviders } from "./providers/index.js";
import { createRenderer } from "./ui/index.js";
import { createSessionIndex } from "./session/index.js";
import { buildSystemPrompt } from "./prompt.js";
import { runSession } from "./loop.js";
import type { AgentConfig, SessionStore } from "./types.js";
import type { ModelMessage } from "ai";

const DEFAULT_MAX_STEPS = 50;

export const USAGE = `cli-agent - a terminal coding agent

Usage:
  cli-agent [options]

Options:
  --provider <id>    Model provider (default: anthropic, or AGENT_PROVIDER)
  --model <id>       Model id for that provider (or AGENT_MODEL)
  --list-models      Print every provider and model, then exit
  --resume [id]      Resume a session; with no id, the most recent one
  --yes, -y          Auto-approve side-effecting tools (no confirmations)
  --cwd <path>       Working directory for the agent (default: current)
  --max-steps <n>    Max model/tool rounds in one turn (default: ${DEFAULT_MAX_STEPS})
  --help, -h         Show this message

Keys are read from the environment: ANTHROPIC_API_KEY, OPENAI_API_KEY.
Ctrl-C cancels the current turn and ends the session; Ctrl-D exits.`;

export interface CliOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly listModels: boolean;
  readonly help: boolean;
  readonly resume: boolean;
  readonly resumeId?: string;
  readonly autoApprove: boolean;
  readonly cwd?: string;
  readonly maxSteps: number;
}

export class CliError extends Error {}

/**
 * `--resume` takes an optional value, which parseArgs cannot express. A bare
 * `--resume` not followed by a value is rewritten to `--resume=` before
 * parsing, and an empty string then means "the latest session".
 */
export function normalizeResume(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg !== "--resume") {
      out.push(arg);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) out.push("--resume=");
    else out.push(arg);
  }
  return out;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeResume(argv),
      options: {
        provider: { type: "string" },
        model: { type: "string" },
        "list-models": { type: "boolean", default: false },
        resume: { type: "string" },
        yes: { type: "boolean", short: "y", default: false },
        cwd: { type: "string" },
        "max-steps": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    throw new CliError(
      `${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`,
    );
  }

  const v = parsed.values;
  const maxSteps = parseMaxSteps(v["max-steps"]);
  const resumeValue = v.resume;

  return {
    ...(v.provider === undefined ? {} : { provider: v.provider }),
    ...(v.model === undefined ? {} : { model: v.model }),
    listModels: v["list-models"] === true,
    help: v.help === true,
    resume: resumeValue !== undefined,
    ...(resumeValue === undefined || resumeValue === ""
      ? {}
      : { resumeId: resumeValue }),
    autoApprove: v.yes === true,
    ...(v.cwd === undefined ? {} : { cwd: v.cwd }),
    maxSteps,
  };
}

function parseMaxSteps(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_STEPS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new CliError(`--max-steps must be a positive integer, got "${raw}".`);
  }
  return n;
}

export function formatModelList(): string {
  const lines: string[] = [];
  for (const provider of listProviders()) {
    // apiKeyEnvVar is null for local providers such as Ollama, which need no
    // credential. Printing "key: null" there would read as a bug.
    const key = provider.apiKeyEnvVar ?? "none needed";
    lines.push(`${provider.id}  (${provider.label}, key: ${key})`);
    for (const model of provider.models) {
      const mark = model.id === provider.defaultModelId ? "*" : " ";
      const window = `${Math.round(model.contextWindow / 1000)}k ctx`;
      const price = `$${model.pricing.inputPerMTok}/$${model.pricing.outputPerMTok} per Mtok`;
      lines.push(`  ${mark} ${model.id}`);
      lines.push(`      ${model.description}`);
      lines.push(`      ${window}, ${price}`);
    }
    lines.push("");
  }
  lines.push("* default model for that provider");
  return lines.join("\n");
}

async function openSession(
  options: CliOptions,
  cwd: string,
): Promise<{ store: SessionStore; resumed: boolean }> {
  const index = createSessionIndex();
  if (!options.resume) return { store: await index.create(cwd), resumed: false };

  if (options.resumeId !== undefined) {
    return { store: await index.open(options.resumeId), resumed: true };
  }
  const latest = await index.latest();
  if (latest !== null) return { store: latest, resumed: true };
  return { store: await index.create(cwd), resumed: false };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const options = parseCliArgs(argv);

  // The target directory has to be resolved first, because the project .env
  // belongs to the repo the agent will work in, not to wherever the user
  // happened to launch from.
  const cwd = resolve(options.cwd ?? process.cwd());

  // Still before anything reads an API key. Precedence is process.env first,
  // then <cwd>/.env, then ~/.cli-agent/.env; an already-set variable is never
  // overwritten, so an explicit export in the shell always wins.
  loadEnv({ cwd });

  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.listModels) {
    process.stdout.write(`${formatModelList()}\n`);
    return 0;
  }

  // Resolved before anything is created, so a bad flag or missing key fails
  // before a session file exists on disk.
  const provider = resolveProvider(options.provider, options.model);
  const tools = buildTools();
  const context = createContextManager({ provider });
  const renderer = createRenderer({});
  const { store: session, resumed } = await openSession(options, cwd);

  const config: AgentConfig = {
    provider,
    tools,
    context,
    renderer,
    session,
    cwd,
    autoApprove: options.autoApprove,
    maxStepsPerTurn: options.maxSteps,
  };

  const system: ModelMessage = {
    role: "system",
    content: buildSystemPrompt({
      cwd,
      tools,
      provider,
      autoApprove: options.autoApprove,
    }),
  };

  // The system prompt is rebuilt each run rather than replayed, so resuming
  // picks up prompt changes and a new working directory.
  const prior = resumed ? (await session.load()).filter((m) => m.role !== "system") : [];
  const messages: ModelMessage[] = [system, ...prior];

  try {
    await runSession(config, { messages });
  } finally {
    renderer.sessionSummary(context.totals(), context.compactionCount());
    renderer.close();
    await session.close();
  }
  return 0;
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function run(): Promise<void> {
  try {
    process.exitCode = await main();
  } catch (error) {
    // Plain message, never a stack: a missing API key is a user error, not a
    // crash report.
    process.stderr.write(`cli-agent: ${describe(error)}\n`);
    process.exitCode = 1;
  }
}

/** True when this file is the program, not an import (npm bin is a symlink). */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isEntrypoint()) void run();
