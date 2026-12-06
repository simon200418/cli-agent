# Usage

Worked examples. Setup lives in [`../README.md`](../README.md); this assumes `cli-agent` is already on your PATH and a key is in place, or that you are running `--provider ollama`, which needs no key.

Command output below (`--list-models`, errors, the summary) is captured from the real binary. Session transcripts use real line formats with invented file names and numbers.

---

## 1. Check the install without spending anything

`--list-models` touches no network and needs no API key. It is the fastest way to confirm the build worked.

```
$ cli-agent --list-models
anthropic  (Anthropic, key: ANTHROPIC_API_KEY)
    claude-opus-5-5
      Most capable; deep reasoning and long-horizon agentic work.
      1000k ctx, $4/$20 per Mtok
  * claude-sonnet-5-5
      Balanced speed and capability; the default for this agent.
      1000k ctx, $2/$10 per Mtok
    claude-haiku-5-5
      Fast and cheap; good for narrow or high-volume turns.
      1000k ctx, $0.1/$0.5 per Mtok

openai  (OpenAI, key: OPENAI_API_KEY)
  * gpt-5.4
      Current general-purpose chat model; the OpenAI default here.
      400k ctx, $1.25/$10 per Mtok
    gpt-5.4-mini
      Cheaper, faster sibling of gpt-5.4.
      400k ctx, $0.25/$2 per Mtok
    gpt-5.4-nano
      Smallest and cheapest; narrow, high-volume turns.
      400k ctx, $0.05/$0.4 per Mtok

openrouter  (OpenRouter, key: OPENROUTER_API_KEY)
  * anthropic/claude-sonnet-5.5
      Claude Sonnet 5.5 via OpenRouter; the default here.
      1000k ctx, $2/$10 per Mtok
    anthropic/claude-opus-5.5
      Claude Opus 5.5 via OpenRouter; most capable, dearest.
      1000k ctx, $4/$20 per Mtok
    openai/gpt-6.2-sol
      OpenAI GPT-6.2 Sol via OpenRouter.
      1100k ctx, $2/$10 per Mtok
    google/gemini-4-neon
      Google Gemini 4 Neon via OpenRouter.
      1000k ctx, $3/$15 per Mtok
    deepseek/deepseek-v4.1-flash
      DeepSeek V4.1 Flash via OpenRouter; very cheap, strong code.
      1000k ctx, $0.0501/$0.2004 per Mtok
    z-ai/glm-5.3
      Z.ai GLM-5.3 via OpenRouter; cheap open-weights general model.
      1000k ctx, $0.0697/$1.4 per Mtok

google  (Google, key: GOOGLE_GENERATIVE_AI_API_KEY)
    gemini-4-carbon
      Most capable Gemini; deep reasoning and long-horizon work.
      1000k ctx, $4/$20 per Mtok
  * gemini-4-neon
      Balanced Gemini; the Google default here.
      1000k ctx, $3/$15 per Mtok
    gemini-4-hydrogen
      Cheaper, faster Gemini 4; good for narrower turns.
      1000k ctx, $1.5/$7.5 per Mtok
    gemini-3.5-flash-lite
      Cheapest Gemini; high-volume, low-difficulty turns.
      1049k ctx, $0.3/$2.5 per Mtok

groq  (Groq, key: GROQ_API_KEY)
  * openai/gpt-oss-120b
      Open-weights 120B on Groq; the fast default here.
      131k ctx, $0.33/$0.71 per Mtok
    openai/gpt-oss-20b
      Smaller open-weights model on Groq; cheapest and fastest.
      131k ctx, $0.17/$0.36 per Mtok
    qwen/qwen3.8-27b
      Qwen 3.8 27B on Groq. Preview tier, so availability may move.
      131k ctx, $0.8/$4 per Mtok

deepseek  (DeepSeek, key: DEEPSEEK_API_KEY)
  * deepseek-flash
      DeepSeek Flash; cheap, strong at code. The default here.
      1000k ctx, $0.3/$1.2 per Mtok
    deepseek-v4-pro
      DeepSeek V4 Pro; more capable, several times the price.
      1000k ctx, $1.32/$3.96 per Mtok

xai  (xAI, key: XAI_API_KEY)
  * grok-4.7
      Latest Grok and xAI's recommended model; the default here.
      500k ctx, $2/$6 per Mtok
    grok-4.6
      Previous Grok 4.x; same price, pinned for reproducibility.
      500k ctx, $2/$6 per Mtok
    grok-4.3
      Cheaper Grok with a 1M window; good for long, simple context.
      1000k ctx, $1.25/$2.5 per Mtok

ollama  (Ollama (local), key: none needed)
  * qwen2.5-coder:7b
      Local coding model; the Ollama default here. Free.
      33k ctx, $0/$0 per Mtok
    llama3.1:8b
      Local general-purpose model. Free.
      131k ctx, $0/$0 per Mtok
    qwen2.5-coder:14b
      Larger local coding model; slower, somewhat steadier. Free.
      33k ctx, $0/$0 per Mtok

* default model for that provider
```

`*` marks each provider's default model. A local provider prints `key: none needed` where a hosted one names its env var.

Every price printed here was read from the provider's published page, but several entries carry `// TODO verify` in `src/providers/registry.ts` and some are placeholders outright: all three OpenAI rows, the Ollama context windows, `gemini-3.5-flash-lite`'s window, DeepSeek's peak-versus-off-peak split and xAI's 200K tier break. Do not quote any of them as authoritative.

This list is not the limit of what the agent can run. `--provider openrouter` also accepts any other `vendor/model` id from <https://openrouter.ai/models>; see section 5.

If this prints, your install is fine. If the next command fails, the problem is the key, not the build.

---

## 2. Ask a read-only question

Read-only tools (`read_file`, `list_dir`, `grep`) never ask permission, so a question like this runs start to finish without interruption.

```
$ cd ~/code/some-project
$ cli-agent
cli-agent anthropic/claude-sonnet-5-5 1000k ctx
  /Users/you/code/some-project  confirmations on
> where is the database connection pool configured?

* grep pool
  ok grep pool: 9 matches
* read_file src/db/pool.ts
  ok read_file read src/db/pool.ts (lines 1-61 of 61)
* read_file src/config.ts
  ok read_file read src/config.ts (lines 1-128 of 128)
Pool size comes from `DB_POOL_MAX` in src/config.ts (default 10) and is
passed to `createPool()` in src/db/pool.ts:14. idleTimeoutMillis is
hardcoded to 30000 there and is not configurable.
```

Good first prompts, because they exercise several tools and cost little:

- "give me a tour of this repo, top down"
- "what happens between a request arriving and a response going out?"
- "list every place we read an environment variable"

---

## 3. Make a change

Each side-effecting tool stops and asks. The prompt names the file and the lines, or the command, before you answer.

```
> the pool idle timeout should come from config too, default 30s

* read_file src/db/pool.ts
  ok read_file read src/db/pool.ts (lines 1-61 of 61)
* edit_file src/config.ts
Edit src/config.ts at line 42: replace 1 line(s) with 2 line(s) [y/N] y
  - edited src/config.ts at line 42
  ok edit_file Edited src/config.ts: replaced 1 occurrence starting at line 42.
* edit_file src/db/pool.ts
Edit src/db/pool.ts at line 14: replace 3 line(s) with 3 line(s) [y/N] y
  - edited src/db/pool.ts at line 14
  ok edit_file Edited src/db/pool.ts: replaced 1 occurrence starting at line 14.
* bash npx tsc --noEmit
Run: npx tsc --noEmit [y/N] y
  - $ npx tsc --noEmit
  ok bash exit 0: npx tsc --noEmit
Added `DB_POOL_IDLE_MS` to config with a 30000 default and wired it
through createPool(). Typecheck is clean.
```

A line starting with `*` is a tool call, `  ok` or `  FAILED` closes it, and `  -` is a progress note a tool prints while it runs. Where a tool's summary already begins with its own name, the name is printed once (`ok grep pool: 9 matches`).

`edit_file` replaces exactly one occurrence per call, so two changes in a file are two calls and two confirmations. The `Run:` line gains an `(in <path>)` suffix only when the command's directory differs from the agent's working directory.

Answering anything other than `y` or `yes` declines. The tool reports the refusal back to the model as a failed call, and the model adapts rather than crashing. Declining is a normal move, not an error.

---

## 4. Skip the prompts

In a scratch directory, or a repo with everything committed, the prompts get tiring:

```bash
cd ~/code/throwaway
git status --porcelain     # confirm there is nothing to lose
cli-agent --yes
```

The banner says so, so you can never be in a `--yes` session without having been told:

```
cli-agent anthropic/claude-sonnet-5-5 1000k ctx
  /Users/you/code/throwaway  auto-approve ON (--yes): tools run without confirmation
```

`--yes` auto-approves every tool, including `bash`. Read the limitations section of the README before using it anywhere you care about.

---

## 5. Switch model or provider

```bash
cli-agent --provider anthropic --model claude-haiku-5-5   # cheap, for mechanical edits
cli-agent --provider anthropic --model claude-opus-5-5    # expensive, for hard reasoning
cli-agent --provider openai --model gpt-5.4-mini
cli-agent --provider google --model gemini-4-carbon       # Gemini, 1M window
cli-agent --provider groq --model openai/gpt-oss-120b     # fastest tokens/sec
cli-agent --provider deepseek --model deepseek-flash      # cheapest hosted code model
cli-agent --provider xai --model grok-4.7
cli-agent --provider openrouter                           # one key, every lab
cli-agent --provider ollama --model llama3.1:8b         # local, free, no key
```

### Any model, via OpenRouter

One `OPENROUTER_API_KEY` reaches hundreds of models. `--list-models` shows six curated ones with verified prices; any other `vendor/model` id is passed straight through to the router:

```bash
cli-agent --provider openrouter --model meta-llama/llama-3.3-70b-instruct
cli-agent --provider openrouter --model mistralai/mistral-large
```

A pass-through model costs what the router charges, which this agent has not read, so the summary says so instead of printing a figure:

```
  total cost     $NaN
```

That is deliberate. `$0.0000` would be a claim that the run was free, and a wrong number in a cost display is worse than no number. Curated ids report a real total as usual.

Its context window is unknown too. The agent assumes 128,000 tokens — low on purpose, since compacting earlier than necessary costs efficiency while guessing too high would overflow the prompt and fail the request. Override it when you know better:

```bash
OPENROUTER_CONTEXT_WINDOW=1000000 cli-agent --provider openrouter --model some-lab/some-model
```

Pass-through does not mean anything goes. A vendorless id is a typo, not a model, and is still rejected:

```
$ cli-agent --provider openrouter --model gpt-4o
cli-agent: Unknown model "gpt-4o" for provider "openrouter". Valid models: anthropic/claude-sonnet-5.5, anthropic/claude-opus-5.5, openai/gpt-6.2-sol, google/gemini-4-neon, deepseek/deepseek-v4.1-flash, z-ai/glm-5.3. OpenRouter also accepts any id from https://openrouter.ai/models in vendor/model form, e.g. meta-llama/llama-3.3-70b-instruct. Its price is unknown to this agent, so the cost total will read $NaN.
```

Every other provider has a fixed catalogue and rejects anything outside it.

Pin a default so you stop typing it:

```bash
# ~/.cli-agent/.env
AGENT_PROVIDER=anthropic
AGENT_MODEL=claude-sonnet-5-5
```

Resolution is flag, then environment variable, then built-in default (`anthropic`, and that provider's default model). The model is resolved against the chosen provider, so `--provider openai` with `AGENT_MODEL=claude-sonnet-5-5` fails loudly instead of guessing:

```
$ cli-agent --provider anthropic --model nope
cli-agent: Unknown model "nope" for provider "anthropic". Valid models: claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5.
```

---

## 6. Resume a session

Sessions are written to `~/.cli-agent/sessions/` as they happen, one `<id>.jsonl` per session plus a `<id>.meta.json` sidecar. Nothing is lost to a crash or a Ctrl-C.

An id is a UTC timestamp plus a short random suffix, so ids sort by creation time: `20261206T050500170Z-fdbba420`.

```bash
cli-agent --resume                                  # most recently updated session
cli-agent --resume 20261206T050500170Z-fdbba420     # a specific one
```

A bare `--resume` with no sessions on disk starts a new one rather than failing. A bad id does fail: `cli-agent: no such session: <id>`.

Resume replays the log back into the message list, so the agent arrives with the full history of what it already read and changed. The system prompt is the exception: it is rebuilt from scratch each run rather than replayed, so a resumed session picks up prompt changes and the new working directory.

Session files are plain JSONL, one tagged record per line: `{"t":"message","at":...,"m":{...}}` for a message and `{"t":"compaction","at":...,"e":{...}}` for a compaction event. To inspect one by hand:

```bash
ls -t ~/.cli-agent/sessions/*.jsonl | head -1 | xargs cat | jq -r '.m.role // .t'
```

Deleting a file there deletes that session. There is no other state.

---

## 7. Work on a repo you are not standing in

```bash
cli-agent --cwd ~/code/other-project
```

The agent reads, writes and runs commands relative to that path, and the project `.env` is read from there too, not from the directory you launched in. The banner shows the resolved path. Note that `--cwd` points the agent at a directory; it does not fence it in. A path the model constructs can still escape.

---

## 8. Drive compaction on purpose

Compaction is the thing worth watching. To make it fire, give the agent a task that forces a lot of reading:

```
> read every file under src/, then write docs/ARCHITECTURE.md describing
  how a request flows through the system, naming the real functions
```

On a repo of any size you will see snipping, then microcompaction, then the compaction banner:

```
------------------------------------------------------------
CONTEXT COMPACTED  34 message(s) dropped
  tokens 762140 -> 331908 (430232 saved, 56%)
------------------------------------------------------------
```

The test of whether it works is not that the compaction banner appears. It is whether the agent still names the right functions afterwards.

---

## 9. Cap runaway turns

A confused model can grep in circles. `--max-steps` bounds the model/tool rounds within a single turn. The default is 50; the value must be a positive integer.

```bash
cli-agent --max-steps 20
```

When the cap is hit the turn ends, you get an error line, and the agent also writes a note into the conversation so the next turn starts from an honest record:

```
error: Stopped after 20 steps in one turn. Raise --max-steps or narrow the task.
```

Lower it when you are experimenting on an expensive model.

---

## 10. Read the cost

Every session ends with its own bill:

```
session summary
  input tokens   412880
  output tokens  9134
  total cost     $0.9171
  compactions    3
```

Input tokens dominate because tool results are large and the whole conversation is resent each round. That is exactly the number compaction exists to hold down: watch `total cost` against `compactions` across similar tasks to see whether the pipeline is earning its keep.

The dollar figure is computed from the price table in `src/providers/registry.ts`, which carries `// TODO verify` on every OpenAI rate, on the Anthropic Haiku entry (whose flat two-number shape cannot express the higher tier above a 100K-token prompt, so long Haiku sessions under-report), on DeepSeek (the off-peak rate is half the peak rate used here, so off-peak sessions over-report by 2x) and on xAI (a prompt reaching 200K tokens is billed at double for all of its tokens, so long Grok sessions under-report by 2x). Treat it as an indicator, not a bill. On `--provider ollama` it is `$0.0000` by construction, and on an uncurated OpenRouter id it is `$NaN` by construction.

When the provider breaks out cached input, the summary says so on an indented row, because cached input is a subset of `input tokens` and is usually billed at a different rate:

```
session summary
  input tokens       2377
    of which cached  625
  output tokens      13
  total cost         $0.0000
  compactions        0
```

A zero and an unknown are never printed alike. If the provider reported no usage at all, the summary refuses to guess:

```
session summary
  input tokens   not reported by this provider
  output tokens  not reported by this provider
  total cost     not reported by this provider
  compactions    0
```

If only some calls reported, the totals are shown with the shortfall named, so a number is never silently an undercount:

```
  usage missing  1 of 3 calls
```

The summary prints on every exit from a session, including Ctrl-C. A session that never sent a request prints zeros, which is accurate: nothing was spent. `--help` and `--list-models` exit before a session starts, so they print no summary.

Streamed responses only carry usage when the client asks for it. On the OpenAI-compatible transport that means `stream_options.include_usage`, which the Ollama provider in `src/providers/registry.ts` now requests (`includeUsage: true`); without it the endpoint streams no usage chunk and every figure arrives undefined.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `cli-agent: command not found` | `npm link` was not run, or npm's global bin is not on PATH. Check `$(npm prefix -g)/bin`. Or run `npm run dev --` from the repo instead. |
| `Missing API key for <provider>` | The key is not in the shell, `./.env`, or `~/.cli-agent/.env`. The message names the exact variable. Confirm with `node -e 'console.log(!!process.env.ANTHROPIC_API_KEY)'`, remembering that this only checks the shell. |
| Key is in `.env` but still not found | The project `.env` is read from the agent's working directory: the one `--cwd` names, otherwise the one you launched in. The banner prints that path. Put the key in `~/.cli-agent/.env` to make it global. |
| 401 from the provider | Key is wrong, revoked, or belongs to a different provider. |
| `Unknown provider "..."` / `Unknown model "..."` | Run `--list-models`; only catalogued ids are accepted, and a model is only valid for its own provider. The one exception is `--provider openrouter`, which also accepts any `vendor/model` id the router lists. |
| `Cannot reach Ollama at ...` | The local server is not running or is listening elsewhere. Run `ollama serve` and `ollama pull <model>`, or set `OLLAMA_BASE_URL` (it must end in `/v1`). |
| Nothing happens after a prompt | A confirmation is waiting on a line you have not answered. Type `y` or `n` and press enter. |
| Session not resuming | Check `~/.cli-agent/sessions/` exists and holds `.jsonl` files. |
