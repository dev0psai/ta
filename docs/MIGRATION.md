# Migrating from tim-agent (and from older ta releases)

ta was called **tim-agent** until 0.8.75. Everything a normal install needs to do is one command;
the rest of this page is for scripts and setups that still use the old names.

## If you are on an old install

- **tim-agent 0.8.75 – 0.8.82** (brew or npm): `tim-agent update` (or `/update` in a session) moves
  the install to the `ta` package and the `dev0psai/ta` tap by itself.
- **tim-agent 0.8.74 or older, or anything from before 0.8.81/0.9.0**: its own updater can no longer
  fetch a release (the old repo is archived and the assets are named `ta-*.tgz`). Restart once on
  the new install:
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

## Unchanged

- Session files (v3 JSONL), `models.json`, `settings.json`, `mcp.json`, `plugins.json`, the
  extension API and packages, and the `ta` command's own flags.
