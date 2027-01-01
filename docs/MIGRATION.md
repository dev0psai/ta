# Migrating from tim-agent (and from older ta releases)

ta was called **tim-agent** until 0.8.75. Everything a normal install needs to do is one command;
the rest of this page is for scripts and setups that still use the old names.

## If you are on an old install

- **ta 0.8.83 or newer** (brew, npm or the Windows installer): `ta update` (or `/update` in a
  session) goes straight to the newest release. Tested 2026-12-31: npm 0.8.83 → 0.9.23 and
  0.9.0 → 0.9.23, brew and Windows from 0.9.x.
- **tim-agent 0.8.82 or older**: its own updater can no longer fetch a release. It asks the
  archived `bikboy/tim-agent` repo (now 404), and its fallback finds a release whose assets are
  named `ta-*.tgz`, which it does not look for ("no assets match the file pattern"; tested from
  0.8.77). Install once on the new name:
  ```bash
  # macOS / Linux
  brew install dev0psai/ta/ta
  # Windows: ta-X.Y.Z-setup.exe from https://github.com/dev0psai/ta/releases, or winget install DevOpsAI.ta
  ta --session <id>      # resume where you were (ta sessions feed: ta -r)
  ```
- **Old Homebrew tap** (`dev0psai/tim-agent`, `bikboy/tim-agent`): archived. `ta update` used to
  untap them; since 0.9.0 it does not (`brew untap dev0psai/tim-agent` by hand if you still have
  it tapped).

## Name changes

| was | now |
|---|---|
| command `tim-agent` | **`ta`** (the `tim-agent` alias was removed from new installs in 0.9.0; old installs keep the file until reinstalled) |
| npm package `tim-agent` | **`ta`** (releases are `ta-X.Y.Z.tgz`; 0.9.0) |
| Windows installer `tim-agent-X.Y.Z-setup.exe` | **`ta-X.Y.Z-setup.exe`** |
| Homebrew formula `tim-agent` in `dev0psai/homebrew-tim-agent` | formula **`ta`** in `dev0psai/homebrew-ta` (`brew install dev0psai/ta/ta`) |
| winget package `Bikboy.TimAgent` | **`DevOpsAI.ta`** (`winget install DevOpsAI.ta`) |
| environment `TIM_AGENT_*` | **`TA_*`** (the old names are still read when a `TA_*` is unset, and still exported to child processes) |
| `~/.config/tim-agent` | **`~/.config/ta`** (copied on first start; the old folder is left alone) |
| project folder `.tim-agent/` → `.ta/` | **`.ta/`** (`.pi/` is still read) |
| OSC 7501 `app=tim-agent` | **`app=ta`** (0.9.3; tsm and herdr accept both) |

## What moved out

- **Voice dictation** left the core in 0.8.78 and is a separate package,
  [dev0psai/voice](https://github.com/dev0psai/voice): `ta install git:github.com/dev0psai/voice`
  (works in pi too). Settings are `VOICE_*`; `PI_DICTATE_*` / `TA_DICTATE_*` still work.
- **Release downloads** are anonymous HTTPS from `dev0psai/ta` (0.8.83); `gh` is only a fallback.

## Behaviour changes worth knowing

- **0.8.74:** a warning when a model's thinking level never reaches the server; `ta --list-models`
  marks it. Fix by setting `compat.supportsReasoningEffort` / `compat.thinkingFormat` in `models.json`.
- **0.9.0:** the code reads `TA_*` only (old names still mapped); `tim-agent` command gone from new
  installs; old taps no longer untapped automatically.
- **0.9.1:** an explicit `TA_AGENT_DIR` / `TIM_AGENT_PI_DIR` wins over an inherited
  `PI_CODING_AGENT_DIR` (order: `TA_AGENT_DIR` > `TIM_AGENT_AGENT_DIR` > `TIM_AGENT_PI_DIR` >
  `TA_PI_DIR` > `PI_CODING_AGENT_DIR`). `--agent-dir` works again.
- **0.9.2 / 0.9.4 / 0.9.6:** pi 1.10 extension API pieces: theme switching, working indicator,
  autocomplete providers, provider headers and stream events, header/footer components, custom
  editors (`CustomEditor` importable from `@earendil-works/pi-coding-agent`).
- **0.9.5:** `/model`, `/thinking`, `/scoped-models` work while a response streams; a thinking-level
  switch reaches the next request of the same run, as a model switch does.

- **0.9.22:** a `models.json` provider starts on its `main` alias, else the first model listed.
- **0.9.26:** MCP tools are no longer declared in every request by default (pi's `codemode` exposure).
  `"exposure": "direct"` on a server in `mcp.json` brings that back.
- **0.9.35:** after an update a tab shows one line per release; `/changelog` has the full notes
  (`"collapseChangelog": false` shows them at once).
- **0.9.36:** an extension's tool named like a built-in (`bash`, `read`, …) replaces the built-in.
- **0.9.37:** ta adds a test for a fix only when asked or when the project does so with each fix
  (`TA_PROMPT=v4` for the previous prompt).

## Unchanged

- Session files (v3 JSONL), `models.json`, `settings.json`, `mcp.json`, `plugins.json`, the
  extension API and packages, and the `ta` command's own flags.
