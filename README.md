# tim-agent

`ta` is a coding agent for the terminal, built on pi's MIT-licensed core packages
(`@earendil-works/pi-agent-core`, `pi-ai`, `pi-schema`, `pi-tui`, `pi-codemode`) without pi's
app layer: no partner promotions, no telemetry. It reads and writes pi's session format, so pi
and ta can open each other's sessions.

```bash
brew install dev0psai/tim-agent/tim-agent     # macOS / Linux
tim-agent auth login                          # sign in to a model provider
ta                                            # start (full-screen UI)
```

## What it does

- **Full-screen UI** (default, as in pi; `--tui-mode regular` for a plain line UI): scrollable
  transcript, mouse wheel, search (Ctrl+Shift+F), jump to latest (Ctrl+End), copy on select.
- **Any pi-ai provider**: `/login` (or `tim-agent auth login <provider>`) signs in to
  Anthropic, OpenAI Codex, GitHub Copilot, xAI, Google and the rest, and stores the credential
  in pi's `auth.json` (same lock as pi, so both share it). Custom providers come from
  `~/.pi/agent/models.json`, as in pi.
- **Small requests**: four core tools (`bash`, `read`, `edit`, `write`) and a short system
  prompt; the first request is a few KB, and long sessions are compacted.
- **pi-format sessions** (v3 JSONL under `~/.pi/agent/sessions`): resume pi sessions with
  their compaction, context edits and custom messages; pi opens ta's.
- **pi extensions and packages** load as they do in pi (see Plugins), plus MCP servers and
  pi's codemode (`--tools +codemode`: scripts in pi's QuickJS sandbox that call the tools).
- **Loop guard**: a model repeating the same call, or producing output that adds nothing new,
  is told to stop and then stopped, instead of running until the context fills.
- **Images** in and out (paste, read, tool results), drawn in terminals that support it.
- **Self-update**: `tim-agent update` or `/update` installs the new release and reopens the
  session (Homebrew, npm or the Windows installer).
- **Risk gate (opt-in)**: off by default, like pi. With `TIM_AGENT_CONFIRM=1`, destructive
  bash commands (recursive delete of broad paths, force push, `sudo`, service stops,
  `curl | sh`…) ask first interactively and are refused headless unless `--yes`. It catches
  accidents; it is not a sandbox.
- **Optional integrations**: a LiteLLM router (models by alias, web search/fetch tools),
  Hindsight long-term memory, local whisper.cpp transcription, and status for terminal session
  managers (tsm, herdr). All are off unless configured.

## Use

```bash
tim-agent                           # full-screen UI
tim-agent -p "fix the failing test" # headless; progress on stderr, answer on stdout
git diff | tim-agent -p -           # task from stdin
tim-agent --session 01a2663c        # resume (full id or 8+ char prefix), pi sessions too
tim-agent -m anthropic/claude-opus-5-5 -t medium -n "auth refactor"
```

In the UI: `/model`, `/login`, `/session`, `/name`, `/compact`, `/update`, `/version`,
`/quit` and more (`/` lists them). Ctrl-C during a run aborts the run; at the prompt it exits.

Environment: `TIM_AGENT_HINDSIGHT=0` disables memory, `TIM_AGENT_PROGRAM_STATUS=1|0`
forces OSC 7501 status on/off, `TIM_AGENT_PI_DIR` points at another agent directory,
`TIM_AGENT_API_KEY` overrides the key, `TIM_AGENT_DEBUG=1` logs Hindsight calls.

## Install

```bash
brew install dev0psai/tim-agent/tim-agent     # macOS / Linux (Homebrew tap)
```

Windows: `tim-agent-X.Y.Z-setup.exe` from https://github.com/dev0psai/homebrew-tim-agent/releases
(needs Node.js 22+ from the official installer); `winget install tim-agent` once the package is
listed. Updates: `tim-agent update`, or `/update` in a session.

## First run

1. Install (above). Needs Node 22 or newer; on Windows install the Node MSI so `node.exe` and
   npm sit in `C:\Program Files\nodejs` (ta's update finds npm there).
2. Sign in to a provider you have. These are pi-ai's providers, and the credential goes into
   pi's `~/.pi/agent/auth.json` (ta and pi share it, so a machine already set up for pi needs
   nothing here):

   | you have | command | what happens |
   |---|---|---|
   | Claude Pro/Max | `tim-agent auth login anthropic` | offers browser login or copy-the-code login (headless) |
   | ChatGPT Plus/Pro (Codex) | `tim-agent auth login openai-codex` | offers browser login or a device code |
   | X / Grok | `tim-agent auth login xai` | prints a device link and code |
   | Gemini | `tim-agent auth login google` | asks for a Gemini API key |
   | GitHub Copilot, others | `tim-agent auth login` | lists every provider |

   The names are the provider ids from `tim-agent auth login` with no argument (`google`, not
   `gemini`). `/login` and `/logout` do the same from inside ta, and `tim-agent auth list`
   shows who is signed in.
3. Start it: `tim-agent` for the full-screen UI, or `tim-agent -p "your prompt"`. Without a
   LiteLLM provider (next section) ta runs on what you signed in to: `/model` lists those
   models, `-m anthropic/claude-opus-5-5` picks one, and the LiteLLM-backed tools
   (`web_search`, `web_fetch`) are left out because they go through the router.

### With a LiteLLM router (optional)

With a `litellm` provider in `~/.pi/agent/models.json`, ta uses its model aliases by bare
name (`-m main`), and its web tools go through that router's search endpoints:

```json
{
  "providers": {
    "litellm": {
      "baseUrl": "http://127.0.0.1:4000/v1",
      "api": "openai-completions",
      "apiKey": "!cat ~/.litellm-key",
      "models": [
        { "id": "main", "name": "main", "contextWindow": 524288, "maxTokens": 65536, "reasoning": true, "input": ["text", "image"] }
      ]
    }
  }
}
```

`apiKey` is a literal, the name of an environment variable, or `!command` whose stdout is the
key (as in pi). Other providers in the same file (`anthropic`, `minimax`, ...) are selectable as
`provider/model`. `TIM_AGENT_MODELS` points ta at a different file.

**Thinking level on self-hosted servers:** pi-ai picks how to send the level from the host name
(deepseek.com, z.ai, …). Any other OpenAI-compatible server gets `reasoning_effort` only, and
nothing at all when `compat.supportsReasoningEffort` is `false`, so `--thinking off` and
`/thinking` would silently do nothing. ta warns once per model when that happens, and
`--list-models` marks such models. Set `compat.thinkingFormat` for them: `"qwen"`
(`enable_thinking`, vLLM / llama.cpp / mlx-serve / SGLang), `"qwen-chat-template"`
(`chat_template_kwargs.enable_thinking`), or allow `reasoning_effort`.

**Platforms:** developed on macOS and Windows; Linux works (install, sign-in, the UI,
self-update) but gets less day-to-day use.

## Rules files

tim-agent follows every rules file pi loads, plus its own:

- `~/.pi/agent/AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md` (first found), pi's global rules.
- `~/.config/tim-agent/AGENTS.md` (`TIM_AGENT_AGENTS_MD` overrides the path), tim-agent's global rules. Loaded together with pi's, no longer instead of it.
- `.pi/APPEND_SYSTEM.md` in the working directory, else `~/.pi/agent/APPEND_SYSTEM.md`.
- One file per directory from `/` down to the working directory, with the same `AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md` order.

The same file is never loaded twice. A resumed session (including a pi session) gets every rules file that is new or changed since its prompt was built, as one system update written to the session, so the current rules always apply. `TIM_AGENT_RULES_REFRESH=0` turns that off.

## Risky commands

Commands run without a Yes/No prompt, as in pi. `TIM_AGENT_CONFIRM=1` turns on a check for a short list of destructive patterns (`sudo`, `rm -rf` on broad paths, force push, `git reset --hard`, stopping services, reboot, piping a download into a shell, …): the full-screen UI asks first, and headless runs refuse them unless `-y` is given.

## One writer per session

tim-agent locks a session it opens (`<session>.lock`), and refuses a session that another tim-agent holds. pi takes no lock, so before opening a session tim-agent also asks herdr which session files pi panes have open, and refuses those too ("open in pi (herdr pane …)"). Quit pi there first, or open a copy. `TIM_AGENT_FORCE=1` overrides both checks. pi outside herdr is not detected.

Bash tool commands run without `HERDR_PANE_ID` (it is passed as `HERDR_TOOL_PANE_ID`), so a program a tool call starts, such as a test harness or another agent, cannot report into the agent's own pane and change its status or session label.

## Compaction

Same rules and file format as pi, so either harness can resume a session the other compacted.

- **Auto:** when `context > contextWindow - reserveTokens`. Checked before each prompt and between tool turns inside a run.
- **Overflow:** if the provider rejects a request as too long, the failed attempt is omitted (`context_edit`), the session is compacted once, and the run retries.
- **Manual:** `/compact [focus]` in interactive mode, or `tim-agent --session <id> --compact [-p "<focus>"]`. `/context` shows current usage and the threshold.
- **Cut:** keeps about `keepRecentTokens` of recent messages and never splits a tool call from its result. Older messages are summarized in pi's structured format; a later compaction updates the previous summary. Read and modified file lists accumulate across compactions.
- **Settings:** read from pi's `settings.json`: `compaction.enabled`, `reserveTokens` (16384), `keepRecentTokens` (20000), and per-model `modelOverrides` keyed `litellm/<id>` or `<id>`. Environment overrides: `TIM_AGENT_COMPACTION=0`, `TIM_AGENT_RESERVE_TOKENS`, `TIM_AGENT_KEEP_RECENT_TOKENS`.
- If summarization fails, nothing is written and the run continues.

## Full-screen UI

On a terminal, `tim-agent` opens a pi-tui interface; pipes, and `TIM_AGENT_UI=plain`, keep the line mode.

- **Screen:** answers render as markdown, each tool call gets one dim line, and a spinner shows while it works.
- **Footer:** model, thinking level, context use, queued messages, and status lines from plugins (for example a pi quota extension).
- **Typing while it works:** Enter steers (delivered after the current tool batch); Alt+Enter (or Ctrl+Q) queues a follow-up for after the run.
- **Keys:** Esc aborts the run and clears the queue. Ctrl+C clears the editor, interrupts a run, and quits when pressed twice. Ctrl+D on an empty editor quits. Shift+Tab cycles the thinking level through the levels the model supports (as pi).
- **Keys (more):** Ctrl+P / Shift+Ctrl+P cycle models (the `/scoped-models` set, else all), Ctrl+L opens the model picker. Ctrl+G edits the prompt in `$VISUAL`/`$EDITOR`. Ctrl+V pastes a clipboard image (sent with the next message). Alt+Up takes queued messages back into the editor. Ctrl+O expands/folds all tool output, Ctrl+T hides the thinking indicator. Esc twice on an empty editor opens `/tree`. `/hotkeys` lists every key.
- **Attachments:** `@path` in a message attaches the file: text is inlined, images are sent as images (`@"name with spaces.png"` works). Words like `@someone` that are not files stay as written.
- **Pictures in the transcript:** shown up to 40 × 15 cells (aspect kept). Change with `"terminal": { "imageWidthCells": 60, "imageHeightCells": 30 }` in settings, or `"showImages": false` for a text marker.
- **Startup flags (as pi):** `tim-agent [@files...] [messages...]` sends them first; `-c/--continue` reopens this folder's latest session; `-r/--resume` opens the picker; `--fork <id>` copies a session here and continues it; `--no-session` writes nothing; `--tools read,bash` / `--exclude-tools 'web_*'` (pi's syntax: plain names replace the set, `+name`/`-name` adjust it); `--append-system-prompt <text|file>`; `--no-mcp`, `--no-extensions`, `--no-skills`, `--no-context-files`; `--list-models [search]`.
- **All providers:** every provider in `~/.pi/agent/models.json` with an API tim-agent speaks (`openai-completions`, `anthropic-messages`, `google-generative-ai`) is selectable, as `provider/model` (litellm models keep their bare names): `/model` (type to filter), `/scoped-models`, Ctrl+P, `-m minimax/MiniMax-M3`, rpc `set_model`. API keys (`!command`, env var name or literal) are resolved the first time a provider is used. The session records the provider, so resume continues on it, and pi's `defaultProvider`/`defaultModel` are honoured. `--list-models` shows everything and which providers were skipped.
- **Machine modes (as pi):** `--mode json "task"` prints the session header and every event as JSON lines, then exits. `--mode rpc` reads commands from stdin and writes `{type:"response"}` records and events to stdout, one JSON object per line (LF only): `prompt` (with `streamingBehavior` steer/followUp while busy), `steer`, `follow_up`, `abort`, `clear_queue`, `new_session`, `get_state`, `get_messages`, `get_entries`, `set_model`, `cycle_model`, `get_available_models`, `set_thinking_level`, `cycle_thinking_level`, `set_steering_mode`, `set_follow_up_mode`, `compact`, `get_session_stats`, `get_last_assistant_text`, `set_session_name`, `get_commands`, `export_html`. Closing stdin finishes the running prompt and exits.
- **Settings (`/settings`):** steering and follow-up mode (one at a time or all), per-model thinking level (`modelThinkingLevels`, also read from pi's settings), progress in the terminal tab (OSC 9;4), branch summary on `/tree`.
- **Commands** (pi's set, plus a few of tim-agent's own). Type `/` to see them all; Tab completes commands and paths.

| Command | What it does |
|---|---|
| `/model [alias]` | switch model; without an alias a picker, and a list appears while typing |
| `/thinking <lvl>` | thinking level (Shift+Tab cycles) |
| `/scoped-models` | pick the models Ctrl+P cycles through (Enter toggles, Esc saves) |
| `/settings` | theme, default model and thinking, update check |
| `/new` | start a new session |
| `/resume [all\|id]` | picker of this folder's sessions (`all`: every folder); type to filter |
| `/tree` | move to another point of this session: a user message goes back to the editor and the next send starts a new branch; old branches stay in the file. Leaving a branch offers a summary of it (pi's `branch_summary`, so the next turn knows what happened there; `/settings` → branch summary turns the question off). Shift+L labels an entry; Ctrl+U shows only your messages, Ctrl+L only labeled entries, Ctrl+A everything including tool results, Ctrl+D the default view |
| `/fork` | new session from an earlier user message (the copy ends just before it; its text goes to the editor) |
| `/clone` | copy this session into a new one at the same position |
| `/import <path>` | open a session file (.jsonl) |
| `/name [name]` | set the session name, or show it |
| `/session`, `/context`, `/compact [focus]` | session file, context use, compact now |
| `/copy` | copy the last answer (pbcopy / wl-copy / xclip / clip, else OSC 52) |
| `/export [path]` | save the active branch as HTML (default `./tim-agent-<id>.html`) or the raw `.jsonl` |
| `/share` | upload the HTML as a secret GitHub gist (needs `gh`) |
| `/bug [text]` | open a public GitHub issue with your text, the version and platform; shows it and asks first (needs `gh`) |
| `/reload` | re-read rules files (changed ones are added as a system update), skills, templates, plugins, MCP servers |
| `/mcp [on\|off\|reconnect <name>]` | MCP servers from pi's `mcp.json`: status, turn off/on (saved for tim-agent only), reconnect |
| `/trust [off]` | load this folder's `.pi/prompts` and `.pi/mcp.json` |
| `/login`, `/logout` | sign in to / out of a provider (pi-ai's providers, stored in pi's `auth.json`; `litellm` keeps ta's own key in `~/.config/tim-agent/auth.json`, mode 600) |
| `/litellm` | models the LiteLLM proxy serves (`/v1/models`) |
| `/plugins [on\|off <name>]` | pi plugins |
| `/changelog`, `/version`, `/hotkeys` | release notes, version + update check, keys |
| `/<template> [args]` | pi prompt templates from `~/.pi/agent/prompts/*.md` (and `.pi/prompts` in trusted folders), with pi's `$1`, `$@`, `${1:-default}` substitutions |
| `/skill:<name>` | run a skill |
| `/quit` | exit |

**pi extensions:** besides tools and commands, plugins get pi's run events (`turn_end` / `agent_before_settle` with context edits and continue, `agent_settled`, `model_select`), model and thinking switching, the model registry, `sendUserMessage`, editor text, key listeners, shortcuts and widgets. So extensions that switch models on a refusal, add dictation (`voice-input.ts`, shipped in `voice/`) or refresh the model list work as in pi. Turn them on with `/plugins on <name>`.

**Loop guard:** a tool call repeated with identical arguments is blocked from its second run (the model is told to change approach), and a call straight after a block stops the run; outputs that keep adding nothing new get a warning and then stop the run; a request stops at 200 tool calls. `TIM_AGENT_MAX_REPEATS`, `TIM_AGENT_MAX_STALE`, `TIM_AGENT_MAX_TOOL_CALLS` change the limits (0 = off).

**Edit tool:** like pi's, one call can carry several disjoint replacements (`edits[]`); the single `old_text`/`new_text` form still works.

**MCP:** stdio and streamable-HTTP servers from `~/.pi/agent/mcp.json` connect in the background at start; their tools reach the model directly as `mcp__<server>__<tool>`. HTTP servers without an `Authorization` header can sign in with OAuth: `/mcp` shows 🔒 when a server needs it, `/mcp login <name>` opens the browser (discovery, dynamic client registration or `oauth.clientId`, PKCE; over SSH paste the redirected URL), tokens go to `~/.config/tim-agent/mcp-auth.json` (mode 600, never pi's file) and refresh on their own; `/mcp logout <name>` deletes them. `TIM_AGENT_MCP=0` turns MCP off.

**Settings file:** `~/.config/tim-agent/settings.json` (written by `/settings`, `/scoped-models`, `/trust`, `/mcp off`). Environment variables win over it.
- **Risky commands:** no prompt by default. With `TIM_AGENT_CONFIRM=1`, a y/n dialog that defaults to No.

## herdr

Inside a herdr pane (`HERDR_ENV=1`), tim-agent reports to the herdr socket the way pi's `herdr-agent-state` extension does. herdr 0.9 ignores OSC 7501, so these socket reports are how it gets status.

- **Status:** `idle` → `working` → `done`, or `blocked` for a risky-command prompt (only with `TIM_AGENT_CONFIRM=1`).
- **Resume:** reports the session path and `resume_argv` = `tim-agent --session <id>`, so herdr brings the session back after a server restart. herdr requires a plain command name there, not a path.
- **Quit:** `/quit` releases the pane, so herdr won't resume it. Ctrl+C twice keeps the resume entry.
- `TIM_AGENT_HERDR=0` turns this off.

## pi parity

- **Tools:** `web_search` / `web_fetch` (LiteLLM search proxy, then a direct fetch); `hindsight_recall` / `_retain` / `_reflect`; `transcribe_audio` (local whisper.cpp: pi's `pi-dictate` script, else the bundled `voice/ta-dictate`). Each is added only when its backend exists on the host. `TIM_AGENT_TOOLS=core` keeps just the four core tools.
- **Skills:** found where pi finds them: `~/.pi/agent/skills`, `~/.agents/skills`, pi packages, and project `.pi/skills` / `.agents/skills`. They are advertised in the system prompt; `/skill:name args` forces one.
- **Defaults:** pi's `defaultModel` (litellm provider) and `defaultThinkingLevel` from `settings.json`.
- **One writer per session:** `<session>.jsonl.lock`. Resuming a session that another live process holds is refused (`TIM_AGENT_FORCE=1` overrides).
- **herdr:** the session id is also reported as pane metadata tokens (`session`, `session_file`). herdr stores `agent_session` only for its built-in agents; other tools can read the tokens.

## Plugins (pi extensions and packages)

tim-agent hosts pi plugins unchanged, using the part of pi's extension API that they rely on: events (`session_start`, `input`, `before_agent_start`, `agent_end`, `session_shutdown`), `registerTool`, `registerCommand`, `sendMessage`, footer status, and select/input/confirm dialogs. pi's package names (`@mariozechner/*`, `@sinclair/typebox`) are mapped to tim-agent's copies.

- **What loads:** `~/.config/tim-agent/plugins.json` → `{"plugins": ["my-extension.ts", "npm:pi-hindsight"]}`. Names resolve against `~/.pi/agent/extensions`; `npm:<pkg>` resolves against pi's package directory. With no file, `ai-quota-status.ts` and `voice-input.ts` load if they exist there. `TIM_AGENT_PLUGINS` (comma list, `""` = none) overrides the file.
- **`/plugins`:** lists what is available and on; `/plugins on|off <name>` edits the file and takes effect in the next session.
- **Hindsight is a plugin:** with `npm:pi-hindsight` on, recall, retain, the `hindsight_*` tools, `/hindsight`, footer status and package skills all come from your pi package, including local patches. Recall is stored as a `custom_message`, so pi reads it back the same way. When the plugin is off, a small built-in fallback is used if `~/.hindsight/config` exists; `TIM_AGENT_HINDSIGHT=0` turns that off too.
- **Packages (as `pi install`):** `tim-agent install npm:<pkg>[@ver]`, `git:<host/path>[@ref]` or a URL, or a local path; `tim-agent remove <source>`; `tim-agent list`. npm and git packages go into `~/.config/tim-agent/packages` (pi's install is not touched) and are enabled in plugins.json as `pkg:<name>`; local paths load in place. Extensions and skills are found as pi finds them (the `pi` manifest in package.json, else `extensions/` and `skills/`).
- A plugin that needs pi API tim-agent lacks (for example voice-input's editor hooks) fails to load. It is skipped and shown as "failed to load" in `/plugins`.

## Colours

tim-agent has its own look by default (theme `tim`): a teal/amber palette, `❯` before your messages, and tool calls as one status line (`●` running/ok, `✗` error, with the time) with the output on a `│` rail, no filled boxes. `TIM_AGENT_THEME=pi` switches to pi's look and colour theme: the theme named in pi's `settings.json` (`theme`, `dark` by default, `dark/light` = auto), loaded from `~/.pi/agent/themes/<name>.json` or pi's built-in theme files. `TIM_AGENT_THEME=<name>` loads that pi theme file directly. Colours go through pi-tui's converter, so truecolor and 256-colour terminals both work. Plugins get the active theme through `ctx.ui.theme`. Hosts without pi fall back to a bundled copy of pi's dark theme.

### Update check

On start (and hourly while running) tim-agent checks GitHub for a newer release. If one exists it prints one line with the install command and shows `↑ x.y.z` in the footer; each version is announced once per process. It reads the public release list (or, for a private fork, uses `gh` or `GH_TOKEN`/`GITHUB_TOKEN`); when GitHub cannot be reached it stays silent. The answer is cached for an hour in `~/.cache/tim-agent/update.json`, shared by all tabs. Headless `-p` runs never print it. `TIM_AGENT_UPDATE_CHECK=0` turns it off.

## Development

```bash
npm ci
npm run check                # typecheck, build, test, smoke
```

Releases: bump `package.json` "version", commit, push tag `vX.Y.Z`. The release workflow tests on
Linux and Windows, builds the Windows installer, runs the security gate on the tarball (package
contents, gitleaks, `npm audit`, registry signatures, OSV) and publishes the tarball, the
installer and the Homebrew formula. See `packaging/README.md`.

## License

MIT. Built on pi's MIT-licensed packages by Earendil Works.

