# CLI Coding Agent — Design

Date: 2026-12-06
Status: awaiting approval

## Intent and why

A terminal coding agent, with the agent loop written by hand rather than
delegated to a framework.

The owner works with Mastra in production at provue-backend, where the
loop is abstracted away. The point of this project is to own that loop
end to end: tool calling, context management, compaction. Primary goal is
a job portfolio artifact; secondary is the foundation for the separate
cloud agent project, which is where sandboxing gets learned.

This is deliberately the smaller of the two projects. It should be done
in 1 to 1.5 weeks part-time so the bulk of the time goes to the cloud
agent.

## Source specification

This project follows the CLI coding agent described by Harkirat Singh in
*10 AI Project ideas in 30 minutes for the Vibe coding era*
(2026-11-11, 0:48–3:21). His requirements, verbatim in substance:

| His point | Where it lands here |
|---|---|
| Terminal UI is enough, no complicated UI | Non-goals |
| No infrastructure challenges — that is the next project | Non-goals |
| Start with a simple agent loop | The loop |
| Tools: read file, bash, write file | Tools |
| Context engineering and summarization | Context management |
| Multi-agent orchestration — sub-agents reporting to a main agent | Goals, phase 2 |
| Do not spend a lot of money in tokens | Goals |
| Bar: long-horizon task over 3–4 iterations of a 1M context window | Success bar |

Prior art he named, to read before starting: **Pi** (open source, under
~1000 lines, the clearest reference), and **Codex** (open source). He
also points at a LangChain talk on context engineering.

His framing of the finished product: *"What makes a good harness?
Context engineering, multi-agent orchestration."* Those two are the
deliverable. The tool list is table stakes.

## Goals

- An agent loop the owner can explain line by line, with no framework
  between the model and the tool calls.
- A working tool set: read file, write file, edit file, list directory,
  grep, run bash command.
- Multi-provider support through the Vercel AI SDK, switchable by flag.
  Anthropic and OpenAI at minimum.
- Context management that actually triggers: token counting, a
  compaction threshold, and summarization of older turns.
- **Token cost kept low.** Harkirat frames context engineering as serving
  two ends at once: better output *and* not burning money on tokens.
  Cost per completed task is therefore a tracked number, reported at the
  end of each session, not an afterthought.
- **Sub-agent orchestration (phase 2).** The main agent can spawn small
  sub-agents for independent tasks and fold their results back in.
  Harkirat names this as one of the two things that make a good harness,
  so it is a goal rather than a stretch — but it is phase 2, attempted
  only once the loop and compaction meet the success bar.
- Streaming output in the terminal, so the agent's work is visible as it
  happens.
- Session persistence to disk, and the ability to resume a session.

## Success bar

Harkirat's stated bar, adopted directly: the agent completes a
long-horizon task spanning **3 to 4 iterations of a 1M context window**,
and arrives at the right answer with a mid-tier model. Compaction working
under real pressure is the thing being demonstrated, not the tool list.

Concretely: point it at a small real repository and ask for a change that
requires reading many files. If it still knows what it is doing after the
third compaction, and the token bill is defensible, the project has met
its bar.

## Non-goals

- No GUI. Terminal only. Harkirat is explicit that a simple terminal UI
  is good enough here.
- No cloud execution, no sandboxing. He is equally explicit that this
  project deliberately avoids infrastructure challenges; they belong to
  the cloud agent project.
- No MCP support.

## Anti-goals

These would mean failure even if the code runs:

- Becoming a thin wrapper over Mastra or any other agent framework. The
  loop being hand-written is the entire point.
- A bare AI SDK demo with no context engineering. Without working
  compaction there is nothing here that a tutorial does not already show.

## Constraints

- TypeScript on Node. Runs on the owner's Mac.
- 1 to 1.5 weeks, part-time, evenings and weekends.
- Independent repository. Shares no code with the cloud agent project;
  this was decided explicitly.

## Approaches considered

**Build on Mastra.** Familiar, roughly two days of work. Rejected: Mastra
abstracts the agent loop, so the one thing worth showing disappears into
a dependency. Works directly against why this is being built.

**Raw AI SDK (`ai` package), loop written by hand.** Tool calling,
context management and compaction all owned. Multi-provider comes free
from the SDK. **Chosen.** It is the only option that produces the
artifact the owner wants while staying inside the time budget.

**Provider SDKs directly, no framework at all.** Deepest, but
multi-provider support would have to be hand-rolled, which is plumbing
rather than learning. Rejected as wasted effort.

## The design

### The loop

Messages array in, `generateText` with tool definitions, execute any
returned tool calls, append results as tool messages, repeat until the
model returns no tool calls. This is the core and it stays small enough
to read in one sitting.

### Tools

`read_file`, `write_file`, `edit_file`, `list_dir`, `grep`, `bash`.
Each is a schema plus a handler. Zod for schemas, which the owner already
uses.

`bash` is the dangerous one. It runs with the user's own permissions on
their machine, by design — this project has no sandbox, and adding one
would duplicate the other project. Mitigation is a confirmation prompt
before any command runs, with an explicit opt-out flag for trusted
sessions.

### Context management

Count tokens per turn with `js-tiktoken`, already a provue dependency.
When the conversation crosses a configured fraction of the model's
window, summarize the oldest turns into a single synthetic message and
drop the originals, keeping the system prompt and the most recent turns
intact.

The compaction heuristic is the interesting engineering decision here and
is left to the builder to tune against the success bar.

Cost is tracked alongside tokens: input and output tokens per call,
priced per provider, accumulated per session and printed at the end. This
makes the second half of Harkirat's context-engineering objective —
spending less money — measurable rather than aspirational.

### Sub-agent orchestration (phase 2)

The main agent gets one more tool: spawn a sub-agent with its own fresh
context and a narrow task, and return only its result. The parent never
sees the sub-agent's intermediate turns, which is precisely why this
helps — it is context engineering by delegation.

Attempted only after compaction meets the success bar. If time runs out,
this is the part that gets cut, and the design doc should be updated to
say so rather than leaving it silently unbuilt.

### Providers

AI SDK provider objects selected by CLI flag. Anthropic and OpenAI to
start. Adding more is a one-line change, which is the point of using the
SDK.

### Terminal UI

Node `readline` with streamed output. Ink is a possible upgrade if time
allows, but is not planned.

### Persistence

Append-only JSONL per session on disk. Resume reads the file back into
the messages array. No database.

## Left to the builder

- Exact tool schemas and their descriptions.
- System prompt wording.
- The compaction heuristic: threshold, how many recent turns to preserve,
  and what the summary prompt asks for.
- Error handling and retry policy on provider calls.
