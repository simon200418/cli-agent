import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { AgentTool, ToolContext, ToolResult } from "../types.js";

/** Directories never worth walking into for an agent reading a repo. */
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next", "build", "coverage", ".cache"]);
const MAX_ENTRIES = 400;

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

const parameters = z.object({
  path: z
    .string()
    .optional()
    .describe("Directory to list, relative to the working directory. Defaults to the working directory itself."),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe("How many directory levels to descend. 1 (the default) lists only the given directory."),
});

export type ListDirInput = z.infer<typeof parameters>;

export const listDirTool: AgentTool<ListDirInput> = {
  name: "list_dir",
  description: [
    "List the files and directories under a path in the working directory, to learn how a project is laid out.",
    "",
    "Directories are marked with a trailing `/`; files show their size in bytes. `depth` (1-5, default 1) descends into subdirectories.",
    "node_modules, .git, dist, build, coverage, .next and .cache are skipped: use read_file or grep if you really need something inside them.",
    "The listing is capped at 400 entries and says so when it was truncated; narrow `path` or lower `depth` to see the rest.",
    "Listing outside the working directory is refused.",
  ].join("\n"),
  parameters,
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    try {
      const rel = input.path ?? ".";
      const resolved = await resolveInCwd(ctx.cwd, rel);
      if (!resolved.ok) return { ok: false, output: resolved.message };

      let stat;
      try {
        stat = await fs.stat(resolved.abs);
      } catch {
        return { ok: false, output: `no such directory: ${rel}` };
      }
      if (!stat.isDirectory()) {
        return { ok: false, output: `${rel} is a file, not a directory; use read_file` };
      }

      const maxDepth = input.depth ?? 1;
      const lines: string[] = [];
      let truncated = false;

      const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
        if (truncated || depth > maxDepth) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
        });
        for (const entry of entries) {
          if (lines.length >= MAX_ENTRIES) {
            truncated = true;
            return;
          }
          const shown = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) {
              lines.push(`${shown}/  (skipped)`);
              continue;
            }
            lines.push(`${shown}/`);
            await walk(path.join(dir, entry.name), shown, depth + 1);
          } else if (entry.isFile()) {
            let size = 0;
            try {
              size = (await fs.stat(path.join(dir, entry.name))).size;
            } catch {
              // Vanished between readdir and stat; report it without a size.
            }
            lines.push(`${shown}  ${size}`);
          } else {
            lines.push(`${shown}  (other)`);
          }
        }
      };

      await walk(resolved.abs, "", 1);

      if (lines.length === 0) return { ok: true, output: `${rel} is empty`, display: `${rel}: empty` };
      let body = `${rel}:\n${lines.join("\n")}`;
      if (truncated) body += `\n\n(truncated at ${MAX_ENTRIES} entries)`;
      return { ok: true, output: body, display: `listed ${rel} (${lines.length} entries)` };
    } catch (err) {
      return { ok: false, output: `list_dir failed: ${(err as Error).message}` };
    }
  },
};
