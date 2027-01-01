<img src="packaging/img/ta-icon.png" width="80" align="right" alt="ta icon">

# ta

`ta` is a coding agent for the terminal. It keeps requests small (four core tools, a short system
prompt, compaction for long sessions), works with any model provider, and stops models that loop.

```bash
brew install dev0psai/ta/ta                   # macOS / Linux
ta auth login                                 # sign in to a model provider
ta                                            # start (full-screen UI)
```

![ta fixing a bug in a small repo: it reads the files, edits math.js and runs the test](docs/demo.gif)

## What it does

- **Full-screen UI** (default; `--tui-mode regular` for a plain line UI): scrollable transcript,
  mouse wheel, search (Ctrl+Shift+F), jump to latest (Ctrl+End), copy on select.
- **Any provider**: `/login` (or `ta auth login <provider>`) signs in to Anthropic, OpenAI Codex,
  GitHub Copilot, xAI, Google and others, and stores the credential in `auth.json` in the data
  folder. Custom providers (OpenAI-compatible servers, a LiteLLM router, llama.cpp) come from
  `models.json`.
- **Small requests**: four core tools (`bash`, `read`, `edit`, `write`) and a short system
  prompt; the first request is a few KB, and long sessions are compacted.
- **Sessions** are v3 JSONL files: resumable with their compaction, context edits and custom
  messages, and readable by other tools that use the same format.
- **Extensions and packages** (see Extensions), MCP servers, and codemode (`--tools +codemode`:
  scripts in a QuickJS sandbox that call the tools).
- **Loop guard**: a model repeating the same call, or producing output that adds nothing new,
  is told to stop and then stopped, instead of running until the context fills.
- **Images** in and out (paste, read, tool results), drawn in terminals that support it.
- **Self-update**: `ta update` or `/update` installs the new release and reopens the session
  (Homebrew, npm or the Windows installer).
- **Risk gate (opt-in)**: off by default. With `TA_CONFIRM=1`, destructive bash commands
  (recursive delete of broad paths, force push, `sudo`, service stops, `curl | sh`…) ask first
  interactively and are refused headless unless `--yes`. It catches accidents; it is not a sandbox.
- **Optional integrations**: a LiteLLM router (models by alias, web search/fetch tools),
  Hindsight long-term memory, and status for terminal session managers (tsm, herdr). All are off
  unless configured.

## A session

```text
 ❯ fix the bug in math.ts and run node test.ts
 Fixing the math bug and running the tests — first inspecting the repo.
 ● bash ls -la; cat math.ts test.ts ...
 │ export function add(a: number, b: number) {
 │   return a - b;
 │ }
 │ if (add(2, 3) !== 5) throw new Error("add is wrong");
 ● edit /tmp/demo/math.ts · 0.0s
 │ -  return a - b;
 │ +  return a + b;
 ● bash node test.ts · 0.2s
 │ ok
 Fixed math.ts: add was returning a - b, changed to a + b. Verified: node test.ts → ok
```

Releases and their notes: https://github.com/dev0psai/ta/releases

## Compared with pi

ta keeps pi's terminal-agent model, so sessions, extensions and scripts move between the two. What
lines up and what ta skips:

| | pi 1.10 | ta |
|---|---|---|
| CLI flags (`--print`, `--session`, `--provider`, `--thinking`, `--tools`, `--export`, `--list-models`, …) | — | same set |
| Slash commands (`/model`, `/thinking`, `/compact`, `/tree`, `/fork`, `/plugins`, …) | — | same set |
| Session files (v3 JSONL), `models.json`, `settings.json`, `mcp.json`, `auth.json` | shared format | shared format |
| Extension packages (`install`, `remove`, `list`; extensions, skills, prompts, themes) | `pi install …` | `ta install …` |
| Extension API (events, tools, commands, shortcuts, `ctx.ui`, custom editors, provider hooks) | — | everything except the `context_with_system` event |
| Themes, MCP servers, codemode (QuickJS sandbox), images | yes | yes |
| Self-update (`update` / `/update`) | `pi update` (package it was installed with) | `ta update` drives Homebrew / npm / the Windows installer itself and reopens the tab |
| Compaction (`compaction`, `reserveTokens`, `keepRecentTokens` in settings) | same settings | same settings |
| Risk gate for destructive commands | extension examples (`ctx.ui.confirm`) | built in, opt-in (`TA_CONFIRM=1`), no prompts by default |

### What ta deliberately does differently

- **Smaller requests.** Four core tools, a short system prompt (a few KB on the first request), so
  cheap lanes stay cheap and long sessions compact later.
- **Loop guard.** A repeated identical tool call or output that adds nothing new is blocked (and
  after one warning the run stops) instead of filling the context window.
- **No Yes/No prompts by default.** The agent does not stop to ask, and the built-in risk gate for
  destructive bash commands is opt-in (`TA_CONFIRM=1`), so headless and scripted runs never hang on
  a dialog.
- **Local model routing first.** Aliases and fallbacks live in a LiteLLM router or llama.cpp; ta
  talks to it with `models.json`, and warns when a model's thinking level never reaches the server.
- **Works with terminal session managers.** `tsm` and `herdr` show pane state (OSC 7501) and can
  resume a session in a new pane.
- **One writer per session.** A session file open in another ta/pi process is refused instead of
  being written twice.

## Data folder

ta keeps models, settings, sessions, skills, extensions, themes, prompts, MCP servers and logins in
one data folder: `TA_AGENT_DIR` if set (or `--agent-dir`), else `~/.pi/agent` when it exists (a
setup that already has that folder keeps it, shared with other tools that use the same layout),
else `~/.config/ta/agent`. A project can add its own `.ta/` folder (`.pi/` is also read): settings,
prompts, skills, `mcp.json`, `SYSTEM.md`, `APPEND_SYSTEM.md`, loaded once the folder is trusted
(`/trust`). ta's own settings live in `~/.config/ta`.

## Use

```bash
ta                           # full-screen UI
ta -p "fix the failing test" # headless; progress on stderr, answer on stdout
git diff | ta -p -           # task from stdin
ta --session 01a2663c        # resume (full id or 8+ char prefix)
ta -m anthropic/claude-opus-5-5 -t medium -n "auth refactor"
```

In the UI: `/model`, `/login`, `/session`, `/name`, `/compact`, `/update`, `/version`,
`/quit` and more (`/` lists them). Ctrl-C during a run aborts the run; at the prompt it exits.

Environment variables people set (others are named where they apply):

| variable | effect |
|---|---|
| `TA_AGENT_DIR` | data folder (same as `--agent-dir`) |
| `TA_CONFIG_DIR` | ta's own settings folder (default `~/.config/ta`) |
| `TA_SESSION_DIR` | where sessions are stored (same as `--session-dir`) |
| `TA_MODELS` | another `models.json` |
| `TA_API_KEY` | overrides the home provider's key |
| `TA_PLUGINS` | extensions to load (comma list; `""` = none) |
| `TA_SKILLS` | limits which skills are advertised |
| `TA_PROMPT` | an older system prompt: `v1` … `v4` |
| `TA_HINDSIGHT=0` | no long-term memory |
| `TA_MCP=0` | no MCP servers |
| `TA_MCP_WAIT_MS` | how long the first prompt waits for connecting MCP servers (default 10000) |
| `TA_RETRIES` | retries of transient provider errors (default 3) |
| `TA_SUMMARY_TIMEOUT_MS`, `TA_SUMMARY_CHARS` | compaction: time limit per summary request, summary size |
| `TA_CACHE_WARMING` | `off`, `streaming` or `idle`; wins over the `cacheWarming` setting |
| `TA_HISTORY_IMAGES` | how many recent turns redraw pictures on resume (default 1, or `all`) |
| `TA_UPDATE_CHECK=0` | no update check |
| `TA_SELF_UPDATE_COMMAND` | command `ta update` runs instead (Nix, mise, …) |
| `TA_TSM_EVENTS=0` | no event channel to tsm (its phone app) |
| `TA_PROGRAM_STATUS=1\|0` | forces OSC 7501 pane status on or off |
| `TA_DEBUG=1` | more logging on stderr |

## Install

```bash
brew install dev0psai/ta/ta                   # macOS / Linux (Homebrew tap)
```

Update with `ta update` (or `/update`): it keeps the versions running tabs use and removes them once
no tab runs them. A plain `brew upgrade ta` also runs Homebrew's cleanup, which deletes the version
open tabs started from; since 0.9.33 those tabs keep working (model calls) and reopen themselves on
the new version if they need code that is gone. To upgrade with brew by hand without that:
`HOMEBREW_NO_INSTALL_CLEANUP=1 brew upgrade dev0psai/ta/ta`.

Windows: `ta-X.Y.Z-setup.exe` from https://github.com/dev0psai/ta/releases/latest
(needs Node.js 22+ from the official installer); `winget install DevOpsAI.ta` once the package
is accepted into winget. Any OS with Node 22+: `npm install -g` the `ta-X.Y.Z.tgz` from the same
release page. Updates: `ta update`, or `/update` in a session.

## First run

1. Install (above). Needs Node 22 or newer; on Windows install the Node MSI so `node.exe` and
   npm sit in `C:\Program Files\nodejs` (ta's update finds npm there).
2. Sign in to a provider you have. The credential goes into `auth.json` in the data folder:

   | you have | command | what happens |
   |---|---|---|
   | Claude Pro/Max | `ta auth login anthropic` | offers browser login or copy-the-code login (headless) |
   | ChatGPT Plus/Pro (Codex) | `ta auth login openai-codex` | offers browser login or a device code |
   | X / Grok | `ta auth login xai` | prints a device link and code |
   | Gemini | `ta auth login google` | asks for a Gemini API key |
   | GitHub Copilot, others | `ta auth login` | lists every provider |

   For scripts or a secret manager, pipe the key in (it is never echoed or put in shell history):
   `op read op://dev/gemini/key | ta auth login google --key-stdin`.

   The names are the provider ids from `ta auth login` with no argument (`google`, not
   `gemini`). `/login` and `/logout` do the same from inside ta, and `ta auth list`
   shows who is signed in.
3. Start it: `ta` for the full-screen UI, or `ta -p "your prompt"`. Without `-m`, ta starts on
   the provider's usual model (Anthropic: Claude Opus, Google: Gemini, OpenRouter: Kimi K2.7
   Code, …); a `models.json` provider starts on its `main` alias, else the first model listed. Without a
   LiteLLM provider (next section) ta runs on what you signed in to: `/model` lists those
   models, `-m anthropic/claude-opus-5-5` picks one, and the LiteLLM-backed tools
   (`web_search`, `web_fetch`) are left out because they go through the router.

### With a LiteLLM router (optional)

With a `litellm` provider in `models.json`, ta uses its model aliases by bare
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

`apiKey` is a literal, `$NAME` / `${NAME}` for an environment variable, or `!command` whose stdout
is the key. Other providers in the same file (`anthropic`, `minimax`, ...) are selectable as
`provider/model`. `TA_MODELS` points ta at a different file. A file with no `litellm` provider is
fine: its first provider becomes the home provider (bare names), so a single local server or a
single cloud provider is a complete setup.

**Home provider:** bare aliases (`main`) belong to one provider, `litellm` by default; every other
provider keeps its `provider/model` name (`bifrost/main`), and `/model` shows which provider each
entry belongs to. To make another provider the one with bare names, set `TA_HOME_PROVIDER=bifrost`
or `"homeProvider": "bifrost"` in `~/.config/ta/settings.json` (the environment variable wins; a
name that is not in `models.json` falls back to `litellm`).

**Thinking level on self-hosted servers:** the provider library picks how to send the level from the host name
(deepseek.com, z.ai, …). Any other OpenAI-compatible server gets `reasoning_effort` only, and
nothing at all when `compat.supportsReasoningEffort` is `false`, so `--thinking off` and
`/thinking` would silently do nothing. ta warns once per model when that happens, and
`--list-models` marks such models. Set `compat.thinkingFormat` for them: `"qwen"`
(`enable_thinking`, vLLM / llama.cpp / mlx-serve / SGLang), `"qwen-chat-template"`
(`chat_template_kwargs.enable_thinking`), or allow `reasoning_effort`.

**Platforms:** developed on macOS and Windows; Linux works (install, sign-in, the UI,
self-update) but gets less day-to-day use.

## Rules files

ta loads these rules files:

- In the data folder: `AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md` (first found).
- `~/.config/ta/AGENTS.md` (`TA_AGENTS_MD` overrides the path), loaded as well.
- `APPEND_SYSTEM.md` from the project's `.ta/` (or `.pi/`), else from the data folder.
- One file per directory from `/` down to the working directory, with the same `AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md` order.

The same file is never loaded twice. A resumed session gets every rules file that is new or changed since its prompt was built, as one system update written to the session, so the current rules always apply. `TA_RULES_REFRESH=0` turns that off.

## Risky commands

Commands run without a Yes/No prompt. `TA_CONFIRM=1` turns on a check for a short list of destructive patterns (`sudo`, `rm -rf` on broad paths, force push, `git reset --hard`, stopping services, reboot, piping a download into a shell, …): the full-screen UI asks first, and headless runs refuse them unless `-y` is given.

## One writer per session

ta locks a session it opens (`<session>.lock`), and refuses a session that another ta holds. Other agents may take no lock, so before opening a session ta also asks herdr which session files other agents' panes have open, and refuses those too ("open in another agent (herdr pane …)"). Quit it there first, or open a copy. `TA_FORCE=1` overrides both checks. Agents outside herdr are not detected.

Bash tool commands run without `HERDR_PANE_ID` (it is passed as `HERDR_TOOL_PANE_ID`), so a program a tool call starts, such as a test harness or another agent, cannot report into the agent's own pane and change its status or session label.

## Compaction

Compaction entries use the standard session format, so other tools that read it can resume a compacted session.

- **Auto:** when `context > contextWindow - reserveTokens`. Checked before each prompt and between tool turns inside a run.
- **Overflow:** if the provider rejects a request as too long, the failed attempt is omitted (`context_edit`), the session is compacted once, and the run retries.
- **Manual:** `/compact [focus]` in interactive mode, or `ta --session <id> --compact [-p "<focus>"]`. `/context` shows current usage and the threshold.
- **Cut:** keeps about `keepRecentTokens` of recent messages and never splits a tool call from its result. Older messages are summarized in a structured format; a later compaction updates the previous summary. Read and modified file lists accumulate across compactions.
- **Settings:** read from `settings.json` in the data folder: `compaction.enabled`, `reserveTokens` (16384), `keepRecentTokens` (20000), and per-model `modelOverrides` keyed `litellm/<id>` or `<id>`. Environment overrides: `TA_COMPACTION=0`, `TA_RESERVE_TOKENS`, `TA_KEEP_RECENT_TOKENS`.
- If summarization fails, nothing is written and the run continues.

## Full-screen UI

On a terminal, `ta` opens its full-screen interface; pipes, and `TA_UI=plain`, keep the line mode.

- **Screen:** answers render as markdown, each tool call gets one dim line, and a spinner shows while it works.
- **Footer:** model, thinking level, context use, queued messages, and status lines from extensions (for example a quota extension).
- **Typing while it works:** Enter steers (delivered after the current tool batch); Alt+Enter (or Ctrl+Q) queues a follow-up for after the run.
- **Keys:** Esc aborts the run and clears the queue. Ctrl+C clears the editor, interrupts a run, and quits when pressed twice. Ctrl+D on an empty editor quits. Shift+Tab cycles the thinking level through the levels the model supports.
- **Keys (more):** Ctrl+P / Shift+Ctrl+P cycle models (the `/scoped-models` set, else all), Ctrl+L opens the model picker. Ctrl+G edits the prompt in `$VISUAL`/`$EDITOR`. Ctrl+V pastes a clipboard image: it is shown at once and goes with the next message, or alone with Enter on an empty editor. Alt+Up takes queued messages back into the editor. Ctrl+O expands/folds all tool output, Ctrl+T hides the thinking indicator. Esc twice on an empty editor opens `/tree`. `/hotkeys` lists every key.
- **Attachments:** `@path` in a message attaches the file: text is inlined, images are sent as images (`@"name with spaces.png"` works). Words like `@someone` that are not files stay as written.
- **Pictures in the transcript:** shown up to 40 × 15 cells (aspect kept). Change with `"terminal": { "imageWidthCells": 60, "imageHeightCells": 30 }` in settings, or `"showImages": false` for a text marker.
- **Startup flags:** `ta [@files...] [messages...]` sends them first; `-c/--continue` reopens this folder's latest session; `-r/--resume` opens the picker; `--fork <id>` copies a session here and continues it; `--no-session` writes nothing; `--tools read,bash` / `--exclude-tools 'web_*'` (plain names replace the set, `+name`/`-name` adjust it); `--append-system-prompt <text|file>`; `--no-mcp`, `--no-extensions`, `--no-skills`, `--no-context-files`; `--list-models [search]`.
- **All providers:** every provider in `models.json` with an API ta speaks (`openai-completions`, `anthropic-messages`, `google-generative-ai`) is selectable, as `provider/model` (litellm models keep their bare names): `/model` (type to filter), `/scoped-models`, Ctrl+P, `-m minimax/MiniMax-M3`, rpc `set_model`. API keys (`!command`, `$NAME` or literal) are resolved the first time a provider is used. The session records the provider, so resume continues on it, and `defaultProvider`/`defaultModel` from settings.json are honoured. `--list-models` shows everything and which providers were skipped.
- **Machine modes:** `--mode json "task"` prints the session header and every event as JSON lines, then exits. `--mode rpc` reads commands from stdin and writes `{type:"response"}` records and events to stdout, one JSON object per line (LF only): `prompt` (with `streamingBehavior` steer/followUp while busy), `steer`, `follow_up`, `abort`, `clear_queue`, `new_session`, `get_state`, `get_messages`, `get_entries`, `set_model`, `cycle_model`, `get_available_models`, `set_thinking_level`, `cycle_thinking_level`, `get_available_thinking_levels`, `set_steering_mode`, `set_follow_up_mode`, `compact`, `set_auto_compaction`, `set_auto_retry`, `abort_retry`, `bash`, `abort_bash`, `switch_session`, `fork`, `clone`, `get_fork_messages`, `get_tree`, `get_session_stats`, `get_last_assistant_text`, `set_session_name`, `get_commands`, `export_html`. Closing stdin finishes the running prompt and exits.
- **Settings (`/settings`):** steering and follow-up mode (one at a time or all), per-model thinking level (`modelThinkingLevels`, also read from the data folder's `settings.json`), progress in the terminal tab (OSC 9;4), branch summary on `/tree`.
- **Commands**. Type `/` to see them all; Tab completes commands and paths.

| Command | What it does |
|---|---|
| `/model [alias]` | switch model; without an alias a picker, and a list appears while typing |
| `/thinking <lvl>` | thinking level (Shift+Tab cycles) |
| `/scoped-models` | pick the models Ctrl+P cycles through (Enter toggles, Esc saves) |
| `/settings` | theme, default model and thinking, update check |
| `/new` | start a new session |
| `/resume [all\|id]` | picker of this folder's sessions (`all`: every folder); type to filter |
| `/tree` | move to another point of this session: a user message goes back to the editor and the next send starts a new branch; old branches stay in the file. Leaving a branch offers a summary of it (a `branch_summary` entry, so the next turn knows what happened there; `/settings` → branch summary turns the question off). Shift+L labels an entry; Ctrl+U shows only your messages, Ctrl+L only labeled entries, Ctrl+A everything including tool results, Ctrl+D the default view |
| `/fork` | new session from an earlier user message (the copy ends just before it; its text goes to the editor) |
| `/clone` | copy this session into a new one at the same position |
| `/import <path>` | open a session file (.jsonl) |
| `/name [name]` | set the session name, or show it |
| `/session`, `/context`, `/compact [focus]` | session file, context use, compact now |
| `/copy` | copy the last answer (pbcopy / wl-copy / xclip / clip, else OSC 52) |
| `/export [path]` | save the active branch as HTML (default `./ta-<id>.html`) or the raw `.jsonl` |
| `/share` | upload the HTML as a secret GitHub gist (needs `gh`) |
| `/bug [text]` | a bug report as a public GitHub issue (needs `gh`), or a saved file without it: your text plus version, platform, model, plugins, the last error and the last messages, all redacted; shows the report and asks before posting. ta suggests `/bug` once when an error looks like a ta bug (5xx, missing module, TypeError, anything unrecognised) |
| `/reload` | re-read rules files (changed ones are added as a system update), skills, templates, plugins, MCP servers |
| `/mcp [on\|off\|reconnect\|login\|logout <name>]` | MCP servers from `mcp.json`: status and exposure, turn off/on (saved for ta only), reconnect, sign in |
| `/llama` | llama.cpp router: load or unload models (after `/login llama.cpp`) |
| `/trust [off]` | load this folder's `.ta/` (or `.pi/`) prompts and `mcp.json` |
| `/login`, `/logout` | sign in to / out of a provider (stored in the data folder's `auth.json`; `litellm` keeps ta's own key in `~/.config/ta/auth.json`, mode 600) |
| `/litellm` | models the LiteLLM proxy serves (`/v1/models`) |
| `/plugins [on\|off <name>]` | extensions |
| `/changelog`, `/version`, `/hotkeys` | release notes, version + update check, keys |
| `/<template> [args]` | prompt templates from the data folder's `prompts/*.md` (and the project's `.ta/prompts` in trusted folders), with `$1`, `$@`, `${1:-default}` substitutions |
| `/skill:<name>` | run a skill |
| `/quit` | exit |

**Extensions:** besides tools and commands, extensions get the run events (`turn_end` / `agent_before_settle` with context edits and continue, `agent_settled`, `model_select`), model and thinking switching, the model registry, `sendUserMessage`, editor text, key listeners, shortcuts and widgets. So extensions that switch models on a refusal or refresh the model list work. Turn them on with `/plugins on <name>`.

**Loop guard:** a tool call repeated with identical arguments is blocked from its second run (the model is told to change approach), and a call straight after a block stops the run; outputs that keep adding nothing new get a warning and then stop the run; a request stops at 200 tool calls. `TA_MAX_REPEATS`, `TA_MAX_STALE`, `TA_MAX_TOOL_CALLS` change the limits (0 = off).

**Edit tool:** one call can carry several disjoint replacements (`edits[]`); the single `old_text`/`new_text` form still works.

**MCP:** stdio and streamable-HTTP servers from `mcp.json` (data folder, plus the trusted project's) connect in the background at start; their tools are named `mcp__<server>__<tool>`. As in pi, a server's `exposure` decides how the model reaches them: `codemode` (default: called from codemode scripts, not declared, so requests stay small), `deferred` (found with `tool_search`), `direct` (declared like a built-in tool), `hidden`; `toolExposure` sets it per tool (`"get_*": "direct"`). HTTP servers without an `Authorization` header can sign in with OAuth: `/mcp` shows 🔒 when a server needs it, `/mcp login <name>` opens the browser (discovery, dynamic client registration or `oauth.clientId`, PKCE; over SSH paste the redirected URL), tokens go to `~/.config/ta/mcp-auth.json` (mode 600, separate from the data folder) and refresh on their own; `/mcp logout <name>` deletes them. `TA_MCP=0` turns MCP off.

**Settings file:** `~/.config/ta/settings.json` (written by `/settings`, `/scoped-models`, `/trust`, `/mcp off`). Environment variables win over it.
- **Risky commands:** no prompt by default. With `TA_CONFIRM=1`, a y/n dialog that defaults to No.

## herdr

Inside a herdr pane (`HERDR_ENV=1`), ta reports to the herdr socket (the `herdr-agent-state` protocol). herdr 0.9 ignores OSC 7501, so these socket reports are how it gets status.

- **Status:** `idle` → `working` → `done`, or `blocked` for a risky-command prompt (only with `TA_CONFIRM=1`).
- **Resume:** reports the session path and `resume_argv` = `ta --session <id>`, so herdr brings the session back after a server restart. herdr requires a plain command name there, not a path.
- **Quit:** `/quit` releases the pane, so herdr won't resume it. Ctrl+C twice keeps the resume entry.
- `TA_HERDR=0` turns this off.

## Tools, skills, defaults

- **Tools:** `web_search` / `web_fetch` (LiteLLM search proxy, then a direct fetch); `hindsight_recall` / `_retain` / `_reflect`. Each is added only when its backend exists on the host. `TA_TOOLS=core` keeps just the four core tools. Off unless named (`--tools +grep`, or `"defaultTools": ["+grep"]` in settings): `ls`, `find`, `grep`, `codemode`, `tool_search`, and `powershell` on Windows.
- **Prompt cache:** for models with a known cache lifetime (Anthropic's, or `promptCache` in `models.json`) ta can re-send a request just before its cache expires, when the estimate says that saves money (`"cacheWarming"`: `idle` by default, `streaming`, `off`). `notices.*` settings show cache misses and costs.
- **Skills:** the data folder's `skills/`, `~/.agents/skills`, extension packages, and the project's `.ta/skills` (or `.pi/skills`) / `.agents/skills`. They are advertised in the system prompt; `/skill:name args` forces one.
- **Defaults:** `defaultModel` and `defaultThinkingLevel` from the data folder's `settings.json`.
- **One writer per session:** `<session>.jsonl.lock`. Resuming a session that another live process holds is refused (`TA_FORCE=1` overrides).
- **herdr:** the session id is also reported as pane metadata tokens (`session`, `session_file`). herdr stores `agent_session` only for its built-in agents; other tools can read the tokens.

## Extensions and packages

ta loads extensions written for its extension API unchanged: events (`session_start`, `input`, `before_agent_start`, `agent_end`, `session_shutdown`), `registerTool`, `registerCommand`, `sendMessage`, footer status, and select/input/confirm dialogs. The package names extensions import (`@mariozechner/*`, `@earendil-works/*`, `@sinclair/typebox`) are mapped to ta's copies.

- **What loads:** `~/.config/ta/plugins.json` → `{"plugins": ["my-extension.ts", "npm:pi-hindsight"]}`. Names resolve against the data folder's `extensions/`; `npm:<pkg>` against its npm package directory. With no file, `ai-quota-status.ts` and `voice-input.ts` load if they exist there. `TA_PLUGINS` (comma list, `""` = none) overrides the file.
- **`/plugins`:** lists what is available and on; `/plugins on|off <name>` edits the file and takes effect in the next session.
- **Hindsight is an extension:** with `npm:pi-hindsight` on, recall, retain, the `hindsight_*` tools, `/hindsight`, footer status and package skills all come from that package. Recall is stored as a `custom_message`. When it is off, a small built-in fallback is used if `~/.hindsight/config` exists; `TA_HINDSIGHT=0` turns that off too.
- **Packages:** `ta install npm:<pkg>[@ver]`, `git:<host/path>[@ref]` or a URL, or a local path; `ta remove <source>`; `ta list`. npm and git packages go into `~/.config/ta/packages` and are enabled in plugins.json as `pkg:<name>`; local paths load in place. A package lists its extensions and skills in the `pi` field of its package.json (the manifest name of this extension format), else in `extensions/` and `skills/`.
- **Voice:** push-to-talk dictation is a separate package, [dev0psai/voice](https://github.com/dev0psai/voice) (ffmpeg + whisper.cpp, local): `ta install git:github.com/dev0psai/voice`.
- **Not in ta:** one pi event, `context_with_system` (ta keeps the system prompt separate from the messages; `context` edits the conversation). Everything else in pi 1.10's extension API is there, including `setTitle`, `setWorkingMessage`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `get/setToolsExpanded`, `pasteToEditor`, `getAllThemes`, `getTheme`, `setTheme` (colours change at once; ta's own layout stays until a restart), `addAutocompleteProvider`, `setHeader`, `setFooter`, `setEditorComponent` (with `CustomEditor` importable from `@earendil-works/pi-coding-agent`; `onAction` overrides ta's keys), `before_provider_headers`, `provider_stream_event` and `ctx.hasPendingMessages()`.
- **Replacing a built-in:** a tool registered as `bash`, `read`, `edit`, … is used instead of ta's own, so a sandbox or SSH extension can run them elsewhere.
- An extension that needs API ta lacks fails to load. It is skipped and shown as "failed to load" in `/plugins`.

## Colours

ta has its own look by default (theme `ta`): a teal/amber palette, `❯` before your messages, and tool calls as one status line (`●` running/ok, `✗` error, with the time) with the output on a `│` rail, no filled boxes. Other themes: `dark`, `light`, or a theme file from the data folder's `themes/<name>.json` (`/settings` → theme, or `TA_THEME=<name>`); they draw tool calls as boxes. Colours work on truecolor and 256-colour terminals. Extensions get the active theme through `ctx.ui.theme`.

### Update check

On start (and hourly while running) ta checks GitHub for a newer release. If one exists it prints one line with the install command and shows `↑ x.y.z` in the footer; each version is announced once per process. It reads the public release list (or, for a private fork, uses `gh` or `GH_TOKEN`/`GITHUB_TOKEN`); when GitHub cannot be reached it stays silent. The answer is cached for an hour in `~/.cache/ta/update.json`, shared by all tabs. Headless `-p` runs never print it. `TA_UPDATE_CHECK=0` turns it off.

## Development

```bash
npm ci
npm run check                # typecheck, build, test, smoke
```

Releases: bump `package.json` "version", commit, push tag `vX.Y.Z`. The release workflow tests on
Linux and Windows, builds the Windows installer, runs the security gate on the tarball (package
contents, gitleaks, `npm audit`, registry signatures, OSV) and publishes the tarball, the
installer and the Homebrew formula. See `packaging/README.md`.

## Docs

- [docs/DESIGN.md](docs/DESIGN.md) — why ta is built the way it is (small requests, loop guard, no
  dialogs unless asked, local-first routing).
- [docs/COOKBOOK.md](docs/COOKBOOK.md) — recipes: local llama.cpp model, LiteLLM aliases, switching
  model mid-answer, a twenty-line extension, running inside tsm.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — what is public API, what may change, how
  deprecation works, and the tests that pin it (`test/surface.test.ts`).
- [docs/MIGRATION.md](docs/MIGRATION.md) — moving from `tim-agent` and from older ta releases.
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) — what a tab costs (memory, start-up) and how it was
  measured.
- [docs/ROADMAP-1.0.md](docs/ROADMAP-1.0.md) — what 1.0 needs before it is promised.
- [CHANGELOG.md](CHANGELOG.md) — what changed in each release.
- [CONTRIBUTING.md](CONTRIBUTING.md) — setting up, tests, pull requests.

## License

MIT. Built on the MIT-licensed `@earendil-works/pi-*` packages by Earendil Works (agent core, model providers, terminal UI, codemode).
