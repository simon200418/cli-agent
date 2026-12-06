import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { AgentTool, ToolContext, ToolResult } from "../types.js";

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
    // Handled by the stat below.
  }
  return { ok: true, abs };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
}

/** 1-based line number of a character offset. */
function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

const parameters = z.object({
  path: z.string().describe("File to edit, relative to the working directory."),
  old_string: z
    .string()
    .min(1)
    .describe(
      "Exact text to replace, copied verbatim from read_file output WITHOUT the line-number prefix. Must appear exactly once in the file: include surrounding lines to make it unique.",
    ),
  new_string: z
    .string()
    .describe("Text that replaces `old_string`. Pass an empty string to delete the matched text."),
});

export type EditFileInput = z.infer<typeof parameters>;

export const editFileTool: AgentTool<EditFileInput> = {
  name: "edit_file",
  description: [
    "Replace one exact, unique block of text in an existing file. This is the preferred way to change code.",
    "",
    "The match is literal, not a regex or a fuzzy match: whitespace, indentation and newlines must match the file byte for byte. Read the file first and copy the text out of it, dropping the `NNN\\t` line-number prefix that read_file adds.",
    "",
    "The edit fails and changes nothing when `old_string` is absent (your copy is stale or mis-indented) or appears more than once (add surrounding lines until it is unique). The error says which case it was.",
    "This tool asks the user for confirmation and returns a failure if they decline.",
    "Editing outside the working directory is refused.",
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
        return { ok: false, output: `${input.path} is a directory, not a file` };
      }

      if (input.old_string === input.new_string) {
        return { ok: false, output: "old_string and new_string are identical; nothing to do" };
      }

      const before = await fs.readFile(resolved.abs, "utf8");
      const hits = countOccurrences(before, input.old_string);
      if (hits === 0) {
        return {
          ok: false,
          output:
            `old_string was NOT FOUND in ${input.path}. Nothing was changed. ` +
            "Re-read the file and copy the text exactly, including indentation, and without the line-number prefix.",
        };
      }
      if (hits > 1) {
        return {
          ok: false,
          output:
            `old_string occurs ${hits} times in ${input.path}, so the edit is ambiguous. Nothing was changed. ` +
            "Add more surrounding lines to old_string until it matches exactly one place.",
        };
      }

      const at = before.indexOf(input.old_string);
      const line = lineOf(before, at);
      const approved = await ctx.confirm(
        `Edit ${input.path} at line ${line}: replace ${input.old_string.split("\n").length} line(s) with ${
          input.new_string === "" ? 0 : input.new_string.split("\n").length
        } line(s)`,
      );
      if (!approved) {
        return { ok: false, output: `user declined editing ${input.path}; the file was not changed` };
      }

      const after = before.slice(0, at) + input.new_string + before.slice(at + input.old_string.length);
      await fs.writeFile(resolved.abs, after, "utf8");
      ctx.log(`edited ${input.path} at line ${line}`);
      return { ok: true, output: `Edited ${input.path}: replaced 1 occurrence starting at line ${line}.` };
    } catch (err) {
      return { ok: false, output: `edit_file failed: ${(err as Error).message}` };
    }
  },
};
