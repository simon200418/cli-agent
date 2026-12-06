import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { AgentTool, ToolContext, ToolResult } from "../types.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** Output above this is clipped to a head and a tail with a note between. */
const MAX_OUTPUT_CHARS = 30_000;
const HEAD_CHARS = 20_000;
const TAIL_CHARS = 8_000;

type Resolved = { ok: true; abs: string } | { ok: false; message: string };

async function resolveInCwd(cwd: string, candidate: string): Promise<Resolved> {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return { ok: false, message: "path must be a non-empty string" };
  }
  const root = path.resolve(cwd);
  const abs = path.resolve(root, candidate);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    return {
      ok: false,
      message: `refused: ${candidate} resolves to ${abs}, outside the working directory ${root}`,
    };
  }
  try {
    const real = await fs.realpath(abs);
    const realRoot = await fs.realpath(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      return {
        ok: false,
        message: `refused: ${candidate} is a link to ${real}, outside the working directory ${realRoot}`,
      };
    }
  } catch {
    return { ok: false, message: `no such directory: ${candidate}` };
  }
  return { ok: true, abs };
}

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const head = text.slice(0, HEAD_CHARS);
  const tail = text.slice(text.length - TAIL_CHARS);
  const elided = text.length - HEAD_CHARS - TAIL_CHARS;
  return `${head}\n\n... [${elided} characters elided] ...\n\n${tail}`;
}

interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
}

function run(command: string, cwd: string, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    // The command is a shell line the user approved at the confirm prompt;
    // running it through a shell is the contract of this tool, not an oversight.
    const child = spawn(command, {
      shell: true,
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let buffered = "";
    let timedOut = false;
    let settled = false;

    const collect = (chunk: Buffer): void => {
      buffered += chunk.toString("utf8");
      // Keep memory bounded on a runaway process while preserving a tail.
      if (buffered.length > MAX_OUTPUT_CHARS * 4) {
        buffered = buffered.slice(0, HEAD_CHARS) + buffered.slice(buffered.length - MAX_OUTPUT_CHARS * 2);
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (r: Omit<RunResult, "output" | "timedOut">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, output: buffered, timedOut });
    };

    child.on("error", (err) => finish({ code: null, signal: null, spawnError: err.message }));
    child.on("close", (code, signal) => finish({ code, signal, spawnError: null }));
  });
}

const parameters = z.object({
  command: z.string().min(1).describe("Shell command line to run, e.g. `npm test` or `git status --short`."),
  cwd: z
    .string()
    .optional()
    .describe("Directory to run in, relative to the working directory. Defaults to the working directory."),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Kill the command after this many milliseconds. Default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}.`),
});

export type BashInput = z.infer<typeof parameters>;

export const bashTool: AgentTool<BashInput> = {
  name: "bash",
  description: [
    "Run a shell command in the working directory and return its combined stdout and stderr plus the exit code.",
    "",
    "Use it for builds, tests, linters, git, and package managers: anything the other tools do not cover. Prefer read_file, list_dir and grep for reading, searching and listing, because their output is structured for you.",
    "",
    "The command runs through a shell, so pipes, redirection and `&&` work. It does NOT keep state between calls: `cd` does not carry over, so pass `cwd` or chain with `&&`.",
    "There is no stdin, so never run an interactive command; use non-interactive flags such as `--yes` or `--no-pager`.",
    `Commands are killed after timeout_ms (default ${DEFAULT_TIMEOUT_MS / 1000}s). Very long output is clipped to a head and a tail with the elision noted.`,
    "A non-zero exit code comes back as a failure with the output, so you can read the error and retry.",
    "This tool asks the user for confirmation and returns a failure if they decline.",
  ].join("\n"),
  parameters,
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    try {
      let runDir = path.resolve(ctx.cwd);
      if (input.cwd !== undefined && input.cwd !== "") {
        const resolved = await resolveInCwd(ctx.cwd, input.cwd);
        if (!resolved.ok) return { ok: false, output: resolved.message };
        let stat;
        try {
          stat = await fs.stat(resolved.abs);
        } catch {
          return { ok: false, output: `no such directory: ${input.cwd}` };
        }
        if (!stat.isDirectory()) return { ok: false, output: `${input.cwd} is not a directory` };
        runDir = resolved.abs;
      }

      const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
      const where = runDir === path.resolve(ctx.cwd) ? "" : ` (in ${input.cwd})`;
      const approved = await ctx.confirm(`Run: ${input.command}${where}`);
      if (!approved) {
        return { ok: false, output: `user declined running: ${input.command}` };
      }

      ctx.log(`$ ${input.command}`);
      const result = await run(input.command, runDir, timeoutMs);

      if (result.spawnError !== null) {
        return { ok: false, output: `failed to start command: ${result.spawnError}` };
      }

      const body = clip(result.output).trimEnd();
      const shown = body === "" ? "(no output)" : body;

      if (result.timedOut) {
        return {
          ok: false,
          output: `Command timed out after ${timeoutMs}ms and was killed.\n\n${shown}`,
          display: `timed out: ${input.command}`,
        };
      }
      if (result.code === 0) {
        return { ok: true, output: shown, display: `exit 0: ${input.command}` };
      }
      const how =
        result.code === null ? `killed by signal ${result.signal ?? "unknown"}` : `exited with code ${result.code}`;
      return {
        ok: false,
        output: `Command ${how}.\n\n${shown}`,
        display: `${how}: ${input.command}`,
      };
    } catch (err) {
      return { ok: false, output: `bash failed: ${(err as Error).message}` };
    }
  },
};
