/**
 * Minimal ANSI styling. No dependency, no global state.
 *
 * Colour is OFF unless the target stream is a TTY, and always OFF when
 * NO_COLOR is set (https://no-color.org). FORCE_COLOR overrides both, which
 * is what CI and test harnesses expect.
 */

/** Anything we can write text to: process.stdout, a Writable, or a test spy. */
export interface OutputLike {
  write(chunk: string): boolean | void;
  readonly isTTY?: boolean | undefined;
}

export interface ColorEnv {
  readonly NO_COLOR?: string | undefined;
  readonly FORCE_COLOR?: string | undefined;
}

/** Decide whether ANSI escapes are safe for this stream. */
export function shouldUseColor(
  stream: OutputLike | undefined,
  env: ColorEnv = process.env,
): boolean {
  const noColor = env.NO_COLOR;
  if (typeof noColor === "string" && noColor !== "") return false;
  const force = env.FORCE_COLOR;
  if (typeof force === "string" && force !== "" && force !== "0") return true;
  return stream?.isTTY === true;
}

export type Style = (text: string) => string;

export interface Colors {
  readonly enabled: boolean;
  readonly reset: Style;
  readonly bold: Style;
  readonly dim: Style;
  readonly red: Style;
  readonly green: Style;
  readonly yellow: Style;
  readonly blue: Style;
  readonly magenta: Style;
  readonly cyan: Style;
  readonly gray: Style;
}

const CODES = {
  reset: ["\u001b[0m", "\u001b[0m"],
  bold: ["\u001b[1m", "\u001b[22m"],
  dim: ["\u001b[2m", "\u001b[22m"],
  red: ["\u001b[31m", "\u001b[39m"],
  green: ["\u001b[32m", "\u001b[39m"],
  yellow: ["\u001b[33m", "\u001b[39m"],
  blue: ["\u001b[34m", "\u001b[39m"],
  magenta: ["\u001b[35m", "\u001b[39m"],
  cyan: ["\u001b[36m", "\u001b[39m"],
  gray: ["\u001b[90m", "\u001b[39m"],
} as const satisfies Record<string, readonly [string, string]>;

type ColorName = keyof typeof CODES;

const IDENTITY: Style = (text) => text;

function styler(name: ColorName, enabled: boolean): Style {
  if (!enabled) return IDENTITY;
  const pair = CODES[name];
  const open = pair[0];
  const close = pair[1];
  return (text) => `${open}${text}${close}`;
}

/** Build a palette. When `enabled` is false every style is the identity. */
export function createColors(enabled: boolean): Colors {
  return {
    enabled,
    reset: styler("reset", enabled),
    bold: styler("bold", enabled),
    dim: styler("dim", enabled),
    red: styler("red", enabled),
    green: styler("green", enabled),
    yellow: styler("yellow", enabled),
    blue: styler("blue", enabled),
    magenta: styler("magenta", enabled),
    cyan: styler("cyan", enabled),
    gray: styler("gray", enabled),
  };
}

/** Strip every ANSI escape sequence. Used by tests and by width maths. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}
