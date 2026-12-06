/**
 * Session persistence: append-only JSONL under `~/.cli-agent/sessions/`.
 *
 * The rest of the agent only needs `createSessionIndex()`; everything else is
 * exported for tests and for tooling that wants to audit a session log.
 */

export {
  defaultRoot,
  ensureRoot,
  idFromLogFile,
  logPath,
  metaPath,
  metaTempPath,
  resolveRoot,
} from "./paths.js";

export {
  FileSessionStore,
  TITLE_MAX,
  compactionPlaceholder,
  deriveMeta,
  makeTitle,
} from "./store.js";
export type { FileSessionStoreOptions } from "./store.js";

export { createSessionIndex } from "./index-store.js";
export type { SessionIndexOptions } from "./index-store.js";
