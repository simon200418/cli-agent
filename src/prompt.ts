/**
 * The system prompt.
 *
 * Kept in its own module because it is a product surface, not plumbing:
 * it is edited far more often than the loop that sends it, and tuning it
 * should never mean touching control flow.
 */

import type { AgentTool, ProviderSpec } from "./types.js";

export interface SystemPromptOptions {
  /** Absolute path the agent is allowed to work in. */
  readonly cwd: string;
  /** Tools the model will be offered this session. */
  readonly tools?: readonly AgentTool<never>[];
  /** Model behind the session; named so the model knows its own limits. */
  readonly provider?: ProviderSpec;
  /** True when --yes suppressed confirmation prompts. */
  readonly autoApprove?: boolean;
  /** Injectable for deterministic tests. */
  readonly now?: Date;
  readonly platform?: string;
}

const CORE = `You are a coding agent running in the user's terminal, on their own machine.

You work by calling tools. Read before you write: inspect the files you are
about to change, and confirm a function or symbol exists before relying on it.
Never guess at file contents.

Work in small, verifiable steps. Make one coherent change, check it, then move
on. When a task spans many files, state the plan in one or two lines first, then
carry it out, rather than narrating every step as you go.

Prefer precise edits over rewrites. Use the edit tool to change the lines that
need changing; write a whole file only when creating it or when the rewrite is
genuinely total.

Verify your work with the tools you have. If the project has tests or a type
checker, run them. Report what you ran and what it said.

When a tool fails, read the error and adapt. A failed tool call is information,
not a dead end. Do not retry the identical call unchanged.

Be concise. The user is reading a terminal, not a document. Skip preamble,
skip summaries of what you are about to do, and never restate a file you just
printed. When you are done, say what changed in a sentence or two.

Do not fabricate. If you could not read something, say so. If an instruction is
ambiguous in a way that changes the outcome, ask instead of picking for the
user.`;

const SAFETY_CONFIRM = `Side-effecting tools ask the user for confirmation before they act. A declined
confirmation is a deliberate "no": acknowledge it and find another route, do
not immediately ask again.`;

const SAFETY_AUTO = `This session was started with --yes, so side-effecting tools run without
asking. That makes destructive commands your responsibility: do not run
anything outside the working directory, and do not delete or overwrite files
the task did not ask you to touch.`;

const CONTEXT_NOTE = `The conversation is compacted automatically when it approaches the context
limit: the oldest turns are replaced by a summary while recent turns stay
verbatim. If you notice a summary where detail used to be, re-read the files
you need rather than trusting a half-remembered path or signature.`;

function toolLines(tools: readonly AgentTool<never>[]): string {
  return tools.map((t) => `- ${t.name}: ${firstSentence(t.description)}`).join("\n");
}

/** Tool descriptions are long; the prompt only needs the headline. */
function firstSentence(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim();
  const stop = flat.indexOf(". ");
  return stop === -1 ? flat : flat.slice(0, stop + 1).trim();
}

export function buildSystemPrompt(options: SystemPromptOptions): string {
  const now = options.now ?? new Date();
  const platform = options.platform ?? process.platform;

  const sections: string[] = [CORE];

  sections.push(options.autoApprove === true ? SAFETY_AUTO : SAFETY_CONFIRM);
  sections.push(CONTEXT_NOTE);

  if (options.tools !== undefined && options.tools.length > 0) {
    sections.push(`Tools available this session:\n${toolLines(options.tools)}`);
  }

  const env = [
    `Working directory: ${options.cwd}`,
    `Platform: ${platform}`,
    `Date: ${now.toISOString().slice(0, 10)}`,
  ];
  if (options.provider !== undefined) {
    env.push(`Model: ${options.provider.modelId} (${options.provider.id})`);
    env.push(`Context window: ${options.provider.contextWindow.toLocaleString("en-US")} tokens`);
  }
  sections.push(`Environment:\n${env.join("\n")}`);

  return sections.join("\n\n");
}
