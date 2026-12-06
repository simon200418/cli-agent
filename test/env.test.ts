import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { loadEnv, parseEnv } from "../src/env.js";
import { main } from "../src/cli.js";

let dir = "";

/** A sandbox holding both a project root and a fake home directory. */
const project = () => join(dir, "project");
const home = () => join(dir, "home");

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "cli-agent-env-"));
  await mkdir(project(), { recursive: true });
  await mkdir(join(home(), ".cli-agent"), { recursive: true });
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("parseEnv", () => {
  it("reads plain pairs and ignores comments and blank lines", () => {
    const parsed = parseEnv(
      ["# a comment", "", "FOO=bar", "  ", "BAZ=qux # trailing"].join("\n"),
    );
    assert.deepEqual(parsed, { FOO: "bar", BAZ: "qux" });
  });

  it("strips an `export ` prefix", () => {
    assert.deepEqual(parseEnv("export ANTHROPIC_API_KEY=sk-ant-1"), {
      ANTHROPIC_API_KEY: "sk-ant-1",
    });
  });

  it("keeps quoted values intact, including a # and spaces", () => {
    const parsed = parseEnv(['A="a # b"', "B='c # d'"].join("\n"));
    assert.deepEqual(parsed, { A: "a # b", B: "c # d" });
  });

  it("expands escapes in double quotes but not single quotes", () => {
    const parsed = parseEnv(['A="one\\ntwo"', "B='one\\ntwo'"].join("\n"));
    assert.equal(parsed["A"], "one\ntwo");
    assert.equal(parsed["B"], "one\\ntwo");
  });

  it("skips malformed lines instead of throwing", () => {
    const parsed = parseEnv(["NOEQUALS", "=novalue", "9BAD=x", "OK=1"].join("\n"));
    assert.deepEqual(parsed, { OK: "1" });
  });

  it("handles CRLF line endings and a leading BOM", () => {
    assert.deepEqual(parseEnv("﻿A=1\r\nB=2\r\n"), { A: "1", B: "2" });
  });
});

describe("loadEnv precedence", () => {
  it("never overwrites a variable already in the environment", async () => {
    await writeFile(join(project(), ".env"), "KEEP=from-file\n");
    const env: Record<string, string | undefined> = { KEEP: "from-process" };
    loadEnv({ cwd: project(), home: home(), env });
    assert.equal(env["KEEP"], "from-process");
  });

  it("prefers the project .env over ~/.cli-agent/.env", async () => {
    await writeFile(join(project(), ".env"), "SHARED=project\nONLY_P=p\n");
    await writeFile(
      join(home(), ".cli-agent", ".env"),
      "SHARED=home\nONLY_H=h\n",
    );
    const env: Record<string, string | undefined> = {};
    const applied = loadEnv({ cwd: project(), home: home(), env });

    assert.equal(env["SHARED"], "project");
    assert.equal(env["ONLY_P"], "p");
    assert.equal(env["ONLY_H"], "h", "home file still fills what project omits");
    assert.equal(applied.length, 2);
    assert.ok(applied[0]?.startsWith(project()));
  });

  it("is a no-op when neither file exists", () => {
    const env: Record<string, string | undefined> = {};
    const applied = loadEnv({ cwd: join(dir, "nope"), home: join(dir, "nope"), env });
    assert.deepEqual(applied, []);
    assert.deepEqual(env, {});
  });
});

describe("--cwd decides which project .env is read", () => {
  const KEY = "CLI_AGENT_CWD_PROBE";

  /** Run main() with stdout muted; --list-models exits after loadEnv(). */
  async function runMain(args: string[]): Promise<void> {
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await main(args);
    } finally {
      process.stdout.write = write;
    }
  }

  it("loads the target project's .env, not the launch directory's", async () => {
    const target = join(dir, "target");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, ".env"), `${KEY}=from-target\n`);
    delete process.env[KEY];

    await runMain(["--cwd", target, "--list-models"]);
    assert.equal(process.env[KEY], "from-target");
    delete process.env[KEY];
  });

  it("still lets the real environment win over that file", async () => {
    const target = join(dir, "target2");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, ".env"), `${KEY}=from-file\n`);
    process.env[KEY] = "from-process";

    await runMain(["--cwd", target, "--list-models"]);
    assert.equal(process.env[KEY], "from-process");
    delete process.env[KEY];
  });
});
