/**
 * Where sessions live on disk.
 *
 * Layout, under the storage root (default `~/.cli-agent/sessions/`):
 *
 *   <id>.jsonl       append-only durable history (one tagged record per line)
 *   <id>.meta.json   sidecar with SessionMeta, rewritten atomically
 *
 * The root is a parameter rather than a constant so tests can point at a
 * temp directory instead of the real home directory.
 */

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Production storage root. */
export function defaultRoot(): string {
  return join(homedir(), ".cli-agent", "sessions");
}

/** Falls back to the production root when no override is given. */
export function resolveRoot(root?: string): string {
  return root ?? defaultRoot();
}

/** Append-only JSONL log for one session. */
export function logPath(root: string, id: string): string {
  return join(root, `${id}.jsonl`);
}

/** Sidecar metadata for one session. */
export function metaPath(root: string, id: string): string {
  return join(root, `${id}.meta.json`);
}

/** Temp file used to make a metadata write atomic (write + rename). */
export function metaTempPath(root: string, id: string): string {
  return join(root, `.${id}.meta.json.tmp`);
}

/** Create the storage root if it does not exist yet. Idempotent. */
export async function ensureRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
}

/** A session id is derived from a log file name. */
export function idFromLogFile(file: string): string | null {
  if (!file.endsWith(".jsonl")) return null;
  const id = file.slice(0, -".jsonl".length);
  return id.length > 0 ? id : null;
}
