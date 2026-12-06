import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { AgentTool, ToolContext, ToolResult } from "../types.js";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next", "build", "coverage", ".cache"]);
const DEFAULT_MAX_RESULTS = 100;
const HARD_MAX_RESULTS = 500;
/** Files larger than this are assumed generated or binary and skipped. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 300;
const SNIFF_BYTES = 8000;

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
    // Reported by the stat below.
  }
  return { ok: true, abs };
}

function looksBinary(buf: Buffer): boolean {
  const end = Math.min(buf.length, SNIFF_BYTES);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Translate a `*.ts`-style glob into an anchored regex over the file's basename. */
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (const ch of glob) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const parameters = z.object({
  pattern: z
    .string()
    .min(1)
    .describe("JavaScript regular expression matched against each line. Plain substrings work as-is."),
  path: z
    .string()
    .optional()
    .describe("Directory or file to search, relative to the working directory. Defaults to the whole working directory."),
  include: z
    .string()
    .optional()
    .describe('Only search files whose name matches this glob, e.g. "*.ts" or "*.test.*".'),
  case_sensitive: z.boolean().optional().describe("Match case exactly. Defaults to false (case-insensitive)."),
  max_results: z
    .number()
    .int()
    .min(1)
    .max(HARD_MAX_RESULTS)
    .optional()
    .describe(`Maximum matching lines to return. Default ${DEFAULT_MAX_RESULTS}, hard cap ${HARD_MAX_RESULTS}.`),
});

export type GrepInput = z.infer<typeof parameters>;

export const grepTool: AgentTool<GrepInput> = {
  name: "grep",
  description: [
    "Search file contents recursively under the working directory and return matching lines as `path:line: text`.",
    "",
    "This is the fastest way to find where something is defined or used. `pattern` is a JavaScript regular expression, so a plain substring also works; matching is case-insensitive unless `case_sensitive` is true.",
    "",
    "Narrow the search with `path` (a subdirectory or a single file) and `include` (a filename glob such as `*.ts`).",
    "node_modules, .git, dist, build, coverage, .next and .cache are skipped, as are binary files and files over 2 MB. Long lines are clipped.",
    `Results stop at max_results (default ${DEFAULT_MAX_RESULTS}) and the output says when it was truncated: tighten the pattern rather than raising the cap.`,
    "Searching outside the working directory is refused.",
  ].join("\n"),
  parameters,
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    try {
      let re: RegExp;
      try {
        re = new RegExp(input.pattern, input.case_sensitive === true ? "" : "i");
      } catch (err) {
        return { ok: false, output: `invalid regular expression: ${(err as Error).message}` };
      }

      let includeRe: RegExp | null = null;
      if (input.include !== undefined && input.include !== "") {
        try {
          includeRe = globToRegExp(input.include);
        } catch {
          return { ok: false, output: `invalid include glob: ${input.include}` };
        }
      }

      const rel = input.path ?? ".";
      const resolved = await resolveInCwd(ctx.cwd, rel);
      if (!resolved.ok) return { ok: false, output: resolved.message };

      let stat;
      try {
        stat = await fs.stat(resolved.abs);
      } catch {
        return { ok: false, output: `no such file or directory: ${rel}` };
      }

      const limit = input.max_results ?? DEFAULT_MAX_RESULTS;
      const root = path.resolve(ctx.cwd);
      const results: string[] = [];
      let filesSearched = 0;
      let truncated = false;

      const searchFile = async (abs: string): Promise<void> => {
        if (truncated) return;
        const base = path.basename(abs);
        if (includeRe !== null && !includeRe.test(base)) return;
        let fileStat;
        try {
          fileStat = await fs.stat(abs);
        } catch {
          return;
        }
        if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) return;

        let buf: Buffer;
        try {
          buf = await fs.readFile(abs);
        } catch {
          return;
        }
        if (looksBinary(buf)) return;
        filesSearched++;

        const shown = path.relative(root, abs) || base;
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          re.lastIndex = 0;
          if (!re.test(line)) continue;
          const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
          results.push(`${shown}:${i + 1}: ${clipped.trimEnd()}`);
          if (results.length >= limit) {
            truncated = true;
            return;
          }
        }
      };

      const walk = async (dir: string): Promise<void> => {
        if (truncated) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (truncated) return;
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            await walk(abs);
          } else if (entry.isFile()) {
            await searchFile(abs);
          }
        }
      };

      if (stat.isDirectory()) await walk(resolved.abs);
      else await searchFile(resolved.abs);

      if (results.length === 0) {
        return {
          ok: true,
          output: `No matches for /${input.pattern}/ in ${rel} (${filesSearched} files searched).`,
          display: `grep ${input.pattern}: no matches`,
        };
      }
      let body = results.join("\n");
      body += `\n\n${results.length} matching line(s) across ${filesSearched} file(s) searched`;
      if (truncated) body += `; TRUNCATED at the ${limit}-result cap, narrow the pattern or path for the rest`;
      return { ok: true, output: body, display: `grep ${input.pattern}: ${results.length} matches` };
    } catch (err) {
      return { ok: false, output: `grep failed: ${(err as Error).message}` };
    }
  },
};
