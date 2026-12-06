import type { AgentTool } from "../types.js";
import { readFileTool } from "./read-file.js";
import { writeFileTool } from "./write-file.js";
import { editFileTool } from "./edit-file.js";
import { listDirTool } from "./list-dir.js";
import { grepTool } from "./grep.js";
import { bashTool } from "./bash.js";

export { readFileTool } from "./read-file.js";
export { writeFileTool } from "./write-file.js";
export { editFileTool } from "./edit-file.js";
export { listDirTool } from "./list-dir.js";
export { grepTool } from "./grep.js";
export { bashTool } from "./bash.js";

export type { ReadFileInput } from "./read-file.js";
export type { WriteFileInput } from "./write-file.js";
export type { EditFileInput } from "./edit-file.js";
export type { ListDirInput } from "./list-dir.js";
export type { GrepInput } from "./grep.js";
export type { BashInput } from "./bash.js";

/**
 * Every tool the agent can call, in the order the model should see them:
 * read-only tools first, side-effecting ones last.
 *
 * The loop stores tools as `AgentTool<never>` so a heterogeneous list has a
 * single type; each tool keeps its own precise input type internally and the
 * loop validates arguments against `parameters` before calling `execute`.
 */
export function buildTools(): AgentTool<never>[] {
  const tools: AgentTool<unknown>[] = [
    readFileTool as AgentTool<unknown>,
    listDirTool as AgentTool<unknown>,
    grepTool as AgentTool<unknown>,
    editFileTool as AgentTool<unknown>,
    writeFileTool as AgentTool<unknown>,
    bashTool as AgentTool<unknown>,
  ];
  return tools as unknown as AgentTool<never>[];
}
