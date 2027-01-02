# Changelog

Release notes for every version are also on https://github.com/dev0psai/ta/releases.

## 0.10.3

- **Fix (Windows): saving settings or a sign-in no longer fails when another tab is saving at the
  same moment.** It could stop with "EPERM: operation not permitted" and that change was not saved.

## 0.10.2

- **Fix: saving no longer wipes a config file ta cannot read.** With a typo in `settings.json`,
  `plugins.json`, `auth.json` or `mcp-auth.json`, the next save replaced the whole file with just
  the new value. ta now says what is wrong and leaves the file alone.
- **Fix: tabs saving at the same moment no longer lose settings.** A save locks the file, as logins
  in `auth.json` already did, and swaps it in whole, so each tab keeps its change.

## 0.10.1

- **Fix:** records of ended tabs in the cache folder (`ta/running`) are removed when a tab starts.
  They piled up on Windows and npm installs, where nothing else cleared them.

## 0.10.0

- **Start of the stability series: 0.10.x takes fixes only.** No new features, changed defaults or
  removals until 0.11 (the rules are in docs/COMPATIBILITY.md). The code is the same as 0.9.37.

## 0.9.37

- **Faster start again:** creating a session takes ~8 ms instead of ~100 ms (a regression since
  0.9.33), and a fresh tab uses ~10 MB less. The provider SDKs still load ahead of time, but in the
  background: the current model's right after start, the others 30 s later.
- **New default system prompt (v5):** ta adds a test for a fix only when asked, or when the project
  adds one with each fix. It still runs the existing tests or the program. In an 18-run comparison
  both prompts passed everything, and the new one used 28% fewer input tokens. `TA_PROMPT=v4`
  brings the previous one back.
- **Docs checked against the code:** the cookbook's extension recipe named a folder ta does not
  read; the README now lists the environment variables, the missing RPC commands, `/llama`, the
  opt-in tools and cache warming; the migration notes cover 0.9.22-0.9.37.

## 0.9.36

- **An extension's tool with a built-in's name replaces the built-in** (pi: "Extensions can
  override built-in tools by registering a tool with the same name"). ta kept its own and silently
  dropped the extension's, so sandbox / SSH extensions that route `read`/`bash`/`edit`/`write`
  elsewhere ran on the host instead.
- `createGrepTool`, `createFindTool`, `createLsTool`, and `operations` for `ls` and `find`.
- All 77 of pi's example extensions now load and run; `gondolin` (tools in an Alpine micro-VM)
  tested end to end on Linux with QEMU: commands ran in the VM and a file it wrote appeared on the
  host.

## 0.9.35

- **After an update, the tab shows one line per new release** (with `/changelog` for the full
  notes), instead of every release's full notes. `"collapseChangelog": false` in settings.json
  brings the full notes back.

## 0.9.34

- **pi's example extensions: 76 of 77 load and run** (all but `gondolin`, which needs its own npm
  package, as in pi). Added what they import from pi: `defineTool`, `createBashTool` /
  `createReadTool` / `createEditTool` / `createWriteTool` with `operations` (run somewhere else,
  e.g. over SSH) and `spawnHook`, the `find`/`grep`/`ls` definitions, `truncateHead` /
  `truncateTail` / `truncateLine` / `formatSize` / `DEFAULT_MAX_*`, and pi's extension view of
  `@earendil-works/pi-ai` (`Type`, `StringEnum`). Subpath imports (`@earendil-works/pi-ai/compat`,
  `typebox/value`) resolve in TypeScript extensions.
- **`before_agent_start` gets `systemPromptOptions`** (tools, sections, guidelines, context files,
  skills, model) and the current `systemPrompt`; sections or guidelines a handler adds, and a
  returned `systemPrompt`, reach the model as a prompt update.
- **MCP with a real server** (the official filesystem server, all exposures): a headless run waits
  (up to 10 s, `TA_MCP_WAIT_MS`) for servers still connecting before the first request, so
  codemode / `tool_search` are on for it; `--tools` keeps MCP tools and the way to reach them
  unless it names `mcp__` tools (as in pi); `/mcp` shows each server's exposure.

## 0.9.33

- **Running tabs survive a `brew upgrade` that deletes their version.** A plain `brew upgrade ta`
  runs Homebrew's cleanup, which removed the keg 32 open tabs had started from; their next model
  call failed with `Cannot find module …/openai-completions.js` (pi-ai loads its provider code at
  the first request). ta now loads that code in the background at start, so model calls keep
  working, and if a tab still needs code that is gone (a lazy command), it says so and reopens the
  session on the installed version, as `/update` does.
- README: update with `ta update`, or `HOMEBREW_NO_INSTALL_CLEANUP=1 brew upgrade …` by hand.

## 0.9.32

- **Slash commands from the phone.** A prompt starting with `/` from tsm's agent channel runs
  through the same path as typing it: `/compact /new /name /model <id> /thinking <level> /context
  /session /version /copy /reload /changelog /mcp /litellm /update`, prompt templates, skills and
  extensions' commands. Commands that open a picker or a dialog (`/model` and `/thinking` without an
  argument, `/resume /tree /fork /clone /import /export /share /bug /settings /scoped-models /login
  /logout /plugins /trust /hotkeys /quit`, `/mcp login`) are refused with a clear error. While a
  reply runs, the same rule as the keyboard applies.
- What a command prints goes to the phone as `{"type":"command_output","command","text"}` on the
  agent channel (and in `command_result.result.output`). Slow ones (`/compact`, `/update`,
  `/reload`, `/changelog`, `/version`, `/litellm`, templates, extension commands) answer at once
  and send their output when done.

## 0.9.31

- **Session options from the phone** (tsm's agent channel): `get_state` (model, the models
  `/model` can pick with name/provider/scoped, thinking and its levels, session name and id,
  context used/window, token totals, running), `set_model {model}`, `set_thinking {level}`,
  `compact {instructions?}` and `new_session` (refused while a run is going or a dialog is open),
  `set_name {name}`. Each answers `command_result` with the new state in `result`.
- The phone hears changes: a `state` event goes out whenever model, thinking level or name change
  (from the terminal, Ctrl+P, Shift+Tab, an extension or the phone) and when the session changes.

## 0.9.30

- **`/update` on Windows inside tsm 0.5.81+ leaves no old process behind.** Windows has no
  `execve`, so the old ta used to stay alive as the new one's waiting parent (100-250 MB per tab).
  ta now asks tsm to start the new version in the same pane when it exits (OSC 7577 `relaunch=`,
  signed with the pane token) and passes on its `TA_*` / `PI_*` variables. Older tsm and other
  terminals keep the previous way.

## 0.9.29

- **RPC `set_model` without a model id no longer breaks the session.** `{"type":"set_model",
  "model":"provider/id"}` (or any request without `modelId`) set the model to `provider/` with an
  empty id, and every later request failed until restart. It now accepts `model` as well as pi's
  `provider` + `modelId`, and refuses a request without an id, leaving the model unchanged.

## 0.9.28

- **`/update` restarts on a newer installed version without asking GitHub.** When another tab or
  brew already installed a newer ta, the tab reopens on it right away. Before, it first looked up
  the latest release, and with GitHub's anonymous API limit used up (60 an hour; many tabs
  updating at once, no `gh` login) it failed with "could not find the latest release" although
  the new version was already on disk.

## 0.9.27

- **A pasted picture (Ctrl+V) is shown right away** in the transcript, drawn like sent pictures,
  not only as a note.
- **Enter on an empty editor sends pasted pictures on their own** (the message shows
  `(1 image)`; the model gets just the image, no empty text). During a run they stay attached
  for the next message.

## 0.9.26

The rest of what pi 1.10 has and ta did not:

- **MCP tool exposure** (`mcp.json` `exposure`, `toolExposure`, top-level `autoEnableCodemode`), as
  in pi: `codemode` (the default; tools are called from codemode scripts and not declared to the
  model, which keeps requests small), `deferred` (found and loaded with `tool_search`), `direct`,
  `hidden`. A server with codemode tools turns codemode on; one with deferred tools turns
  `tool_search` on. **This changes behaviour for existing MCP setups**: before, every MCP tool was
  declared directly. Set `"exposure": "direct"` on a server to keep that.
- **`tool_search`**: BM25 search (pi-codemode's ranker) over tools that are not declared, loading
  the matches for the next request of the same run; loaded tools stay declared on that branch.
- The prompt lists such servers (`mcp_servers` section) and, while codemode is on, what scripts can
  call (`codemode` section; `codemode.inlineBudget` adds declarations). Changes are appended as a
  system update, so earlier messages stay cached.
- **Cache warming** (`cacheWarming`: `idle` default, `streaming`, `off`): keeps the provider's
  prompt cache warm during a run and up to 30 minutes after, when pi-ai's estimate says it pays for
  itself. Only models with a `promptCache` lifetime (Anthropic's, or a models.json entry with
  `promptCache`). Extensions can override each decision (`cache_warming_decision`).
- **Notices** (all off by default): `notices.cacheMisses`, `notices.reasoningDrops`,
  `notices.compactionCosts`, `notices.cacheWarming`; and the Anthropic subscription warning
  (`warnings.anthropicExtraUsage`, on by default).
- **Release notes after an update** (from the bundled CHANGELOG.md); `collapseChangelog: true`
  shows one line per release.
- **Custom update command**: `PI_SELF_UPDATE_COMMAND` / `TA_SELF_UPDATE_COMMAND` or settings
  `selfUpdateCommand` (Nix, mise, Guix): `ta update` runs it instead of brew/npm.
- `PI_SHARE_VIEWER_URL` (`/share` also prints a viewer link), `PI_PACKAGE_DIR`,
  `PI_CODEMODE_MAX_WORKERS` (codemode scripts running at once, default 2).
- Fixed: tools that change during a run (tool_search, an extension's `setActiveTools`) are now
  declared on the next request of the same run; before, the run kept its starting tool list.

## 0.9.25

Compared again with pi 1.10 (CLI flags, slash commands, RPC commands, tools, env vars):

- **RPC: every pi command.** Added `switch_session`, `fork`, `clone`, `get_fork_messages`,
  `get_tree`, `set_auto_compaction`, `set_auto_retry`, `abort_retry`, and `get_entries` with the
  `since` cursor. Extensions can cancel fork/switch (`session_before_fork` /
  `session_before_switch`), as in the UI. `test/rpc.test.ts` drives `ta --mode rpc` end to end
  through all 33 commands (macOS, Linux, Windows).
- **pi's `ls`, `find` and `grep` tools**, off by default as in pi: `--tools read,grep,find,ls`,
  `--tools +grep`, or `"defaultTools": ["+grep"]`. They respect `.gitignore`, use ripgrep when it
  is on PATH, and otherwise search with Node. The transcript shows their pattern.
- **`powershell` tool on Windows** (opt-in, as in pi): pwsh, else Windows PowerShell, UTF-8 output,
  and PowerShell 5.1's native-stderr exit code fixed (`git … 2>&1` no longer reports failure).

## 0.9.24

pi's `models.json` and `settings.json` checked field by field (docs/COMPATIBILITY.md has the table):

- **Built-in providers from the environment** (as in pi): `OPENROUTER_API_KEY=… ta`,
  `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, … work without `ta auth login`. Before, ta crashed with
  "Cannot read properties of undefined (reading 'models')".
- `-m <provider>/<model>` for a provider that is not set up says so, and how to set it up.
- **Provider `headers` are sent.** pi-ai only sends model headers, so models.json provider headers
  were silently dropped. Header values take `$NAME` / `${NAME}` like `apiKey`.
- **`authHeader: true`** sends the key as `Authorization: Bearer`.
- **Model fields** passed through: `headers`, `api` and `baseUrl` per model, `cost`,
  `inputLimits`, `promptCache`, `samplingParams`, `samplingParamsByThinkingLevel`, `compat` on
  non-OpenAI apis.
- **`modelOverrides`** change metadata of listed models; an entry for a built-in provider with no
  models of its own adjusts it: `"anthropic": { "baseUrl": "https://proxy…" }` routes it through a
  proxy, plus `headers`, `compat`, `modelOverrides`.
- Settings: `npmCommand` (for `ta install`; npm `.cmd` shims on Windows now run),
  `branchSummary.skipPrompt`.
- Session format: checked-in sessions written by pi 1.10, ta 0.8.83, 0.9.0 and 0.9.23
  (`test/fixtures/sessions`) read into the same conversation and resume; one file has every entry
  type (compaction, branch_summary, context_edit, custom, custom_message, label).
- Dependencies: `ws` 8.23.4 (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525; reached through the
  OpenAI and Google SDKs).

## 0.9.23

- **models.json `apiKey` follows pi's syntax:** `$NAME` and `${NAME}` (anywhere in the value), `$$`
  for a literal `$`, besides `!command`, a bare `NAME` and literals. Before, `"$OPENROUTER_API_KEY"`
  was sent as the literal text, and the provider answered 401. An unset variable now stops with
  `apiKey uses $NAME, which is not set in the environment`.
- A provider without any key says how to give it one (models.json, `ta auth login`, `TA_API_KEY`).
- README: Windows installer link points at this repo's releases, winget id `DevOpsAI.ta`, npm
  install from the release tarball, which model ta starts on; LAUNCH draft updated to 0.9.22 facts.

## 0.9.22

- **Default model of a models.json provider:** its `main` alias (LiteLLM/Bifrost convention),
  else the first model listed, the order you wrote. 0.9.16–0.9.21 picked the newest version name
  (`glm-5.4` on a LiteLLM setup instead of `main`). Signed-in providers keep pi's per-provider
  default, then the ranking.
- **models.json `thinkingLevelMap`** is honoured (as in pi): `null` removes a level from
  `/thinking`. A model that cannot turn thinking off (`"off": null`, e.g. MiniMax-M4, whose API
  answers 400 to thinking disabled) gets its lowest supported level instead, with a one-line note.
- `scripts/winget-bump.mjs X.Y.Z`: points `packaging/winget` at a release (version, URL, SHA256).

## 0.9.21

Found by testing every provider as the only one configured (default model, a tool task, an image,
thinking off/high), on macOS and Windows:

- **Default model of a signed-in provider** follows pi's per-provider defaults
  (`google` → `gemini-4-argon`, `openrouter` → `moonshotai/kimi-k2.7-code`, `anthropic` →
  `claude-opus-5-5`, …), else a ranking that skips preview/research variants and router
  meta-aliases. Before: Google started on `deep-research-max-preview` (which rejects normal chat)
  and OpenRouter on `~anthropic/claude-fable-latest`.
- **Images to a text-only model** (models.json `"input": ["text"]`) are no longer dropped silently:
  ta says the model cannot see images (`/model` to pick a vision one) and tells the model so,
  instead of the model hunting for the file with tools for minutes.

## 0.9.20

- **A prompt that starts with a file path is a prompt, not a command.** Dragging a file into the
  terminal gives `~/Downloads/photo.jpg what is this?`; ta answered "unknown command
  /Users/…". A leading path that exists (plain, backslash-escaped as macOS terminals paste it, or
  quoted) now goes to the model.
- **Image paths in a prompt are attached as images**, like `@file`: the model cannot open a local
  image from a path in text.

## 0.9.19

- **llama.cpp provider works with a single `llama-server`** (not only a `llama serve` router): its
  `/models` has no per-model status, which crashed ta ("Cannot read properties of undefined
  (reading 'value')"). Such a server's model counts as loaded.
- `ta --list-models` without models.json also lists a llama.cpp server signed in with
  `/login llama.cpp`.
- `docs/FIRST-RUN-TEST.md`: every sign-in (incl. Anthropic and xAI OAuth), every ai-quota lane through
  the router, and each local server alone.

## 0.9.18

- A provider package that brings only a sign-in for an api ta speaks (kimi-coder: OAuth +
  openai-completions) no longer stops ta at startup ('at least one of "api", "images", or
  "classifiers" is required'): ta's own transport streams, with the stored OAuth token as the key.

## 0.9.17

- **Provider packages load and are used:** `pi-provider-kiro`, `pi-cursor-sdk` and `pi-gemini-app`
  (pi packages that bring their own API, sign-in and token refresh) work in ta. A session on
  `kiro/auto`, `cursor/auto` or `gemini-app/gemini-auto` now runs on that provider with its
  auth.json credential. Before, those plugins failed to load and the session ran on the home
  provider's `main` instead, so the work was billed to the wrong quota.
  - `@earendil-works/pi-ai` (import-only exports) and `typebox/value` subpaths resolve for plugins.
  - `pi.registerProvider` takes pi's provider config with `streamSimple`/`oauth`, and ready pi-ai
    Provider objects.
  - `before_provider_headers` handlers edit the request's own headers object, as in pi.
  - The pi-coding-agent values these packages import (`DynamicBorder`, `getAgentDir`, `parseArgs`,
    `getShellConfig`, `convertToLlm`, the built-in tool definitions, ...) are provided.
  - Plugins' `ctx.modelRegistry` has `getApiKeyForProvider`, `getProviderAuth`,
    `getRegisteredNativeProvider`.

## 0.9.16

- Same as 0.9.15 (its release stopped on a Windows-only test path bug; the code is unchanged).

## 0.9.15

- **`ta auth login <provider> --key-stdin`:** sign in from a pipe, e.g.
  `pi-secret google | ta auth login google --key-stdin`. The key never appears as an argument (so
  not in `ps` or shell history) and is not printed. Providers that ask more than a key say to run
  the interactive login instead.
- **First-run model choice:** a provider's own `-latest` alias first (it follows the provider's
  current model; a pinned version like `gemini-2.5-flash` was retired by Google while still in the
  catalog), else its newest plain chat model, skipping research/embedding/image/preview variants.
- Tests no longer read the user's `~/.config/ta` (an own `homeProvider` made two tests fail).
- Login matrix (standalone data folder, keys piped from OpenBao): Google, OpenRouter signed in and
  answered; MiniMax and OpenCode Go signed in, then 429 (plan limits reached).

## 0.9.14

- **Login flows (found by testing `auth login` / `/login` with a real key):**
  - the CLI login **echoed the API key** while typing (readline leaves the tty in cooked mode, so a
    "hidden" prompt still echoed) — login prompts now read raw with echo off; the TUI's secret
    dialogs show dots in the status row and never put the value in the transcript or history;
  - `ta --list-models` on a machine with only `auth.json` (signed in, no models.json) printed the
    "no models.json" message; it now lists the signed-in providers' models;
  - onboarding picked a provider's first model (for Google: `deep-research-max-preview-04-2026`); it
    now prefers a plain chat model (shortest name, skipping research/embedding/image variants).
- Docs: `docs/FIRST-RUN-TEST.md` records the login flow (CLI and TUI, Gemini key) and the OAuth gap.

## 0.9.13

- **First run without a model: the TUI opens (like pi) instead of exiting.** A welcome note points at
  `/login` and the models.json path; the footer says "no model configured"; a typed message is held
  with the explanation instead of being sent. `/login` or a models.json added while the tab is open
  is picked up by `/model` (`model main (ready)`) — no restart. Headless `-p` keeps the clear error.
  The placeholder model never reaches the session, and the first prompt does not mention it.
- Docs: `docs/FIRST-RUN-TEST.md` records the flow.

## 0.9.12

- **First-run fixes (found by installing ta clean and adding one provider at a time):**
  - a `models.json` without `litellm` now starts (its first provider becomes the home provider)
    instead of failing with `provider "litellm" not found`;
  - an empty, invalid or unusable `models.json` gets a message naming the file and the fix, and is
    no longer reported as "this looks like a bug in ta";
  - `ta --list-models` with no config explains how to add a provider or sign in, instead of an
    `ENOENT`;
  - "no model available" names the models.json path and `ta auth login <provider>`.
- `docs/FIRST-RUN-TEST.md`: the test matrix (one provider per config: litellm, bifrost, tgr,
  nanogpt, openrouter, gemini-studio answered; a local MLX server, synthetic, opencode-go, dashscope,
  minimax were down or over quota).

## 0.9.11

- **Fixed: a UTF-8 BOM in a config file made ta fail to start** with `Unexpected token '﻿'` (a Windows machine:
  `models.json` saved with a BOM, so every tab there exited). Every JSON file ta reads
  (`models.json`, `settings.json`, `auth.json`, `mcp.json`, `plugins.json`, keybindings, themes,
  package manifests, the update cache) is parsed with a leading BOM stripped; the files are never
  rewritten.

## 0.9.10

- **Fixed: resuming a session that contains an old error message crashed at start** ("Cannot access
  'showError' before initialization", exit 1). The `/bug` hint's `showError` was defined after the
  transcript replay that calls it; it is now defined before. Tabs that failed to reopen after
  `/update` to 0.9.9 need `ta --session <id>` once.

## 0.9.9

- **Fixed: an update could delete the Homebrew keg a running tab still loaded from.** A tab started
  through `/opt/homebrew/opt/ta` showed only the opt path in `ps`, so `cleanupKegs` thought the old
  keg was unused and removed it; the next lazy import in that tab failed with "Cannot find module
  …/pi-ai/dist/api/openai-completions.js" (0.9.6 bug). Running tabs now record their package dir in
  `~/.cache/ta/running/<pid>.json` and a keg with a live tab is never removed.
- **`/bug` is a real report now:** your text plus ta version, node, platform, model/thinking,
  plugins, the last error and the last messages, with keys, tokens and the home path redacted. ta
  shows the report and asks before posting; if `gh` is missing (or you say no) it saves
  `ta-bug-report-<time>.md` in the current folder instead.
- **ta suggests `/bug` on strange errors:** once per session, when a turn fails with something that
  is not a known user/environment error (5xx, missing module, TypeError, unknown message), ta adds
  "if this looks like a ta problem, /bug will attach this error and the last messages". A crash in
  the CLI prints the same hint with the issues URL.

## 0.9.8

- **Home provider is configurable:** bare aliases (`main`) belong to one provider, `litellm` by
  default; `TA_HOME_PROVIDER=bifrost` or `"homeProvider": "bifrost"` in
  `~/.config/ta/settings.json` moves them (env wins; a name not in `models.json` falls back to
  `litellm`). With Bifrost as home, `/model` and `--list-models` show `main` for bifrost and
  `litellm/main` for LiteLLM instead of the other way round.
- **`/model` picker names the provider for every entry** (it used to hide `litellm` on the home
  provider's models, which made the other `main` lanes look absent).

## 0.9.7

- **Faster, leaner start-up:** pi-ai's built-in providers are loaded one by one, only the ids
  `auth.json` names (before: all ~40, ~100 ms and ~5 MB per tab). A session with no built-in login
  now creates in ~8 ms instead of ~100 ms; RSS without plugins 35 MB (was 41).
- **Docs:** `docs/DESIGN.md` (why ta), `docs/COOKBOOK.md` (recipes), `docs/PERFORMANCE.md` (measured
  costs), `docs/ROADMAP-1.0.md` (what 1.0 needs), plus an unpublished launch draft in
  `docs/LAUNCH.md`.

## 0.9.6

- **Extension API: `ctx.ui.setEditorComponent` / `getEditorComponent`** (the last piece of pi 1.10's
  UI API). An extension can replace the input editor with its own component (vim mode, custom
  key handling); passing nothing restores the built-in editor. `CustomEditor` can now be imported
  from `@earendil-works/pi-coding-agent` (ta's compat module), and an action registered with its
  `onAction()` takes the key before ta's own handler. Checked live: a custom editor uppercased typed
  text and overrode Ctrl+O.

## 0.9.5

- **Switch model or thinking level in the middle of a response (like pi):** `/model`, `/thinking`,
  `/scoped-models` are accepted while a response streams (they used to be refused with "wait for
  the run to finish"), and a thinking-level change (Shift+Tab, `/thinking`, a plugin) now reaches
  the next request of the same run, as a model change (Ctrl+P, `/model`, a plugin) already did.
  The switch applies from the next provider request; text already streamed stays.

## 0.9.4

- **Extension API, the last useful pieces of pi 1.10:** `ctx.ui.setHeader` (a component above the
  transcript) and `ctx.ui.setFooter` (replaces the status footer; gets branch name, extension
  statuses, provider count), and the `provider_stream_event` event (raw provider chunks before
  normalization, through pi-ai's `onProviderStreamEvent`).
- Not in ta: `setEditorComponent` (#27), `context_with_system` and `cache_warming_decision` (see
  README: ta has no cache warmer and keeps the system prompt off the message list).

## 0.9.3

- **OSC 7501 reports `app=ta`** (was `app=tim-agent`), so terminal session managers (tsm, herdr,
  Rex) show a pane as ta. tsm accepts both names. MCP servers see the client name `ta`.
  Pointed out by p249.

## 0.9.2

- **Extension API, the rest of pi 1.10's UI hooks:** `ctx.ui.setWorkingIndicator` (spinner frames,
  interval; `[]` hides it), `ctx.ui.setTheme` / `ctx.ui.getTheme` (colours change at once; ta's own
  layout is decided at start), `ctx.ui.addAutocompleteProvider` (wraps the built-in provider), and
  the `before_provider_headers` event (add or remove HTTP headers on provider requests).
  Only `setFooter`, `setHeader`, `setEditorComponent` and three provider events are left (README).

## 0.9.1

- **Data folder precedence fixed:** an inherited `PI_CODING_AGENT_DIR` (ta exports it to its
  children) no longer beats an explicit `TIM_AGENT_PI_DIR` / `TA_AGENT_DIR`. Order at start:
  `TA_AGENT_DIR` > `TIM_AGENT_AGENT_DIR` > `TIM_AGENT_PI_DIR` > `TA_PI_DIR` > `PI_CODING_AGENT_DIR`.
  Found by p249 (tsm's e2e tests talked to the real model).
- `--agent-dir` no longer deletes the value it sets (0.9.0 regression).

## 0.9.0

Rename cleanup. ta was called tim-agent until 0.8.75; this release drops what was kept for that
change.

- **`TA_*` is now the only spelling in the code.** It used to read `TIM_AGENT_*` internally and
  copy `TA_*` to it at start. Old names still work: `TIM_AGENT_X` is read as `TA_X` when `TA_X` is
  not set (and `PI_CODING_AGENT_DIR` as `TA_AGENT_DIR`), and `TA_X` is still exported as
  `TIM_AGENT_X` to child processes (scripts, the tsm server that started an older ta). Both can go
  in a later release.
- **`tim-agent` command removed** from new installs (npm `bin`, the Homebrew formula). Installs that
  already had it keep the old file until they are reinstalled; use `ta`.
- **Old taps no longer untapped automatically** (`dev0psai/tim-agent` and `bikboy/tim-agent` are
  archived; nothing taps them). The old `tim-agent` Homebrew formula and npm package are still
  removed once no tab runs them.
- **Extension API:** pi 1.10's `ctx.ui.setTitle`, `setWorkingMessage`, `setWorkingVisible`,
  `setHiddenThinkingLabel`, `get/setToolsExpanded`, `pasteToEditor`, `getAllThemes`, and
  `ctx.hasPendingMessages()`. README lists what is still missing.
- **Plugins load faster and leaner:** the alias hook no longer re-enters itself (about 20 MB and
  200 ms less per tab with TypeScript plugins).
- Release notes link this repo's Windows installer; `winget install DevOpsAI.ta`.
