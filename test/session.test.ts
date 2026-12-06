import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, appendFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { ModelMessage } from "ai";

import { createSessionIndex, logPath, metaPath } from "../src/session/index.js";
import type { SessionIndex } from "../src/types.js";

let root = "";
const warnings: string[] = [];
let index: SessionIndex;

const user = (text: string): ModelMessage => ({ role: "user", content: text });
const assistant = (text: string): ModelMessage => ({ role: "assistant", content: text });

before(async () => {
  // Never the real ~/.cli-agent.
  root = await mkdtemp(join(tmpdir(), "cli-agent-session-"));
  index = createSessionIndex({ root, warn: (m) => warnings.push(m) });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("append + load round trip", () => {
  it("replays every message in order", async () => {
    const store = await index.create("/work/repo");
    await store.append(user("first instruction"));
    await store.append(assistant("on it"));
    await store.append(user("second instruction"));
    await store.close();

    const reopened = await index.open(store.id);
    const live = await reopened.load();
    await reopened.close();

    assert.deepEqual(
      live.map((m) => m.content),
      ["first instruction", "on it", "second instruction"],
    );
  });

  it("writes one JSONL line per append and a meta sidecar", async () => {
    const store = await index.create("/work/repo");
    await store.append(user("hello"));
    await store.append(assistant("hi"));
    await store.close();

    const raw = await readFile(logPath(root, store.id), "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(JSON.parse(line).t, "message");
    }

    const meta = JSON.parse(await readFile(metaPath(root, store.id), "utf8"));
    assert.equal(meta.messageCount, 2);
    assert.equal(meta.cwd, "/work/repo");
    assert.equal(meta.title, "hello");
  });

  it("titles a session with the first user instruction, truncated to ~60 chars", async () => {
    const long = "x".repeat(200);
    const store = await index.create("/work/repo");
    await store.append(user(long));
    await store.append(user("a later instruction that must not win"));
    await store.close();

    const [meta] = (await index.list()).filter((m) => m.id === store.id);
    assert.ok(meta);
    assert.ok(meta.title.length <= 60, `title was ${meta.title.length} chars`);
    assert.ok(meta.title.startsWith("xxxx"));
  });
});

describe("compaction semantics", () => {
  it("keeps full history in the log but rebuilds the compacted live view", async () => {
    const store = await index.create("/work/repo");
    await store.append(user("m0"));
    await store.append(assistant("m1"));
    await store.append(user("m2"));
    await store.appendCompaction({ droppedMessages: 2, tokensBefore: 900, tokensAfter: 120 });
    // Compaction does not stop the log: later messages are appended as usual.
    await store.append(assistant("m3"));
    await store.close();

    // History: every original message is still on disk, plus the marker.
    const raw = await readFile(logPath(root, store.id), "utf8");
    const records = raw
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l));
    assert.equal(records.length, 5);
    assert.deepEqual(
      records.map((r: { t: string }) => r.t),
      ["message", "message", "message", "compaction", "message"],
    );
    assert.ok(raw.includes("m0"), "the compacted-away message is still in the log");

    // Live view: the two oldest messages are replaced by one marker.
    const live = await (await index.open(store.id)).load();
    assert.equal(live.length, 3);
    assert.equal(live[0]?.role, "system");
    assert.match(String(live[0]?.content), /compacted/);
    assert.equal(live[1]?.content, "m2");
    assert.equal(live[2]?.content, "m3");
  });

  it("applies successive compactions cycle by cycle", async () => {
    const store = await index.create("/work/repo");
    for (const n of [0, 1, 2]) await store.append(user(`a${n}`));
    await store.appendCompaction({ droppedMessages: 2, tokensBefore: 800, tokensAfter: 100 });
    for (const n of [3, 4]) await store.append(user(`a${n}`));
    // Second cycle drops the first marker plus a2.
    await store.appendCompaction({ droppedMessages: 2, tokensBefore: 700, tokensAfter: 90 });
    await store.append(user("a5"));
    await store.close();

    const live = await (await index.open(store.id)).load();
    assert.deepEqual(
      live.slice(1).map((m) => m.content),
      ["a3", "a4", "a5"],
    );
    assert.equal(live[0]?.role, "system");
  });

  it("clamps a drop count larger than the live conversation", async () => {
    const store = await index.create("/work/repo");
    await store.append(user("only"));
    await store.appendCompaction({ droppedMessages: 99, tokensBefore: 10, tokensAfter: 1 });
    await store.close();

    const live = await (await index.open(store.id)).load();
    assert.equal(live.length, 1);
    assert.equal(live[0]?.role, "system");
  });
});

describe("recovery from a truncated final line", () => {
  it("tolerates a half-written last line, warns, and stays appendable", async () => {
    const store = await index.create("/work/repo");
    await store.append(user("good one"));
    await store.append(assistant("good two"));
    await store.close();

    // Simulate a process killed mid-append.
    await appendFile(logPath(root, store.id), '{"t":"message","at":"2024-01', "utf8");

    warnings.length = 0;
    const reopened = await index.open(store.id);
    const live = await reopened.load();

    assert.deepEqual(
      live.map((m) => m.content),
      ["good one", "good two"],
    );
    assert.ok(
      warnings.some((w) => w.includes("unreadable line")),
      `expected a warning, got ${JSON.stringify(warnings)}`,
    );

    // The file was healed: the partial bytes are gone.
    const raw = await readFile(logPath(root, store.id), "utf8");
    assert.ok(!raw.includes("2024-01"));
    assert.ok(raw.endsWith("\n"));

    // And the session keeps working.
    await reopened.append(user("good three"));
    await reopened.close();
    const live2 = await (await index.open(store.id)).load();
    assert.deepEqual(
      live2.map((m) => m.content),
      ["good one", "good two", "good three"],
    );
  });

  it("rebuilds a session whose meta sidecar was lost", async () => {
    const store = await index.create("/work/repo");
    await store.append(user("orphaned session"));
    await store.close();
    await rm(metaPath(root, store.id));

    const meta = (await index.list()).find((m) => m.id === store.id);
    assert.ok(meta);
    assert.equal(meta.messageCount, 1);
    assert.equal(meta.title, "orphaned session");
    assert.ok((await stat(metaPath(root, store.id))).isFile());
  });
});

describe("index", () => {
  it("lists most-recent-first and returns the newest from latest()", async () => {
    const fresh = createSessionIndex({ root: await mkdtemp(join(tmpdir(), "cli-agent-idx-")) });
    assert.equal(await fresh.latest(), null);
    assert.deepEqual(await fresh.list(), []);

    const a = await fresh.create("/a");
    await a.append(user("older"));
    await a.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const b = await fresh.create("/b");
    await b.append(user("newer"));
    await b.close();

    const listed = await fresh.list();
    assert.deepEqual(
      listed.map((m) => m.id),
      [b.id, a.id],
    );

    const newest = await fresh.latest();
    assert.ok(newest);
    assert.equal(newest.id, b.id);
    await newest.close();
  });

  it("throws on an unknown session id", async () => {
    await assert.rejects(() => index.open("does-not-exist"), /no such session/);
  });
});
