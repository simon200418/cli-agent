/**
 * SessionStore: append-only JSONL on disk.
 *
 * The log is the durable record of what actually happened. Every message the
 * agent exchanges is appended once, in order, and nothing in this module ever
 * rewrites or deletes a line that was written successfully.
 *
 * Compaction is recorded, not applied, at write time. See `load()` for why
 * that distinction is the whole point of this file.
 */

import { open, readFile, rename, writeFile, truncate } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { ModelMessage } from "ai";

import type { CompactionEvent, SessionMeta, SessionStore } from "../types.js";
import { logPath, metaPath, metaTempPath } from "./paths.js";

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------

/** One original message, exactly as it was sent or received. */
interface MessageRecord {
  readonly t: "message";
  readonly at: string;
  readonly m: ModelMessage;
}

/**
 * A marker that the live conversation was compacted at this point in the log.
 * It carries no messages: the messages it summarised are already above it.
 */
interface CompactionRecord {
  readonly t: "compaction";
  readonly at: string;
  readonly e: CompactionEvent;
}

type SessionRecord = MessageRecord | CompactionRecord;

/** Max length of SessionMeta.title. */
export const TITLE_MAX = 60;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Structural check; a line that fails this is treated as corrupt. */
function parseRecord(line: string): SessionRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw["t"] === "message") {
    const m = raw["m"];
    if (!isRecord(m) || typeof m["role"] !== "string") return null;
    const at = typeof raw["at"] === "string" ? raw["at"] : new Date(0).toISOString();
    return { t: "message", at, m: m as unknown as ModelMessage };
  }
  if (raw["t"] === "compaction") {
    const e = raw["e"];
    if (!isRecord(e)) return null;
    const at = typeof raw["at"] === "string" ? raw["at"] : new Date(0).toISOString();
    return {
      t: "compaction",
      at,
      e: {
        droppedMessages: Number(e["droppedMessages"]) || 0,
        tokensBefore: Number(e["tokensBefore"]) || 0,
        tokensAfter: Number(e["tokensAfter"]) || 0,
      },
    };
  }
  return null;
}

/** Flatten a message's content to plain text, for the session title. */
function messageText(message: ModelMessage): string {
  const content: unknown = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
    } else if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
      parts.push(part["text"]);
    }
  }
  return parts.join(" ");
}

export function makeTitle(message: ModelMessage): string {
  const text = messageText(message).replace(/\s+/g, " ").trim();
  if (text.length === 0) return "(untitled session)";
  if (text.length <= TITLE_MAX) return text;
  return `${text.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/**
 * The synthetic message `load()` puts in place of a compacted span.
 *
 * CompactionEvent does not carry the summary text the live run produced, so
 * the resumed conversation cannot reproduce it verbatim. It can, and does,
 * reproduce the *shape*: the dropped turns are gone and one marker stands
 * where they were, so the model is not handed context the live run had
 * already discarded.
 */
export function compactionPlaceholder(event: CompactionEvent): ModelMessage {
  return {
    role: "system",
    content:
      `[earlier conversation compacted: ${event.droppedMessages} message(s) summarised, ` +
      `~${event.tokensBefore} tokens reduced to ~${event.tokensAfter}. ` +
      `The full history is preserved in this session's log.]`,
  };
}

/** Roles that may not legally start a conversation span. */
function isOrphanedContinuation(message: ModelMessage | undefined): boolean {
  return message?.role === "tool";
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface ReadResult {
  readonly records: SessionRecord[];
  /** Byte length of the prefix of the file that parsed cleanly. */
  readonly healthyBytes: number;
  /** True when bytes past `healthyBytes` had to be discarded. */
  readonly truncated: boolean;
}

/**
 * Read the log, tolerating damage.
 *
 * A process killed mid-append leaves a partial final line. That must never
 * make the session unopenable, so: every line that parses is kept, the first
 * line that does not parse ends the healthy prefix, and anything after it is
 * dropped. The file is then physically truncated to the healthy prefix so the
 * next append starts on a clean line boundary.
 */
async function readLog(file: string, warn: (message: string) => void): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return { records: [], healthyBytes: 0, truncated: false };
    }
    throw error;
  }

  const records: SessionRecord[] = [];
  let healthyBytes = 0;
  let truncated = false;
  let cursor = 0;

  while (cursor < raw.length) {
    const newline = raw.indexOf("\n", cursor);
    const complete = newline !== -1;
    const line = complete ? raw.slice(cursor, newline) : raw.slice(cursor);
    const consumed = Buffer.byteLength(line, "utf8") + (complete ? 1 : 0);

    if (line.trim().length === 0) {
      // Blank padding is harmless; keep it inside the healthy prefix.
      if (!complete) {
        truncated = true;
        break;
      }
      healthyBytes += consumed;
      cursor = newline + 1;
      continue;
    }

    const record = complete ? parseRecord(line) : null;
    if (record === null) {
      warn(
        `session log ${file} ends with an unreadable line (likely an interrupted write); ` +
          `discarding ${Buffer.byteLength(raw.slice(cursor), "utf8")} trailing byte(s)`,
      );
      truncated = true;
      break;
    }

    records.push(record);
    healthyBytes += consumed;
    cursor = newline + 1;
  }

  return { records, healthyBytes, truncated };
}

/**
 * Rebuild SessionMeta straight from the log.
 *
 * The sidecar is a cache: it can be missing or torn if the process died
 * between the log append and the metadata rename. The log is the truth, so a
 * session is never lost just because its sidecar is.
 */
export async function deriveMeta(
  root: string,
  id: string,
  cwd: string,
  warn: (message: string) => void = () => undefined,
): Promise<SessionMeta> {
  const { records } = await readLog(logPath(root, id), warn);
  let messageCount = 0;
  let title = "";
  for (const record of records) {
    if (record.t !== "message") continue;
    messageCount += 1;
    if (title.length === 0 && record.m.role === "user") title = makeTitle(record.m);
  }
  const first = records[0];
  const last = records[records.length - 1];
  const now = new Date().toISOString();
  return {
    id,
    createdAt: first?.at ?? now,
    updatedAt: last?.at ?? now,
    cwd,
    messageCount,
    title,
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface FileSessionStoreOptions {
  readonly root: string;
  readonly id: string;
  readonly meta: SessionMeta;
  /** Defaults to console.warn; injectable so tests can assert on warnings. */
  readonly warn?: (message: string) => void;
}

export class FileSessionStore implements SessionStore {
  readonly id: string;

  private readonly root: string;
  private readonly warn: (message: string) => void;
  private meta: SessionMeta;
  private handle: FileHandle | null = null;
  /** Serialises appends so concurrent callers cannot interleave half-lines. */
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: FileSessionStoreOptions) {
    this.root = options.root;
    this.id = options.id;
    this.meta = options.meta;
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  /** Current sidecar metadata. */
  snapshot(): SessionMeta {
    return this.meta;
  }

  async append(message: ModelMessage): Promise<void> {
    const record: MessageRecord = { t: "message", at: new Date().toISOString(), m: message };
    await this.write(record);
    const title =
      this.meta.title.length === 0 && message.role === "user"
        ? makeTitle(message)
        : this.meta.title;
    this.meta = {
      ...this.meta,
      updatedAt: record.at,
      messageCount: this.meta.messageCount + 1,
      title,
    };
    await this.writeMeta();
  }

  async appendCompaction(event: CompactionEvent): Promise<void> {
    const record: CompactionRecord = { t: "compaction", at: new Date().toISOString(), e: event };
    await this.write(record);
    this.meta = { ...this.meta, updatedAt: record.at };
    await this.writeMeta();
  }

  /**
   * Rebuild the LIVE conversation for `--resume`.
   *
   * The log holds every original message plus compaction markers. Replaying it
   * naively would hand the resumed agent the *full* history, including turns
   * the live agent had already compacted away: the resumed run would start
   * over budget and would not match the state the agent actually had.
   *
   * So the replay applies each marker as it is met:
   *
   *   1. Walk the records in order, pushing messages onto a live array.
   *   2. On a compaction marker, drop the oldest `droppedMessages` entries of
   *      that array and put one placeholder in their place. That mirrors what
   *      compact() did at run time: oldest turns out, one synthetic message in.
   *   3. Keep going. Later messages land after the placeholder, so a session
   *      with several compaction cycles rebuilds cycle by cycle.
   *
   * Two guards matter:
   *
   *   - The drop count is clamped to the live array, since a marker written
   *     by an older build (or a hand-edited log) must not under- or overflow.
   *   - The boundary is nudged forward past any leading `tool` message, which
   *     would otherwise be orphaned from the assistant tool call it answers
   *     and rejected by the provider.
   *
   * History itself is untouched by all of this. Anything auditing the session
   * reads the records, not this function.
   */
  async load(): Promise<ModelMessage[]> {
    const file = logPath(this.root, this.id);
    const { records, healthyBytes, truncated } = await readLog(file, this.warn);

    if (truncated) {
      // Heal the file so the next append begins on a line boundary.
      await this.closeHandle();
      await truncate(file, healthyBytes);
    }

    const live: ModelMessage[] = [];
    for (const record of records) {
      if (record.t === "message") {
        live.push(record.m);
        continue;
      }
      let drop = Math.max(0, Math.min(record.e.droppedMessages, live.length));
      while (drop < live.length && isOrphanedContinuation(live[drop])) drop += 1;
      live.splice(0, drop, compactionPlaceholder(record.e));
    }
    return live;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail.catch(() => undefined);
    await this.closeHandle();
  }

  // -- internals ----------------------------------------------------------

  private async write(record: SessionRecord): Promise<void> {
    if (this.closed) throw new Error(`session ${this.id} is closed`);
    const line = `${JSON.stringify(record)}\n`;
    const next = this.tail.then(async () => {
      const handle = await this.openHandle();
      await handle.write(line, null, "utf8");
      // Flush so a crash costs at most the line currently in flight.
      await handle.datasync();
    });
    // Keep the chain alive even if this write rejects.
    this.tail = next.catch(() => undefined);
    await next;
  }

  private async openHandle(): Promise<FileHandle> {
    if (this.handle === null) {
      this.handle = await open(logPath(this.root, this.id), "a");
    }
    return this.handle;
  }

  private async closeHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (handle !== null) await handle.close();
  }

  /** Atomic: a torn metadata file would lose the session from the list. */
  private async writeMeta(): Promise<void> {
    const temp = metaTempPath(this.root, this.id);
    await writeFile(temp, `${JSON.stringify(this.meta, null, 2)}\n`, "utf8");
    await rename(temp, metaPath(this.root, this.id));
  }
}
