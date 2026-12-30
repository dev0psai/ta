# First-run test (2026-12-30)

What a new user does: install ta, add one provider, run a prompt. Tested on the MacBook against the
released CLI with **empty config dirs** (`TA_AGENT_DIR`, `TA_CONFIG_DIR` in a temp folder, no
settings, no plugins, no Hindsight, no inherited `TA_*`), `HOME` real so key commands work.

## Before any provider

| step | before 0.9.12 | now |
|---|---|---|
| `ta --version` | `ta 0.9.11` | same |
| `ta -p "reply ok"` | clear message, exit 1 | clearer: names the models.json path, points at `ta auth login <provider>` |
| `ta --list-models` | `ENOENT … models.json` and "this looks like a bug in ta" | "no models.json at …; add a provider … or `ta auth login`", exit 1 |
| `ta` (TUI) | exits 1 with the same message | opens: a "Welcome to ta" note with `/login` and the models.json path, footer `no model configured`, prompts held until a model exists |
| `ta auth list` | lists providers, nobody signed in | same |

## One provider per config (`models.json` with only that provider)

Prompt: `Reply with exactly: ok`, `ta -m <provider>/<model> -p …`.

| provider | result | time |
|---|---|---|
| litellm (`main`) | ok | 9.3 s |
| bifrost (`main`) | ok | 14.7 s |
| tgr (`main`) | ok | 9.0 s |
| nanogpt (`deepseek/deepseek-v4.1-flash-1017`) | ok | 2.6 s |
| openrouter (`moonshotai/kimi-k2.6`) | ok | 3.2 s |
| gemini-studio (`gemini-4-hydrogen`) | ok | 2.2 s |
| ds4-macstudio (`qwen3.8-flash-next`) | ECONNREFUSED 100.85.226.83:8000 (Mac Studio server down) | 16.8 s |
| synthetic (`syn:large:text`) | 429 subscription rate limit | 1.8 s |
| opencode-go (`glm-5.3-flash`) | 429 Go monthly limit (resets in 2d 16h) | 1.7 s |
| dashscope (`qwen3.7-max`) | 403 free quota exhausted | 2.3 s |
| minimax (`MiniMax-M3`) | 429 Token Plan limit | 18.1 s |

The five failures are account or server state and ta reports them verbatim; nothing in ta's config
path failed. A provider-only config (no `litellm` at all) works, and its models are typed without a
prefix (`-m main`, not `-m bifrost/main`) because the only provider becomes the home provider.

## Issues found and fixed (0.9.12)

1. **A `models.json` without `litellm` refused to start** ("provider litellm not found"): the home
   provider is now `litellm` when present, else the first provider in the file.
2. **Broken config files looked like ta bugs**: `models.json` with invalid JSON, no providers, or a
   provider without `baseUrl` now gets a message naming the file and the fix, and the "this looks
   like a bug in ta, run /bug" hint stays silent for them.
3. **`--list-models` with no config** printed a raw `ENOENT` and the bug hint; it now explains how to
   add a provider or sign in.
4. **`ta` with no model** said "add `litellm`" even for people who would use `anthropic` or a local
   server; it now names the models.json path and `ta auth login <provider>`.

## 0.9.13: onboarding in the TUI

With no model at all, `ta` now opens instead of exiting: a welcome block says to `/login` or add a
provider to models.json, the footer reads `no model configured`, and a typed message is held (with
the explanation) rather than sent. As soon as a provider exists — signed in via `/login`, or a
models.json pasted in — `/model` picks it up without a restart (`model main (ready)`), and the next
message goes to it. Checked live: empty config → welcome; add models.json → `/model` → `main`; then
"say ok" answered `ok`. Headless (`-p`) still fails with the clear "no model available" message.

`ds4-macstudio` and the four quota-limited providers need their accounts/servers, not ta changes.

## Login flow (0.9.14)

Tested with a standalone data folder (`TA_AGENT_DIR`, `TA_CONFIG_DIR` in /tmp) and a real Gemini API
key from OpenBao, both paths:

| step | result |
|---|---|
| `ta auth list` (empty) | lists every provider, none signed in |
| `ta auth login google` (CLI) | asks for the key **without echoing it**, writes `auth.json` (mode 600), prints "Google: signed in" |
| `ta --list-models` with only `auth.json` | lists the signed-in provider's models (`google/…`) instead of complaining about models.json |
| `ta -m google/gemini-4-hydrogen -p …` | answers |
| `ta` (TUI, no model) → `/login google` | asks for the key hidden (dots in the status row, nothing in the transcript), signs in, and onboards by itself: "model google/gemini-2.5-flash (ready)" |
| prompt after that | answers, no restart |

Bugs found and fixed here:

1. **The CLI login echoed the API key** into the pane (readline keeps the tty in cooked mode, so a
   "hidden" prompt still echoed). The login prompts now read raw with echo off; the TUI's secret
   dialogs show dots in the status row and never put the value in the transcript or history.
2. **`ta --list-models` ignored a machine that only has `auth.json`** (printed the "no models.json"
   message). It now lists the signed-in providers' models.
3. **Onboarding picked the first model of the provider**, which for Google is
   `deep-research-max-preview-04-2026`. It now prefers a plain chat model (shortest name, skipping
   research/embedding/image variants): `gemini-2.5-flash`.

Not tested end to end: the OAuth providers (`anthropic`, `openai-codex`, `xai`, `github-copilot`) —
they need a browser/device-code confirmation by a human. `ta auth list` and the `/login` picker show
them; the OAuth code path is unchanged.

**Rotate the Gemini key used in this test:** before the fix it was visible in the pane while typing.

## Every provider and local model (0.9.17)

Standalone data folders throughout (`TA_AGENT_DIR`, `TA_CONFIG_DIR` in /tmp), the released CLI.

### Sign-ins

| provider | how | sign-in | prompt |
|---|---|---|---|
| anthropic | OAuth, browser (user approved) | ok | ok (`claude-sonnet-4-6`) |
| xai | OAuth, device code (user approved) | ok | 402 "out of credits": the account has Grok **Build**, which tgr reaches through `grokbuild-proxy`; the xAI API is a separate, unpaid product |
| google | API key, piped (`--key-stdin`) | ok | ok (`gemini-flash-latest`) |
| openrouter | API key, piped | ok | ok |
| minimax | API key, piped | ok | 429, plan limit |
| opencode-go | API key, piped | ok | 429, monthly limit |

The tgr lanes kept working after the test sign-ins (claude-pro-opus and grok-4.7 answered through tgr).

### Every ai-quota lane, through the router (models.json with one `litellm` provider)

Go, NG, Grok, GLM, Loc, Syn, MM, Gem, CL and `main` answered `ok`; GF (gemini-free) answered 429
(free-tier quota). Note: the `glm-5.3` alias is served by nanogpt, not OpenCode Go.

### Local models, each server alone

| server | how | result |
|---|---|---|
| b550 llama.cpp (`qwen4-35b-a3b`, :8000, key) | models.json, one provider | ok |
| b550 prefill queue (:4001) | models.json, one provider | ok |
| Mac Studio MLX (`DeepSeek-V4.1-Flash…`, :8000) | models.json, `thinkingFormat: qwen` | ok |
| b550 llama.cpp via the built-in `llama.cpp` provider | auth.json as `/login llama.cpp` writes it, no models.json | **failed before 0.9.17** (crash: "reading 'value'"), ok after |

Fixed in 0.9.17: a single `llama-server` (no per-model status, unlike a `llama serve` router)
crashed the llama.cpp provider; and `ta --list-models` with only auth.json now includes llama.cpp.

## Each provider alone, full check (0.9.21)

Every provider as the only one configured, no `-m` (ta picks), then a tool task (create
hello.txt, cat it), an image (`@red.png`), thinking `off` and `high`.

| provider | default model | tools | image | thinking off / high |
|---|---|---|---|---|
| litellm, bifrost, tgr, litellm-away, bifrost-away | glm-5.4 (0.9.22: `main`) | ok | ok | ok / ok |
| synthetic | syn:large:text | ok | ok | ok / ok |
| openrouter (models.json) | moonshotai/kimi-k2.6 | ok | ok | ok / ok |
| openrouter (sign-in) | moonshotai/kimi-k2.7-code | ok | ok | ok / ok |
| google (sign-in) | gemini-4-argon | ok | ok | ok / ok |
| gemini-studio | gemini-4-neon | ok | ok | ok / ok |
| ds4-macstudio | qwen3.8-flash-next | ok | ok | ok / ok |
| llama.cpp (b550, sign-in) | qwen4-35b-a3b | ok | text-only model ("Blind") | ok / ok |
| nanogpt | z-ai/glm-5.3 | ok | 400: model has no vision (models.json says it has) | ok / ok |
| minimax | MiniMax-M4 | ok | ok | **400 on `off`**: M4 requires thinking / ok |
| opencode-go, dashscope | — | 429 / 403 quota | | |

x670 (Windows), litellm and bifrost alone: default prompt ok, tool task wrote and read the file.

Config issues found (models.json, not ta): `nanogpt/z-ai/glm-5.3` is listed with image input but
the provider rejects images; x670's `litellm/glm-5.4` is `input: ["text"]` while the Mac's says
`["text","image"]`. MiniMax-M4 refuses thinking `off`; since 0.9.22 `"thinkingLevelMap": {"off": null, "minimal": null}` on the model makes ta send `low` instead. All three fixed in the local models.json files (Mac, x670).

### x670 (Windows), every provider in its models.json alone (0.9.22)

| provider | result |
|---|---|
| litellm, bifrost, tgr | default `main`, tools ok, image ok, thinking off/high ok |
| gemini-studio | default `gemini-4-hydrogen`, tools ok, image ok |
| openrouter, synthetic, nanogpt, ollama-cloud, opencode-go | keys are `$NAME` env references; the variables are not set on x670. Showed ta sent `$NAME` literally (401); fixed in 0.9.23 |
| minimax | no apiKey in the entry (x670 signs in instead) |
| kimi-coder | entry has only `modelOverrides` (needs pi's kimi extension), correctly rejected: no baseUrl |
| dashscope / apiclaw | 403 / 429 quota |
| ds4-macstudio | server not reachable from x670 at test time |
