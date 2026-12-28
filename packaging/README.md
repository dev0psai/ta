# Packaging

Every release (tag `vX.Y.Z`, `.github/workflows/release.yml`) publishes:

| Asset | For |
|---|---|
| `tim-agent-X.Y.Z.tgz` + `.sha256` | npm installs (`npm i -g ./tim-agent-X.Y.Z.tgz`), `tim-agent update` |
| `tim-agent-X.Y.Z-setup.exe` | Windows installer (NSIS, `tim-agent.nsi`) |
| commit + tag to `dev0psai/homebrew-tim-agent` | Homebrew tap, Windows installer for winget |

## Homebrew (macOS, Linux)

```
brew install dev0psai/tim-agent/tim-agent
```

The source repo is private, so brew cannot download release assets (404 without a token).
The tap repo is public and holds the tarball itself; the formula's `url` is the tarball's
`raw.githubusercontent.com` address in the tap.

- The tap lives in the DevOpsAI org (`dev0psai`), like tsm's (`dev0psai/homebrew-tsm`).
- The publish job's tap step copies the new tarball (+ `.sha256`) and `windows/tim-agent-X.Y.Z-setup.exe`
  into the tap, rewrites the formula's `url` and `sha256` (the version comes from the file name),
  keeps the last 3 versions on main and pushes, then pushes tag `vX.Y.Z`: the tap's own workflow
  turns it into a GitHub Release with the installer, a permanent URL for winget.
  It authenticates with the `TAP_DEPLOY_KEY` secret, an SSH deploy key with write access to the
  tap repo only; without it the step is skipped.
- An install from the old tap (`bikboy/tim-agent`) is moved on its next update: `tim-agent update`
  taps `dev0psai/tim-agent`, reinstalls from it and untaps the old one.
- The tarball is the npm package: `dist/` (built without comments), `voice/`, README, LICENSE,
  package.json and `npm-shrinkwrap.json` (no source, no notes, no secrets).
- The formula (in the tap, not here) installs it with Homebrew's node:
  `npm install --install-links <unpacked dir>` into `libexec`, plus `ta` / `tim-agent`
  launchers that run node with `--max-semi-space-size=1`.
- `tim-agent update` and `/update` notice a brew install (a path under `Cellar/tim-agent/`):
  they pull the tap and `brew upgrade` with brew's cleanup off (it would delete the keg running
  tabs load from), reopen the session from `opt/tim-agent` (the current keg), and remove old kegs
  no process runs from (after the upgrade, and again when a tab reopens on the new version). An npm copy left in the same
  prefix is still updated, with its `bin` links put back to Homebrew's afterwards.
- Formula changes go straight to the tap repo; the release step only rewrites `url`/`sha256`.

## Supply chain

- **Pinned dependencies.** The tarball carries `npm-shrinkwrap.json` (a copy of
  `package-lock.json`, made by `npm run pack:release`). npm ignores it when installing the tarball
  itself, so every installer then runs `npm ci --omit=dev --ignore-scripts` inside the package:
  `tim-agent update`, the brew formula, the Windows installer. Users get exactly the tree the
  release checked, never a newer `^` match published since.
- **No install scripts** anywhere (`--ignore-scripts`); ta needs none (protobufjs's only checks versions).
- **Release gate** (publish job, before anything is uploaded or pushed to the tap):
  `scripts/check-package.mjs` (files, install scripts, private strings, comments), gitleaks on the
  unpacked package, shrinkwrap present, `npm audit --omit=dev --audit-level=high`,
  `npm audit signatures` (registry signatures/provenance), OSV-Scanner on the shrinkwrap.
  Tool downloads are checked against their published SHA-256 sums.
- **CI** (every push): gitleaks on the full history, the same package check, audit, signatures.
- **Dependabot** (`.github/dependabot.yml`): alerts and security-update PRs between releases;
  weekly version PRs for npm (pi packages grouped) and the workflow actions.

## Windows installer

`tim-agent.nsi`, built and tested in the release's `installer` job: per-user install into
`%LOCALAPPDATA%\Programs\tim-agent`, needs Node.js 22+ (official MSI location), runs
`npm install --global --prefix` there, adds the dir to the user PATH (edited in PowerShell:
NSIS strings stop at 1024 chars), writes an uninstaller and an Apps & Features entry.
Silent: `/S`; `/PATHVAR=<name>` (CI only) edits a scratch variable instead of PATH.

## winget

Manifest `DevOpsAI.TimAgent` (publisher DevOpsAI, moniker `tim-agent`) in `winget/`, the same
layout as tsm's `DevOpsAI.tsm`: version, defaultLocale and installer files, schema 1.28.0. The
installer URL is the GitHub Release asset in the public tap, so winget can download it while the
source repo stays private.

A new version: set `PackageVersion`, `DisplayVersion`, `InstallerUrl` and `InstallerSha256`
(from `tim-agent-X.Y.Z-setup.exe.sha256` in the tap's release), `winget validate --manifest
packaging\winget`, then a PR to microsoft/winget-pkgs under `manifests/d/DevOpsAI/TimAgent/X.Y.Z/`
titled "New package: DevOpsAI.TimAgent version X.Y.Z" (or `wingetcreate` / `komac`).
After it is listed: `winget install tim-agent`.

## Going public: checklist

- Secrets in the repo history: scan with `gitleaks detect` (the history includes bench notes
  and host names; the shipped tarball has been checked, the repo has not).
- `update.ts` already falls back to an anonymous API call once the repo is public; `gh` is then
  optional for `tim-agent update`.
- The tap can then point `url` at the source repo's release asset and stop carrying tarballs.
