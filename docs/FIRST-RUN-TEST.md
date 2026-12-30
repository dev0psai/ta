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
