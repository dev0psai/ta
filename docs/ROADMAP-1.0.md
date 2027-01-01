# What 1.0 needs

ta is at 0.10.x, the stability series (fixes only, see COMPATIBILITY.md). 1.0 is a promise that the public surface in
[COMPATIBILITY.md](COMPATIBILITY.md) will not break. That should be earned, not scheduled, so the
list is conditions rather than dates.

## Must be true

- [ ] **No known parity gap** with pi's CLI, slash commands and extension API (today: everything
      except the `context_with_system` event; all 77 of pi 1.10's example extensions load and run).
- [ ] **Surface tests green for a full cycle** (`test/surface.test.ts`): package/bin, `--help`
      flags, slash commands, `ctx.ui` methods, session v3 header, env mapping. The cycle is 0.10.x,
      started 2027-01-01; the test may gain checks but must not be loosened during it.
- [x] **Session format frozen**: v3 files written by pi and by 0.8/0.9 releases read identically
      (a test with a checked-in sample per era): `test/session-eras.test.ts` (0.9.24).
- [ ] **Update path proven from the previous release**: 0.9.x → 1.0 by `ta update` on brew, npm and
      the Windows installer, including from an old `tim-agent` install (the 0.9.0 rename bridge).
      Done (2026-12-31): npm 0.8.83 → 0.9.23 and 0.9.0 → 0.9.23; brew 0.9.x → 0.9.23 (every release);
      Windows installer 0.9.x → 0.9.23 (x670); 25 running tabs 0.9.9/0.9.10/0.9.13 → 0.9.23 by
      `/update` with their sessions. Not possible: `tim-agent` ≤ 0.8.82 looks for releases on the
      archived `bikboy/tim-agent` (404); those installs reinstall once (MIGRATION.md).
- [ ] **No open bug that loses data** (sessions, settings, credentials).
- [ ] **Distribution reachable without us**: Homebrew tap live, winget accepted (PR 520860), and
      ideally homebrew-core (needs repo age + stars).
- [ ] **Docs match behaviour**: README, COMPATIBILITY, MIGRATION, CHANGELOG for the release
      (last full pass: 0.9.37; repeat for 1.0).

## Should be true

- [ ] A release with **no breaking change and no deprecation removal** in the previous minor
      (the 0.10.x series is meant to be it).
- [ ] Release notes readable by someone who did not follow development (the CHANGELOG is the draft).
- [ ] Someone other than the author has run it from a clean machine (brew formula, installer) and
      filed an issue.

## Explicitly not 1.0 blockers

- More providers beyond pi-ai's built-ins and `models.json`.
- A GUI, a daemon mode, or a plugin marketplace.
- Feature parity with other terminal agents.

## After 1.0

- Breaking changes only in a new major version, with the old name/flag kept for at least one minor
  (the deprecation rule in COMPATIBILITY.md).
- 1.1+ may remove the last `tim-agent` compatibility shims (`TIM_AGENT_*` export, old data-folder
  fallbacks) if no install still needs them.
