/**
 * Minimal .env loading, no dependency.
 *
 * Precedence, highest first:
 *   1. the real process environment  (an exported var always wins)
 *   2. <cwd>/.env                    (project-local overrides)
 *   3. ~/.cli-agent/.env             (machine-wide defaults)
 *
 * A variable is only ever filled in, never overwritten. Reading the project
 * file before the home file means the first writer wins, which produces the
 * ordering above without any extra bookkeeping.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LoadEnvOptions {
  /** Project root to look for `.env` in. Defaults to process.cwd(). */
  readonly cwd?: string;
  /** Home directory holding `.cli-agent/.env`. Defaults to os.homedir(). */
  readonly home?: string;
  /** Target to populate. Defaults to process.env. */
  readonly env?: Record<string, string | undefined>;
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse KEY=VALUE text. Unparseable lines are skipped, not thrown on. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!KEY.test(key)) continue;
    out[key] = unquote(body.slice(eq + 1).trim());
  }
  return out;
}

/** Strip surrounding quotes, or an unquoted trailing ` # comment`. */
function unquote(value: string): string {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.length > 1) {
    const end = value.lastIndexOf(quote);
    if (end > 0) {
      const inner = value.slice(1, end);
      // Only double quotes carry escapes, matching POSIX shell behaviour.
      return quote === '"'
        ? inner.replace(/\\([nrt"\\])/g, (_, c: string) =>
            c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c,
          )
        : inner;
    }
  }
  return value.replace(/\s+#.*$/, "").trim();
}

/**
 * Fill missing variables from the .env files described above.
 * Returns the files that were actually read, in the order applied.
 */
export function loadEnv(options: LoadEnvOptions = {}): string[] {
  const env = options.env ?? process.env;
  const files = [
    join(options.cwd ?? process.cwd(), ".env"),
    join(options.home ?? homedir(), ".cli-agent", ".env"),
  ];
  const applied: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue; // Missing or unreadable file is the normal case.
    }
    applied.push(file);
    for (const [key, value] of Object.entries(parseEnv(text))) {
      if (env[key] === undefined) env[key] = value;
    }
  }
  return applied;
}
