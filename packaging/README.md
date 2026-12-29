# Packaging

Every release (tag `vX.Y.Z`, `.github/workflows/release.yml`) publishes:

| Asset | For |
|---|---|
| `ta-X.Y.Z.tgz` + `.sha256` | npm installs (`npm i -g ./ta-X.Y.Z.tgz`), `ta update` |
| `ta-X.Y.Z-setup.exe` | Windows installer (NSIS, `ta.nsi`) |
| formula update in `dev0psai/homebrew-ta` | Homebrew tap (the formula points at this release) |

## Homebrew (macOS, Linux)

```
brew install dev0psai/ta/ta
```

The tap `dev0psai/homebrew-ta` holds only the formula (Homebrew finds `dev0psai/ta/ta` by the repo
name `homebrew-ta`). The formula installs the release tarball from this repo's releases with
Homebrew's node: `npm install` into `libexec`, then `npm ci` in the package (pinned dependencies),
plus a `ta` launcher that runs node with `--max-semi-space-size=1` (and a `node_modules/tim-agent`
symlink to the package, so a tab on ta 0.8.77-0.8.80 can `/update` into the new keg).

- The release job's tap step checks the release asset's checksum, points the formula's `url` and
  `sha256` at it and pushes, with the `TAP_TA_DEPLOY_KEY` secret (a deploy key that can write to the
  tap repo only).
- `ta update` and `/update` notice a brew install (a path under `Cellar/ta/` or the older
  `Cellar/tim-agent/`) and `brew upgrade` (cleanup off, so tabs running older kegs keep working),
  reopen the session from the current keg, and remove old kegs no process runs from. An install of
  the old `tim-agent` formula gets `ta` next to it; the old formula goes once no tab runs it.
- The old tap `dev0psai/homebrew-tim-agent` is archived (its formula stays at 0.8.83, which moves an
  install to the new tap).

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

`ta.nsi`, built and tested in the release's `installer` job: per-user install into
`%LOCALAPPDATA%\Programs\ta` (an install made before the rename is updated in its old folder, found
from the uninstall entry), needs Node.js 22+ (official MSI location), runs
`npm install --global --prefix` there, adds the dir to the user PATH (edited in PowerShell:
NSIS strings stop at 1024 chars), writes an uninstaller and an Apps & Features entry.
Silent: `/S`; `/PATHVAR=<name>` (CI only) edits a scratch variable instead of PATH.

## winget

Manifest `DevOpsAI.ta` (publisher DevOpsAI, moniker `ta`) in `winget/`, the same
layout as tsm's `DevOpsAI.tsm`: version, defaultLocale and installer files, schema 1.28.0. The
installer URL is the GitHub Release asset in the public tap, so winget can download it while the
source repo stays private.

A new version: set `PackageVersion`, `DisplayVersion`, `InstallerUrl` and `InstallerSha256`
(from `ta-X.Y.Z-setup.exe.sha256` in the tap's release), `winget validate --manifest
packaging\winget`, then a PR to microsoft/winget-pkgs under `manifests/d/DevOpsAI/ta/X.Y.Z/`
titled "New package: DevOpsAI.ta version X.Y.Z" (or `wingetcreate` / `komac`).
After it is listed: `winget install tim-agent`.

## Going public: dev0psai/ta

The public source repo is **dev0psai/ta** (created as dev0psai/tim-agent, renamed), private until the checks below are done. It
started as one clean commit (no history: the old history in bikboy/ta (formerly bikboy/tim-agent) holds a personal
email, a private IP in a deleted file, and machine/tab names in commit messages). bikboy/ta
stays the working repo until the switch.

Already done (both repos):
- CI runners per repo: GitHub's runners unless the repo variable `SELF_HOSTED` is `true`
  (bikboy/ta only). Pull requests always run on GitHub's runners, so a fork's code never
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

Releases (since 0.8.83) come from the public dev0psai/ta: `ta update` and the update check read
it anonymously over HTTPS (no `gh` needed; `gh` is the fallback when GitHub's anonymous API limit
is reached). The secrets there: `PRIVATE_WORDS`, and the tap's deploy key (`TAP_TA_DEPLOY_KEY`). The private bikboy/ta (formerly bikboy/tim-agent) made its last release, 0.8.83,
so installs on older code (which read releases there) reach the version that reads dev0psai/ta.
homebrew-core later: needs the public repo to be 30+ days old and 225+ stars (self-submitted).
