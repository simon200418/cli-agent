/**
 * Token counting.
 *
 * The agent never sees the provider's real tokenizer, so this is a stable
 * approximation: a BPE encoder over the text we would actually send, plus a
 * fixed per-message and per-tool-call overhead for the role framing every
 * provider adds. Stability matters more than exactness — the number drives
 * the compaction threshold, so it must be monotonic in message size and must
 * never throw on a shape we did not anticipate.
 */

import type { ModelMessage } from "ai";
import { getEncoding } from "js-tiktoken";

/** Tokens charged per message for role framing / delimiters. */
export const MESSAGE_OVERHEAD_TOKENS = 4;

/** Extra tokens charged per tool call or tool result for its envelope. */
export const TOOL_PART_OVERHEAD_TOKENS = 8;

/** Characters per token when falling back to estimation. */
const CHARS_PER_TOKEN = 4;

/**
 * A run of one repeated character longer than this is collapsed before the
 * BPE sees it. js-tiktoken's merge loop is quadratic within a single
 * whitespace/word piece, so a 48KB line of `-` or padding spaces — ordinary
 * in tool output — takes seconds to encode. Collapsing the run and pricing
 * the remainder arithmetically is both fast and close: real tokenizers pack
 * repeated characters at roughly RUN_CHARS_PER_TOKEN each.
 */
const RUN_LIMIT = 16;
const RUN_CHARS_PER_TOKEN = 8;
const RUN_PATTERN = /(.)\1{15,}/gs;

/** Hard ceiling on BPE work for one string; the tail is estimated. */
const MAX_ENCODE_CHARS = 200_000;

export interface TokenCounter {
  /** Tokens in a bare string. */
  text(value: string): number;
  /** Tokens in one message, including its framing overhead. */
  message(message: ModelMessage): number;
  /** Tokens in a whole conversation. */
  messages(messages: readonly ModelMessage[]): number;
}

type Encoder = (value: string) => number;

let cachedEncoder: Encoder | undefined;

function estimate(value: string): number {
  return Math.ceil(value.length / CHARS_PER_TOKEN);
}

/**
 * Load the BPE encoder once. If js-tiktoken cannot load its ranks for any
 * reason we degrade to character estimation rather than taking the process
 * down: a slightly wrong budget is recoverable, a crash mid-session is not.
 */
function encoder(): Encoder {
  if (cachedEncoder) return cachedEncoder;
  try {
    const enc = getEncoding("o200k_base");
    cachedEncoder = (value: string) => {
      try {
        return enc.encode(value, "all").length;
      } catch {
        return estimate(value);
      }
    };
  } catch {
    cachedEncoder = estimate;
  }
  return cachedEncoder;
}

/** Best-effort stringify for shapes we do not recognise. */
function stringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    // Cycles, BigInt, exotic getters.
    return String(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Flatten one content part to the text that would reach the model.
 *
 * Returns the text plus any overhead the part type carries. Binary parts
 * (image/file) are not decoded: we charge a flat estimate instead, because
 * running a BPE over a base64 blob is both slow and meaningless.
 */
function partToText(part: unknown): { text: string; overhead: number } {
  if (typeof part === "string") return { text: part, overhead: 0 };
  if (!isRecord(part)) return { text: stringify(part), overhead: 0 };

  const type = typeof part["type"] === "string" ? part["type"] : undefined;

  switch (type) {
    case "text":
    case "reasoning":
      return { text: stringify(part["text"]), overhead: 0 };

    case "tool-call":
      return {
        text: `${stringify(part["toolName"])} ${stringify(part["toolCallId"])} ${stringify(part["input"])}`,
        overhead: TOOL_PART_OVERHEAD_TOKENS,
      };

    case "tool-result":
      return {
        text: `${stringify(part["toolName"])} ${stringify(part["toolCallId"])} ${stringify(part["output"])}`,
        overhead: TOOL_PART_OVERHEAD_TOKENS,
      };

    case "image":
    case "file":
      // Charge a flat rate; the payload is opaque bytes or a URL.
      return { text: stringify(part["mediaType"] ?? ""), overhead: 256 };

    default:
      // Unknown part shape: estimate from its JSON size.
      return { text: stringify(part), overhead: 0 };
  }
}

export function createTokenCounter(): TokenCounter {
  const encode = encoder();

  const text = (value: string): number => {
    if (value === "") return 0;

    let extra = 0;
    let body = value;

    if (body.length > RUN_LIMIT) {
      RUN_PATTERN.lastIndex = 0;
      body = body.replace(RUN_PATTERN, (match, char: string) => {
        extra += Math.ceil((match.length - RUN_LIMIT) / RUN_CHARS_PER_TOKEN);
        return char.repeat(RUN_LIMIT);
      });
    }

    if (body.length > MAX_ENCODE_CHARS) {
      extra += Math.ceil((body.length - MAX_ENCODE_CHARS) / CHARS_PER_TOKEN);
      body = body.slice(0, MAX_ENCODE_CHARS);
    }

    return encode(body) + extra;
  };

  const message = (msg: ModelMessage): number => {
    if (!isRecord(msg)) return MESSAGE_OVERHEAD_TOKENS + text(stringify(msg));

    const content: unknown = msg["content"];
    let total = MESSAGE_OVERHEAD_TOKENS;
    total += text(stringify(msg["role"]));

    if (typeof content === "string") {
      return total + text(content);
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        const flat = partToText(part);
        total += flat.overhead + text(flat.text);
      }
      return total;
    }
    // Neither string nor array: degrade to JSON size.
    return total + text(stringify(content));
  };

  const messages = (list: readonly ModelMessage[]): number => {
    let total = 0;
    for (const msg of list) total += message(msg);
    return total;
  };

  return { text, message, messages };
}

/**
 * Flatten a message to plain text, for the summarisation transcript.
 * Never throws; unknown shapes come back as JSON.
 */
export function messageToText(message: ModelMessage): string {
  if (!isRecord(message)) return stringify(message);
  const content: unknown = message["content"];

  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return stringify(content);

  const chunks: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      chunks.push(part);
      continue;
    }
    if (!isRecord(part)) {
      chunks.push(stringify(part));
      continue;
    }
    const type = part["type"];
    if (type === "text" || type === "reasoning") {
      chunks.push(stringify(part["text"]));
    } else if (type === "tool-call") {
      chunks.push(
        `[tool-call ${stringify(part["toolName"])}] ${stringify(part["input"])}`,
      );
    } else if (type === "tool-result") {
      chunks.push(
        `[tool-result ${stringify(part["toolName"])}] ${stringify(part["output"])}`,
      );
    } else {
      chunks.push(stringify(part));
    }
  }
  return chunks.join("\n");
}
