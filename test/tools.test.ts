import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, ToolContext, ToolResult } from "../src/types.js";
import {
  buildTools,
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  grepTool,
  bashTool,
} from "../src/tools/index.js";

let root = "";
let confirmAnswer = true;
let confirmSummaries: string[] = [];
let logs: string[] = [];

function ctx(): ToolContext {
  return {
    cwd: root,
    async confirm(summary: string): Promise<boolean> {
      confirmSummaries.push(summary);
      return confirmAnswer;
    },
    log(message: string): void {
      logs.push(message);
    },
  };
}

/** Call a tool without fighting the generic parameter in tests. */
function call<T>(tool: AgentTool<T>, input: unknown): Promise<ToolResult> {
  return tool.execute(input as T, ctx());
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cli-agent-tools-"));
  root = await fs.realpath(root);
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  confirmAnswer = true;
  confirmSummaries = [];
  logs = [];
  await fs.writeFile(path.join(root, "src", "a.ts"), "const alpha = 1;\nconst beta = 2;\nexport { alpha, beta };\n");
  await fs.writeFile(path.join(root, "src", "dup.ts"), "needle\nneedle\n");
  await fs.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "const alpha = 'noise';\n");
  await fs.writeFile(path.join(root, "dist", "bundle.js"), "const alpha = 'built';\n");
});

describe("buildTools", () => {
  test("exposes all six tools with unique names and descriptions", () => {
    const tools = buildTools();
    const names = tools.map((t) => t.name);
    assert.deepEqual(
      [...names].sort(),
      ["bash", "edit_file", "grep", "list_dir", "read_file", "write_file"],
    );
    assert.equal(new Set(names).size, names.length);
    for (const tool of tools) {
      assert.ok(tool.description.length > 80, `${tool.name} needs a real description`);
      assert.ok(tool.parameters !== undefined);
    }
  });
});

describe("path traversal guard", () => {
  const escapes = ["../outside.txt", "src/../../outside.txt", "/etc/passwd"];

  test("read_file refuses paths outside cwd", async () => {
    for (const p of escapes) {
      const res = await call(readFileTool, { path: p });
      assert.equal(res.ok, false, p);
      assert.match(res.output, /refused|no such file/);
    }
  });

  test("write_file refuses to escape and never asks for confirmation", async () => {
    const res = await call(writeFileTool, { path: "../escaped.txt", content: "x" });
    assert.equal(res.ok, false);
    assert.match(res.output, /refused/);
    assert.deepEqual(confirmSummaries, []);
    await assert.rejects(fs.stat(path.join(path.dirname(root), "escaped.txt")));
  });

  test("list_dir, grep and bash refuse to escape", async () => {
    assert.equal((await call(listDirTool, { path: ".." })).ok, false);
    assert.equal((await call(grepTool, { pattern: "x", path: "../" })).ok, false);
    assert.equal((await call(bashTool, { command: "echo hi", cwd: "../" })).ok, false);
  });

  test("a symlink pointing outside cwd is refused", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cli-agent-outside-"));
    try {
      await fs.writeFile(path.join(outside, "secret.txt"), "top secret\n");
      await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
      const res = await call(readFileTool, { path: "link.txt" });
      assert.equal(res.ok, false);
      assert.match(res.output, /refused/);
    } finally {
      await fs.rm(path.join(root, "link.txt"), { force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe("read_file", () => {
  test("returns numbered lines", async () => {
    const res = await call(readFileTool, { path: "src/a.ts" });
    assert.equal(res.ok, true);
    assert.match(res.output, /1\tconst alpha = 1;/);
    assert.match(res.output, /3\texport \{ alpha, beta \};/);
  });

  test("honours offset and limit", async () => {
    const res = await call(readFileTool, { path: "src/a.ts", offset: 2, limit: 1 });
    assert.equal(res.ok, true);
    assert.match(res.output, /2\tconst beta = 2;/);
    assert.doesNotMatch(res.output, /const alpha/);
    assert.match(res.output, /showing lines 2-2 of 3/);
  });

  test("fails on a missing file, a directory and an out-of-range offset", async () => {
    assert.equal((await call(readFileTool, { path: "src/nope.ts" })).ok, false);
    assert.equal((await call(readFileTool, { path: "src" })).ok, false);
    const past = await call(readFileTool, { path: "src/a.ts", offset: 99 });
    assert.equal(past.ok, false);
    assert.match(past.output, /past the end/);
  });

  test("refuses binary files", async () => {
    await fs.writeFile(path.join(root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    const res = await call(readFileTool, { path: "bin.dat" });
    assert.equal(res.ok, false);
    assert.match(res.output, /binary/);
  });

  test("refuses an oversized file unless a range is given", async () => {
    const big = path.join(root, "big.txt");
    await fs.writeFile(big, "x".repeat(300 * 1024) + "\n");
    const whole = await call(readFileTool, { path: "big.txt" });
    assert.equal(whole.ok, false);
    assert.match(whole.output, /offset/);
    const ranged = await call(readFileTool, { path: "big.txt", offset: 1, limit: 1 });
    assert.equal(ranged.ok, true);
    await fs.rm(big);
  });
});

describe("write_file", () => {
  test("creates nested files after confirmation", async () => {
    const res = await call(writeFileTool, { path: "src/deep/new.ts", content: "export const x = 1;\n" });
    assert.equal(res.ok, true);
    assert.equal(confirmSummaries.length, 1);
    assert.match(confirmSummaries[0] ?? "", /Create src\/deep\/new\.ts/);
    assert.equal(await fs.readFile(path.join(root, "src/deep/new.ts"), "utf8"), "export const x = 1;\n");
  });

  test("declining leaves the file untouched", async () => {
    confirmAnswer = false;
    const res = await call(writeFileTool, { path: "src/a.ts", content: "WIPED" });
    assert.equal(res.ok, false);
    assert.match(res.output, /declined/);
    assert.match(await fs.readFile(path.join(root, "src/a.ts"), "utf8"), /const alpha = 1;/);
  });

  test("refuses to overwrite a directory", async () => {
    const res = await call(writeFileTool, { path: "src", content: "x" });
    assert.equal(res.ok, false);
  });
});

describe("edit_file", () => {
  test("replaces a unique string after confirmation", async () => {
    const res = await call(editFileTool, {
      path: "src/a.ts",
      old_string: "const beta = 2;",
      new_string: "const beta = 42;",
    });
    assert.equal(res.ok, true);
    assert.equal(confirmSummaries.length, 1);
    assert.match(await fs.readFile(path.join(root, "src/a.ts"), "utf8"), /const beta = 42;/);
  });

  test("fails when old_string is absent, and says so", async () => {
    const res = await call(editFileTool, { path: "src/a.ts", old_string: "const gamma = 3;", new_string: "x" });
    assert.equal(res.ok, false);
    assert.match(res.output, /NOT FOUND/);
    assert.deepEqual(confirmSummaries, []);
  });

  test("fails when old_string occurs more than once, and reports the count", async () => {
    const res = await call(editFileTool, { path: "src/dup.ts", old_string: "needle", new_string: "x" });
    assert.equal(res.ok, false);
    assert.match(res.output, /occurs 2 times/);
    assert.equal(await fs.readFile(path.join(root, "src/dup.ts"), "utf8"), "needle\nneedle\n");
  });

  test("declining leaves the file untouched", async () => {
    confirmAnswer = false;
    const res = await call(editFileTool, {
      path: "src/a.ts",
      old_string: "const alpha = 1;",
      new_string: "const alpha = 9;",
    });
    assert.equal(res.ok, false);
    assert.match(await fs.readFile(path.join(root, "src/a.ts"), "utf8"), /const alpha = 1;/);
  });

  test("fails on a missing file", async () => {
    const res = await call(editFileTool, { path: "src/nope.ts", old_string: "a", new_string: "b" });
    assert.equal(res.ok, false);
    assert.match(res.output, /no such file/);
  });
});

describe("list_dir", () => {
  test("lists the root and marks noise directories as skipped", async () => {
    const res = await call(listDirTool, {});
    assert.equal(res.ok, true);
    assert.match(res.output, /src\//);
    assert.match(res.output, /node_modules\/\s+\(skipped\)/);
    assert.doesNotMatch(res.output, /pkg/);
  });

  test("descends with depth", async () => {
    const res = await call(listDirTool, { path: "src", depth: 2 });
    assert.equal(res.ok, true);
    assert.match(res.output, /a\.ts/);
  });

  test("fails on a file and on a missing directory", async () => {
    assert.equal((await call(listDirTool, { path: "src/a.ts" })).ok, false);
    assert.equal((await call(listDirTool, { path: "nope" })).ok, false);
  });
});

describe("grep", () => {
  test("finds matches and skips node_modules and dist", async () => {
    const res = await call(grepTool, { pattern: "alpha" });
    assert.equal(res.ok, true);
    assert.match(res.output, /src\/a\.ts:1:/);
    assert.doesNotMatch(res.output, /node_modules/);
    assert.doesNotMatch(res.output, /dist/);
  });

  test("filters by include glob and reports no matches as a success", async () => {
    const none = await call(grepTool, { pattern: "alpha", include: "*.md" });
    assert.equal(none.ok, true);
    assert.match(none.output, /No matches/);
  });

  test("is case-insensitive by default and exact when asked", async () => {
    assert.match((await call(grepTool, { pattern: "ALPHA" })).output, /src\/a\.ts/);
    assert.match(
      (await call(grepTool, { pattern: "ALPHA", case_sensitive: true })).output,
      /No matches/,
    );
  });

  test("caps results and says it truncated", async () => {
    const many = path.join(root, "many.txt");
    await fs.writeFile(many, Array.from({ length: 50 }, () => "hit").join("\n"));
    const res = await call(grepTool, { pattern: "hit", max_results: 5 });
    assert.equal(res.ok, true);
    assert.match(res.output, /TRUNCATED/);
    assert.equal(res.output.split("\n").filter((l) => l.includes("many.txt")).length, 5);
    await fs.rm(many);
  });

  test("rejects an invalid regular expression without throwing", async () => {
    const res = await call(grepTool, { pattern: "([" });
    assert.equal(res.ok, false);
    assert.match(res.output, /invalid regular expression/);
  });
});

describe("bash", () => {
  test("runs a command and captures stdout and stderr", async () => {
    const res = await call(bashTool, { command: "echo out; echo err 1>&2" });
    assert.equal(res.ok, true);
    assert.match(res.output, /out/);
    assert.match(res.output, /err/);
    assert.equal(confirmSummaries.length, 1);
  });

  test("reports a non-zero exit as a failure with output", async () => {
    const res = await call(bashTool, { command: "echo boom; exit 3" });
    assert.equal(res.ok, false);
    assert.match(res.output, /exited with code 3/);
    assert.match(res.output, /boom/);
  });

  test("declining does not run the command", async () => {
    confirmAnswer = false;
    const marker = path.join(root, "should-not-exist.txt");
    const res = await call(bashTool, { command: `touch ${JSON.stringify(marker)}` });
    assert.equal(res.ok, false);
    assert.match(res.output, /declined/);
    await assert.rejects(fs.stat(marker));
  });

  test("times out and kills the process", async () => {
    const res = await call(bashTool, { command: "sleep 5", timeout_ms: 1000 });
    assert.equal(res.ok, false);
    assert.match(res.output, /timed out after 1000ms/);
  });

  test("truncates very long output with an elision note", async () => {
    const res = await call(bashTool, { command: "node -e \"process.stdout.write('z'.repeat(200000))\"" });
    assert.equal(res.ok, true);
    assert.match(res.output, /characters elided/);
    assert.ok(res.output.length < 60_000, `output was ${res.output.length} chars`);
  });

  test("runs in the working directory by default", async () => {
    const res = await call(bashTool, { command: "pwd" });
    assert.equal(res.ok, true);
    assert.equal(res.output.trim(), root);
  });
});
