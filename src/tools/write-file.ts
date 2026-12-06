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
    // New file: the lexical check is the guarantee.
  }
  return { ok: true, abs };
}

const parameters = z.object({
  path: z
    .string()
    .describe("File to write, relative to the working directory. Missing parent directories are created."),
  content: z.string().describe("The complete new contents of the file. This REPLACES the file entirely."),
});

export type WriteFileInput = z.infer<typeof parameters>;

export const writeFileTool: AgentTool<WriteFileInput> = {
  name: "write_file",
  description: [
    "Create a file, or overwrite an existing one with completely new contents. Parent directories are created as needed.",
    "",
    "Use this for new files and for rewrites so large that an edit would be unreadable. To change part of an existing file, use edit_file: it is safer because it fails loudly when the file is not what you expected.",
    "",
    "`content` is the whole file, not a fragment: anything you omit is lost.",
    "This tool asks the user for confirmation and returns a failure if they decline.",
    "Writing outside the working directory is refused.",
  ].join("\n"),
  parameters,
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    try {
      const resolved = await resolveInCwd(ctx.cwd, input.path);
      if (!resolved.ok) return { ok: false, output: resolved.message };

      let exists = false;
      try {
        const stat = await fs.stat(resolved.abs);
        if (stat.isDirectory()) {
          return { ok: false, output: `${input.path} is a directory; refusing to overwrite it` };
        }
        exists = true;
      } catch {
        exists = false;
      }

      const bytes = Buffer.byteLength(input.content, "utf8");
      const lines = input.content === "" ? 0 : input.content.split("\n").length;
      const verb = exists ? "Overwrite" : "Create";
      const approved = await ctx.confirm(`${verb} ${input.path} (${lines} lines, ${bytes} bytes)`);
      if (!approved) {
        return { ok: false, output: `user declined writing ${input.path}; the file was not changed` };
      }

      await fs.mkdir(path.dirname(resolved.abs), { recursive: true });
      await fs.writeFile(resolved.abs, input.content, "utf8");
      ctx.log(`${exists ? "overwrote" : "created"} ${input.path}`);
      return {
        ok: true,
        output: `${exists ? "Overwrote" : "Created"} ${input.path} (${lines} lines, ${bytes} bytes)`,
      };
    } catch (err) {
      return { ok: false, output: `write_file failed: ${(err as Error).message}` };
    }
  },
};
