# cli-agent

A terminal coding agent that reads, writes and edits files in your repo and runs shell commands, driven by Anthropic, OpenAI, OpenRouter, Google, Groq, DeepSeek, xAI or local Ollama models.

What makes it different: the agent loop is hand-written rather than handed to a framework, and context compaction is the point of the project, not a footnote. Token counting, a staged compaction pipeline and per-session cost accounting are the parts worth reading.

## Install

Requires **Node 20 or newer** (`node --version`). Nothing else.

```bash
git clone <this-repo> cli-agent
cd cli-agent
npm install
npm run build
npm link        # puts `cli-agent` on your PATH
```

`npm link` creates a global symlink to `dist/cli.js`. To remove it later: `npm unlink -g cli-agent`.

If you would rather not touch your global PATH, skip `npm link` and run the agent from the repo with `npm run dev -- --help`, which runs the TypeScript directly through `tsx` and needs no build step.

## API keys

You need exactly one key, for whichever hosted provider you run. The `ollama` provider needs none (see [Zero-cost local run](#zero-cost-local-run)).

| Provider | Variable | Where to get it |
|---|---|---|
| Anthropic (default) | `ANTHROPIC_API_KEY` | https://console.anthropic.com/settings/keys |
| OpenAI | `OPENAI_API_KEY` | https://platform.openai.com/api-keys |
| OpenRouter | `OPENROUTER_API_KEY` | https://openrouter.ai/keys |
| Google | `GOOGLE_GENERATIVE_AI_API_KEY` | https://aistudio.google.com/apikey |
| Groq | `GROQ_API_KEY` | https://console.groq.com/keys |
| DeepSeek | `DEEPSEEK_API_KEY` | https://platform.deepseek.com/api_keys |
| xAI | `XAI_API_KEY` | https://console.x.ai |
| Ollama (local) | none needed | runs against your own Ollama server |

The key is only demanded for the provider you actually selected: `--provider openai` never asks for an Anthropic key, and `--provider ollama` asks for nothing.

One key goes furthest on `openrouter`: it routes to hundreds of models from every major lab under `vendor/model` ids, so a single credential covers Claude, GPT, Gemini, DeepSeek and the open-weights families at once. See [Any model on OpenRouter](#any-model-on-openrouter).

Three places are checked, first hit wins, and nothing already set is ever overwritten:

1. your real shell environment (`export ANTHROPIC_API_KEY=...`)
2. `.env` in the agent's working directory (the one `--cwd` names, or the one you launch from)
3. `~/.cli-agent/.env`, which applies on every project

`--cwd` moves the project `.env` with it: `cli-agent --cwd ~/code/other-project` reads `~/code/other-project/.env`, not the launch directory's.

The fastest path:

```bash
cp .env.example .env
$EDITOR .env        # paste one key
```

Or set it once for the whole machine:

```bash
mkdir -p ~/.cli-agent
echo 'ANTHROPIC_API_KEY=sk-ant-...' > ~/.cli-agent/.env
chmod 600 ~/.cli-agent/.env
```

`.env` is gitignored. `.env.example` is not; keep real keys out of it.

## First session

A two-line banner names the provider, model, context window, working directory and whether `--yes` is on, then the agent prints a `>` prompt and waits.

```
$ cd ~/code/some-project
$ cli-agent
cli-agent anthropic/claude-sonnet-5-5 1000k ctx
  /Users/you/code/some-project  confirmations on
> what does the retry logic in the http client do, and is the backoff capped?

* grep retry
  ok grep retry: 11 matches
* read_file src/http/client.ts
  ok read_file read src/http/client.ts (lines 1-214 of 214)
I see one retry path, in `request()`. It retries on 429 and on 5xx,
up to `maxRetries` (default 3), sleeping `2 ** attempt * 250` ms.

That backoff is not capped. At maxRetries 3 the longest sleep is 1s, so
it is harmless today, but anyone raising maxRetries to 10 gets a 128s
sleep. Want me to add a ceiling?

> yes, cap it at 5 seconds and add a test

* edit_file src/http/client.ts
Edit src/http/client.ts at line 88: replace 1 line(s) with 1 line(s) [y/N] y
  - edited src/http/client.ts
  ok edit_file Edited src/http/client.ts: replaced 1 occurrence starting at line 88.
* write_file test/http-backoff.test.ts
Create test/http-backoff.test.ts (24 lines, 612 bytes) [y/N] y
  - created test/http-backoff.test.ts
  ok write_file Created test/http-backoff.test.ts (24 lines, 612 bytes)
* bash npm test -- test/http-backoff.test.ts
Run: npm test -- test/http-backoff.test.ts [y/N] y
  - $ npm test -- test/http-backoff.test.ts
  ok bash exit 0: npm test -- test/http-backoff.test.ts
Capped at 5000ms via `Math.min(5000, 2 ** attempt * 250)` and the new
test covers attempt 8. All tests pass.

> /exit
session summary
  input tokens   48213
  output tokens  2106
  total cost     $0.1175
  compactions    0
```

Reading that output: `*` starts a tool call, `  ok` (or `  FAILED`) closes it, and `  -` is a progress note from a tool while it runs. When a tool's own summary already begins with its name, the renderer prints the name once (`ok grep retry: ...`).

Type `/exit` or `/quit`, or press Ctrl-D, to end a session and print the summary. Ctrl-C cancels the turn in flight and ends the session.

The summary reports only what the provider actually reported. Where a provider breaks out cached input it gets its own indented row under `input tokens`, and where a provider reports no usage at all the rows read `not reported by this provider` rather than `0` — an unknown printed as a number would be a false claim about money. See [docs/USAGE.md](docs/USAGE.md).

Every side-effecting tool (`edit_file`, `write_file`, `bash`) asks before it acts. Anything other than an explicit `y` is a no. `--yes` turns the prompts off for a session you trust.

## Flags

This is the complete list; there are no other flags and no positional arguments.

| Flag | Value | Meaning |
|---|---|---|
| `--provider <id>` | string | `anthropic` (default), `openai`, `openrouter`, `google`, `groq`, `deepseek`, `xai` or `ollama`. Also settable via `AGENT_PROVIDER`. |
| `--model <id>` | string | Model within the chosen provider. Defaults to that provider's default. Also `AGENT_MODEL`. |
| `--list-models` | boolean | Print every provider and model with its context window and price, then exit. Needs no API key. |
| `--resume [id]` | optional string | Continue a saved session. With no id, the most recently updated one. |
| `--yes`, `-y` | boolean | Auto-approve side-effecting tools. No confirmation prompts. See the limitations below. |
| `--cwd <path>` | string | Directory the agent reads, writes and runs commands in. Defaults to where you launched it. |
| `--max-steps <n>` | integer ≥ 1 | Hard cap on model/tool rounds per turn, so a confused model cannot loop forever. Default `50`. |
| `--help`, `-h` | boolean | Usage and exit. |

Resolution order for provider and model is flag, then environment variable, then the built-in default. Nothing falls back silently: an unknown provider, an unknown model, a `--max-steps` that is not a positive integer, or an unknown flag all print a message and exit 1.

```
$ cli-agent --provider nope
cli-agent: Unknown provider "nope". Valid providers: anthropic, openai, openrouter, google, groq, deepseek, xai, ollama.

$ cli-agent --max-steps 0
cli-agent: --max-steps must be a positive integer, got "0".

$ cli-agent
cli-agent: Missing API key for Anthropic. Set the ANTHROPIC_API_KEY environment variable (e.g. export ANTHROPIC_API_KEY=...) and run again.
```

```bash
cli-agent --list-models
cli-agent --provider openai --model gpt-5.4-mini
cli-agent --provider openrouter --model deepseek/deepseek-v4.1-flash
cli-agent --provider google --model gemini-4-carbon
cli-agent --provider ollama
cli-agent --resume
cli-agent --cwd ~/code/other-project --max-steps 40
```

## Any model on OpenRouter

Every other provider here has a fixed catalogue: ask for an id it does not list and you get an error, because an id outside the list is almost always a typo. OpenRouter is the exception. It fronts hundreds of models that change weekly, so this agent curates a handful with verified prices for `--list-models` and **passes any other `vendor/model` id straight through**:

```bash
cli-agent --provider openrouter                                        # curated default
cli-agent --provider openrouter --model meta-llama/llama-3.3-70b-instruct   # pass-through
```

Two things are unknown about a pass-through model, and the agent says so rather than guessing:

- **Its price.** The cost line reads `$NaN`, not a dollar figure and not `$0.0000`. A wrong number in a cost display is worse than no number, and `$0.0000` would be the specific wrong claim that the run was free. Curated ids carry their published price and report normally.
- **Its context window.** The agent assumes 128,000 tokens, which is a deliberate under-guess: too low only makes compaction fire sooner than it had to, while too high would let a prompt overflow and the request fail outright. Set `OPENROUTER_CONTEXT_WINDOW` to the model's real window when you know it.

A vendorless id is still rejected, because it is a typo rather than a model this agent has not heard of:

```
$ cli-agent --provider openrouter --model gpt-4o
cli-agent: Unknown model "gpt-4o" for provider "openrouter". Valid models: anthropic/claude-sonnet-5.5, anthropic/claude-opus-5.5, openai/gpt-6.2-sol, google/gemini-4-neon, deepseek/deepseek-v4.1-flash, z-ai/glm-5.3. OpenRouter also accepts any id from https://openrouter.ai/models in vendor/model form, e.g. meta-llama/llama-3.3-70b-instruct. Its price is unknown to this agent, so the cost total will read $NaN.
```

## Zero-cost local run

Want to try the agent without an account or a bill? Point it at [Ollama](https://ollama.com):

```bash
ollama serve
ollama pull qwen2.5-coder:7b
cli-agent --provider ollama
```

No API key is read or required. The default model is `qwen2.5-coder:7b`; `llama3.1:8b` and `qwen2.5-coder:14b` are also catalogued. The endpoint is `OLLAMA_BASE_URL`, defaulting to `http://localhost:11434/v1` (the trailing `/v1` is Ollama's OpenAI-compatible surface and is required). If the server is not running you get a message naming the two commands above, not a socket error. Every cost line reads `$0.0000`, which is accurate: local inference bills nobody.

Be honest about what this is for. Small local models are much weaker at multi-step tool calling than frontier models: they drop tool calls, emit malformed arguments, repeat a step instead of advancing, and stop early. Their context windows are also far smaller, so compaction fires much sooner. Use this to confirm the plumbing works, that tools execute, that compaction triggers and that `--resume` rebuilds a conversation. Do not use it to judge how good the agent is.

## Architecture

```
src/
  types.ts      every cross-module contract: tools, providers, context, renderer, session
  env.ts        .env loading, no dependency, documented precedence
  cli.ts        flag parsing, provider resolution, wiring, process exit codes
  prompt.ts     the system prompt
  loop.ts       the hand-written agent loop
  tools/        read_file, list_dir, grep, edit_file, write_file, bash
  context/      token counting, the compaction pipeline, USD cost accounting
  providers/    model catalogue (ids, context windows, prices) and AI SDK construction
  ui/           terminal renderer, streaming output, confirmation prompts, colour handling
  session/      append-only JSONL per session under ~/.cli-agent/sessions, plus resume
```

One line each:

- **loop** sends the message list to the model, executes any tool calls it returns, appends the results, and repeats until the model stops calling tools or `--max-steps` is hit.
- **tools** are a Zod schema plus a handler; side-effecting ones must ask `ctx.confirm()` first.
- **context** counts tokens every round, decides when to compact, and prices input and output separately.
- **providers** is pure data plus a factory, so `--list-models` works with no key present.
- **ui** is the only module that writes to stdout, which keeps the loop testable.
- **session** writes every message to disk as it happens, so a crash loses nothing and `--resume` can replay.

## Compaction

A long task outgrows any context window. Compaction is what the agent does about it, and it is the part of this repo worth reading.

Each round the live conversation is counted with `js-tiktoken`. Once it passes 75% of the model's window, a pipeline of shapers runs in increasing order of cost, re-checking the budget after each one and stopping as soon as the conversation fits:

1. **snip** replaces individual oversized tool results (a 200KB file read) with a stub. No model call, so it is free.
2. **microcompact** drops runs of low-value turns that carry no state forward: repeated greps, failed commands.
3. **collapse** summarises the oldest turns into one synthetic `<conversation-summary>` message with a model call. It costs money, so it runs last.

Two invariants hold across every shaper: the system prompt survives verbatim, and a tool call is never separated from its tool result (providers reject both orphans). The target after compaction is roughly 45% of the window, leaving headroom so compaction does not retrigger immediately.

Compaction rewrites the live conversation but never the session log. The JSONL on disk keeps every original message plus a record of each compaction, so a session can be replayed or audited afterwards.

When it fires you see it:

```
------------------------------------------------------------
CONTEXT COMPACTED  34 message(s) dropped
  tokens 762140 -> 331908 (430232 saved, 56%)
------------------------------------------------------------
```

The bar this is built against: a long-horizon task spanning three to four window's worth of context, where the agent still knows what it is doing after the third compaction and the token bill is defensible.

## Limitations

**The `bash` tool runs on your machine, as you, with your permissions. There is no sandbox.** A command the model proposes can delete files, make network calls, or read anything your user account can read. The only thing between the model and your shell is the confirmation prompt, and `--yes` removes it.

This is deliberate, not an oversight. This project's scope is the agent loop and context engineering; sandboxed execution is the subject of a separate cloud-agent project. Until then: read the command before you answer `y`, and only use `--yes` in a directory you are willing to lose.

Also honest about what is not here:

- **No sub-agent orchestration yet.** Delegating to fresh-context sub-agents is a planned phase-2 tool and is not built.
- **No MCP support**, by design.
- **Cost and context figures are estimates.** Prices and context windows live in `src/providers/registry.ts` as plain data, and several entries carry `// TODO verify` markers. Open ones: every OpenAI price and context window; Anthropic Haiku's long-prompt tier (the flat two-number shape cannot express the higher rate above a 100K-token prompt, so long Haiku sessions under-report); every Ollama window (`num_ctx` often caps below the model's maximum); `gemini-3.5-flash-lite`'s window, which Google's models page does not state; DeepSeek's off-peak rate, which is half the peak rate used here, so off-peak sessions over-report by 2x; xAI's 200K tier break, which doubles the rate for every token of a long prompt, so long Grok sessions under-report by 2x; and OpenRouter's two sources disagreeing about id spelling. Treat the end-of-session dollar figure as an indicator, not a bill, and check the registry before relying on any single number.
- **Groq's Llama models are missing on purpose.** Groq publishes "Contact Sales" instead of a per-token rate for `llama-3.3-70b-versatile` and `llama-3.1-8b-instant`. There is no price to put in the catalogue and a fabricated one would silently falsify every cost line, so they are left out until Groq publishes a rate.
- **No `--cwd` jail.** `--cwd` sets the working directory; it does not confine the agent to it.
- **Terminal only.** No GUI, no editor integration.

## Development

```bash
npm run dev -- --help       # run from source, no build
npm run typecheck           # tsc --noEmit over src and test
npm test                    # node --test
npm run build               # emit dist/
```

See `docs/USAGE.md` for worked examples and `docs/superpowers/specs/` for the design document.
