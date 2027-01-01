# Compatibility and stability

ta is pre-1.0. This page says what the project tries not to break, and how a change to it is
announced.

**0.10.x is the stability series** (since 2027-01-01): fixes only. No new features, no changed
defaults, nothing removed from the surface below. A fix that has to change behaviour someone may
rely on says so at the top of its CHANGELOG entry. New features wait for 0.11.

## Treated as public API

A change here is a breaking change: it is avoided, or it comes with an old name/path kept working
for at least one minor release and a note in [CHANGELOG.md](../CHANGELOG.md).

| Surface | What is promised |
|---|---|
| **Command line** | `ta` and the flags in `ta --help` (`-p/--print`, `--session`, `-c`, `-r`, `--model`, `--provider`, `--thinking`, `--tools`, `--agent-dir`, `--list-models`, `--export`, `--no-session`, …), their meanings and exit codes. |
| **Slash commands** | The commands listed by `/` in the TUI (`/model`, `/thinking`, `/compact`, `/context`, `/plugins`, `/update`, `/reload`, `/resume`, `/tree`, `/fork`, …). |
| **Environment** | `TA_*` variables (`TA_MODEL`, `TA_HOME_PROVIDER`, `TA_THEME`, `TA_AGENT_DIR`, `TA_CONFIG_DIR`, `TA_PLUGINS`, `TA_HINDSIGHT`, `TA_CONFIRM`, …). Old names (`TIM_AGENT_*`, `PI_*` where they existed) are read as `TA_*` when the new name is unset (see `src/naming.ts`). |
| **Data folder** | `models.json`, `settings.json`, `auth.json`, `plugins.json`, `mcp.json`, `keybindings.json`, `themes/`, `skills/`, `prompts/`, `extensions/`, `sessions/`. Default: `~/.pi/agent` if it exists, else `~/.config/ta/agent`. |
| **Session files** | The v3 JSONL format (`src/session.ts`): header `{"type":"session","version":3,…}` and the entry types ta writes. Files written by pi and older ta stay readable. |
| **Extensions** | The extension API: events, `registerTool`, `registerCommand`, `registerShortcut`, `ctx.ui` methods, `pi.sendUserMessage`, `setModel`, `setThinkingLevel`, packages (`ta install`), and the `@earendil-works/pi-coding-agent` / `@mariozechner/*` import names extensions use. |
| **Distribution** | Release assets `ta-X.Y.Z.tgz`, `ta-X.Y.Z.tgz.sha256`, `ta-X.Y.Z-setup.exe`; the Homebrew formula `ta` in `dev0psai/homebrew-ta`; the npm package name `ta`; the winget id `DevOpsAI.ta`. |
| **Update path** | `ta update` / `/update` from the previous release to the new one, including from the older `tim-agent` package and formula (see [MIGRATION.md](MIGRATION.md)). |

## Internal (may change without notice)

`dist/` layout, module names and private exports, the text of log/progress output, the look of the
TUI, the shape of `~/.cache/ta`, plugin-loading internals, `packaging/`, scripts under `scripts/`.

## Deprecating something

1. The new name/flag lands, the old one keeps working (a note in CHANGELOG says it is deprecated).
2. The old one is removed in a later minor release (or 1.0 if it was already old), with the removal
   in CHANGELOG.

The rename from `tim-agent` (0.8.75–0.9.0) is the example: the new names landed first, the old ones
kept working, and their removal was its own release (0.9.0).

## Tests that guard this

`test/surface.test.ts` pins the public surface described above: package name and bin, the flags in
`--help`, the built-in slash commands, the `ctx.ui` extension methods, session format version and
the environment compatibility map. A pull request that changes one of those fails that test on
purpose, so the change is a decision rather than an accident.

## pi's models.json, field by field (0.9.24)

From pi 1.10's `docs/models-configuration.md`. ✓ = read and sent as pi does.

| field | ta | note |
|---|---|---|
| provider `baseUrl`, `api`, `name`, `models` | ✓ | apis: openai-completions, anthropic-messages, google-generative-ai |
| provider `apiKey` | ✓ | literal, `$NAME`, `${NAME}`, `$$`, `!command`, bare `NAME` |
| provider `headers` | ✓ | values like apiKey (`!command` not run for headers) |
| provider `authHeader` | ✓ | |
| provider `compat` | ✓ | |
| provider `modelOverrides` | ✓ | on listed models and on built-in providers |
| provider `oauth` | – | `"radius"` only in pi; sign in with `ta auth login radius` |
| entry for a built-in provider without models | ✓ | `baseUrl` (proxy), `headers`, `compat`, `modelOverrides`, `authHeader` |
| model `id`, `name`, `reasoning`, `input`, `contextWindow`, `maxTokens` | ✓ | |
| model `api`, `baseUrl`, `headers`, `compat` | ✓ | |
| model `thinkingLevelMap` | ✓ | `"off": null` models get their lowest level for `--thinking off` |
| model `cost`, `inputLimits`, `promptCache`, `samplingParams`, `samplingParamsByThinkingLevel` | ✓ | passed to pi-ai, which applies them |
| built-in provider key from its environment variable | ✓ | `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, … |

## pi's settings.json keys

Every key in pi 1.10's settings reference is read (0.9.26), except `enableAnalytics`: ta sends no
analytics, so there is nothing to opt into.

## Against pi 1.10, by area (0.9.25)

| area | status |
|---|---|
| CLI flags | every flag in `pi --help` |
| slash commands | every command in pi's slash-commands reference |
| RPC commands | all 33 in pi's rpc-commands reference (`test/rpc.test.ts`) |
| tools | `read`, `bash`, `edit`, `write`; opt-in `ls`, `find`, `grep`, `codemode`, `tool_search`, `powershell` (Windows) |
| extension API | all events except `context_with_system`; all 77 of pi 1.10's example extensions load and run (0.9.36) |
| MCP | servers from `mcp.json` with pi's `exposure` / `toolExposure` / `autoEnableCodemode` (0.9.26) |
| environment | all of pi's except `PI_RADIUS_GATEWAY` (ta's `/bug` makes a GitHub issue, not a Radius upload) |
