# Packaging

Every release (tag `vX.Y.Z`, `.github/workflows/release.yml`) publishes:

| Asset | For |
|---|---|
| `tim-agent-X.Y.Z.tgz` + `.sha256` | npm installs (`npm i -g ./tim-agent-X.Y.Z.tgz`), `tim-agent update` |
| `tim-agent-X.Y.Z-setup.exe` | Windows installer (NSIS, `tim-agent.nsi`) |
| commit + tag to `dev0psai/homebrew-ta` (and the old `dev0psai/homebrew-tim-agent`) | Homebrew tap, Windows installer for winget |

## Homebrew (macOS, Linux)

```
brew install dev0psai/ta/ta
```

Releases are published from a private repo for now, so brew cannot download its release assets.
The tap repo is public and holds the tarball itself; the formula's `url` is the tarball's
`raw.githubusercontent.com` address in the tap.

- The tap is `dev0psai/homebrew-ta`, formula `ta` (renamed from tim-agent in 0.8.76).
- The publish job's tap step copies the new tarball (+ `.sha256`) and `windows/tim-agent-X.Y.Z-setup.exe`
  into the tap, rewrites the formula's `url` and `sha256` (the version comes from the file name),
  keeps the last 3 versions on main and pushes, then pushes tag `vX.Y.Z`: the tap's own workflow
  turns it into a GitHub Release with the installer, a permanent URL for winget. Each tap has its
  own SSH deploy key secret (`TAP_TA_DEPLOY_KEY`, `TAP_DEPLOY_KEY` for the old one) with write
  access to that tap repo only; a missing key skips that tap.
- The old tap `dev0psai/homebrew-tim-agent` (formula `tim-agent`) still gets every release for a
  while, so installs on code from before the rename reach a version that moves them.
- Moving an install (ta update / `/update`, 0.8.76+): the `ta` formula is installed next to the
  `tim-agent` one and `brew link --overwrite ta` hands it `ta` and `tim-agent`; nothing moves under
  running tabs. The `tim-agent` formula is uninstalled (and its taps untapped) once no process
  runs from `Cellar/tim-agent`: on that update, or by a later update or relaunch. The tarball keeps
  the npm package name `tim-agent` (file names `tim-agent-X.Y.Z.tgz`).
- The tarball is the npm package: `dist/` (built without comments), README, LICENSE,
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
  weekly version PRs for npm (@earendil-works packages grouped) and the workflow actions.

## Windows installer

`tim-agent.nsi`, built and tested in the release's `installer` job: per-user install into
`%LOCALAPPDATA%\Programs\ta` (an install made before the rename is updated in its old folder, found
from the uninstall entry), needs Node.js 22+ (official MSI location), runs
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

## Going public: dev0psai/ta

The public source repo is **dev0psai/ta** (created as dev0psai/tim-agent, renamed), private until the checks below are done. It
started as one clean commit (no history: the old history in bikboy/tim-agent holds a personal
email, a private IP in a deleted file, and machine/tab names in commit messages). bikboy/tim-agent
stays the working repo until the switch.

Already done (both repos):
- CI runners per repo: GitHub's runners unless the repo variable `SELF_HOSTED` is `true`
  (bikboy/tim-agent only). Pull requests always run on GitHub's runners, so a fork's code never
  reaches a self-hosted machine. dev0psai/ta's first CI run: all green on GitHub's runners
  (Linux, Windows, macOS; Node 22 and 24).
- Package check, gitleaks, `npm audit`, signatures, OSV; the private-word list comes from the
  `PRIVATE_WORDS` secret, not from the public script.
- README written for outside users; no machine, tab or workplace names in code, tests, workflows.
- Dependabot alerts and security fixes on.

Before making it public:
1. Read the tree once more as a stranger (`git grep` for anything personal; README; packaging).
2. Settings that work while private are set: workflow token read-only by default and unable to
   approve PRs; squash merges only; branches deleted after merge.
3. Make it public: `gh repo edit dev0psai/ta --visibility public --accept-visibility-change-consequences`.
4. Right after, `scripts/public-repo-settings.sh` (free plan: only for public repos): CI on outside
   contributors' PRs waits for approval; main only through PRs with green CI, no force push or
   deletion, linear history; release tags `v*` only by maintainers; secret scanning with push
   protection; private vulnerability reporting (`SECURITY.md`).

Switching releases over (after it is public):
1. `TAP_TA_DEPLOY_KEY` (and `TAP_DEPLOY_KEY` while the old tap gets releases) secrets on dev0psai/ta, `PRIVATE_WORDS` is set.
2. `REPO` in `src/update.ts` -> `dev0psai/ta`: update checks then work anonymously, no `gh`.
3. Release vX.Y.Z from dev0psai/ta; bikboy/tim-agent's last release points users at it
   (old installs keep updating through the tap: brew, or `tim-agent update`, which reads REPO).
4. Archive bikboy/tim-agent (stays private) and remove its runners.
5. homebrew-core later: needs the public repo to be 30+ days old and 225+ stars (self-submitted).
