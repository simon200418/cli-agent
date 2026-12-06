/**
 * SessionIndex: list / create / open / latest over the storage root.
 *
 * There is no database. The directory listing *is* the index, and the
 * `<id>.meta.json` sidecars are a cache over it, so a hand-copied session
 * directory works and a lost sidecar costs nothing but a rescan.
 */

import { readFile, readdir, writeFile, rename, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import type { SessionIndex, SessionMeta, SessionStore } from "../types.js";
import {
  ensureRoot,
  idFromLogFile,
  logPath,
  metaPath,
  metaTempPath,
  resolveRoot,
} from "./paths.js";
import { FileSessionStore, deriveMeta } from "./store.js";

export interface SessionIndexOptions {
  /** Storage root; defaults to `~/.cli-agent/sessions`. Injectable for tests. */
  readonly root?: string;
  readonly warn?: (message: string) => void;
}

/**
 * Sortable, collision-resistant id: a UTC timestamp so ids sort the way
 * sessions were created, plus a short random suffix.
 */
function newSessionId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.]/g, "");
  return `${stamp}-${randomUUID().slice(0, 8)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseMeta(raw: string, id: string): SessionMeta | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const createdAt = value["createdAt"];
  const updatedAt = value["updatedAt"];
  if (typeof createdAt !== "string" || typeof updatedAt !== "string") return null;
  return {
    id,
    createdAt,
    updatedAt,
    cwd: typeof value["cwd"] === "string" ? value["cwd"] : "",
    messageCount: typeof value["messageCount"] === "number" ? value["messageCount"] : 0,
    title: typeof value["title"] === "string" ? value["title"] : "",
  };
}

class FileSessionIndex implements SessionIndex {
  private readonly root: string;
  private readonly warn: (message: string) => void;

  constructor(options: SessionIndexOptions) {
    this.root = resolveRoot(options.root);
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  async list(): Promise<SessionMeta[]> {
    await ensureRoot(this.root);
    const entries = await readdir(this.root);
    const metas: SessionMeta[] = [];
    for (const entry of entries) {
      const id = idFromLogFile(entry);
      if (id === null) continue;
      metas.push(await this.readMeta(id));
    }
    // Most-recent-first; ISO-8601 strings compare lexicographically, and ids
    // carry a creation timestamp so they break ties in the same direction.
    metas.sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
    return metas;
  }

  async create(cwd: string): Promise<SessionStore> {
    await ensureRoot(this.root);
    const id = newSessionId();
    const now = new Date().toISOString();
    const meta: SessionMeta = {
      id,
      createdAt: now,
      updatedAt: now,
      cwd,
      messageCount: 0,
      // Filled in by the first user message.
      title: "",
    };
    // Touch the log so the session is listable before its first append.
    await (await open(logPath(this.root, id), "a")).close();
    await this.persistMeta(meta);
    return new FileSessionStore({ root: this.root, id, meta, warn: this.warn });
  }

  async open(id: string): Promise<SessionStore> {
    await ensureRoot(this.root);
    const meta = await this.readMeta(id, { require: true });
    return new FileSessionStore({ root: this.root, id, meta, warn: this.warn });
  }

  async latest(): Promise<SessionStore | null> {
    const [newest] = await this.list();
    if (newest === undefined) return null;
    return this.open(newest.id);
  }

  // -- internals ----------------------------------------------------------

  /** Sidecar first; fall back to rescanning the log when it is absent or torn. */
  private async readMeta(id: string, options?: { require?: boolean }): Promise<SessionMeta> {
    try {
      const raw = await readFile(metaPath(this.root, id), "utf8");
      const meta = parseMeta(raw, id);
      if (meta !== null) return meta;
      this.warn(`session ${id} has an unreadable metadata sidecar; rebuilding it from the log`);
    } catch (error) {
      if (!isRecord(error) || error["code"] !== "ENOENT") throw error;
      if (options?.require === true) {
        // No sidecar at all: only acceptable when the log itself exists.
        try {
          await readFile(logPath(this.root, id), "utf8");
        } catch {
          throw new Error(`no such session: ${id}`);
        }
      }
    }
    const rebuilt = await deriveMeta(this.root, id, "", this.warn);
    await this.persistMeta(rebuilt);
    return rebuilt;
  }

  private async persistMeta(meta: SessionMeta): Promise<void> {
    const temp = metaTempPath(this.root, meta.id);
    await writeFile(temp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await rename(temp, metaPath(this.root, meta.id));
  }
}

export function createSessionIndex(options: SessionIndexOptions = {}): SessionIndex {
  return new FileSessionIndex(options);
}
