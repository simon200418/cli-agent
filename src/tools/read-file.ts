import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { AgentTool, ToolContext, ToolResult } from "../types.js";

/** Largest file read in full, in bytes, when no line range is given. */
const MAX_FULL_READ_BYTES = 256 * 1024;
/** Bytes inspected when deciding whether a file is binary. */
const SNIFF_BYTES = 8000;

type Resolved = { ok: true; abs: string } | { ok: false; message: string };

/**
 * Resolve `candidate` against the sandbox root and refuse anything that
 * escapes it, including via `..` segments, absolute paths and symlinks.
 */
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
  // Symlinks can point outside even when the lexical path looks fine.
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
    // Path does not exist yet; the lexical check above is the guarantee.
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

const parameters = z.object({
  path: z
    .string()
    .describe("File to read, relative to the working directory (absolute paths inside it also work)."),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("1-based line number to start at. Use with `limit` to page through a large file."),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("How many lines to return from `offset`. Defaults to the rest of the file."),
});

export type ReadFileInput = z.infer<typeof parameters>;

export const readFileTool: AgentTool<ReadFileInput> = {
  name: "read_file",
  description: [
    "Read a UTF-8 text file from the working directory and return its contents with 1-based line numbers prefixed as `NNN\\t`.",
    "",
    "Use this before editing any file: edit_file needs the exact current text, and line numbers here match the numbers other tools report.",
    "",
    "Pass `offset` and `limit` to read a window of a large file; without them the whole file is returned, but files over 256 KB are refused so you must page through them.",
    "Binary files are refused. Reading outside the working directory is refused.",
    "The line-number prefix is display only: never copy it into edit_file arguments.",
  ].join("\n"),
  parameters,
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    try {
      const resolved = await resolveInCwd(ctx.cwd, input.path);
      if (!resolved.ok) return { ok: false, output: resolved.message };

      let stat;
      try {
        stat = await fs.stat(resolved.abs);
      } catch {
        return { ok: false, output: `no such file: ${input.path}` };
      }
      if (stat.isDirectory()) {
        return { ok: false, output: `${input.path} is a directory; use list_dir instead` };
      }

      const ranged = input.offset !== undefined || input.limit !== undefined;
      if (!ranged && stat.size > MAX_FULL_READ_BYTES) {
        return {
          ok: false,
          output:
            `${input.path} is ${stat.size} bytes, over the ${MAX_FULL_READ_BYTES} byte limit for a full read. ` +
            "Re-run with `offset` and `limit` to read a line range, or use grep to find what you need.",
        };
      }

      const buf = await fs.readFile(resolved.abs);
      if (looksBinary(buf)) {
        return { ok: false, output: `${input.path} looks like a binary file; refusing to read it as text` };
      }

      const text = buf.toString("utf8");
      if (text.length === 0) {
        return { ok: true, output: `(${input.path} is empty)`, display: `read ${input.path} (empty)` };
      }

      const lines = text.split("\n");
      // A trailing newline yields a final empty element that is not a line.
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

      const start = (input.offset ?? 1) - 1;
      if (start >= lines.length) {
        return {
          ok: false,
          output: `offset ${input.offset} is past the end of ${input.path} (${lines.length} lines)`,
        };
      }
      const end = input.limit === undefined ? lines.length : Math.min(lines.length, start + input.limit);

      const out: string[] = [];
      for (let i = start; i < end; i++) {
        out.push(`${String(i + 1).padStart(5, " ")}\t${lines[i] ?? ""}`);
      }
      let body = out.join("\n");
      if (end < lines.length || start > 0) {
        body += `\n\n(showing lines ${start + 1}-${end} of ${lines.length})`;
      }
      return {
        ok: true,
        output: body,
        display: `read ${input.path} (lines ${start + 1}-${end} of ${lines.length})`,
      };
    } catch (err) {
      return { ok: false, output: `read_file failed: ${(err as Error).message}` };
    }
  },
};
