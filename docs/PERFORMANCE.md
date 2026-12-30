# Performance notes

Measured on this MacBook (arm64, Node 26.15.1 from Homebrew), 2026-12-30, ta 0.9.7.

## What a tab costs

A fresh interactive tab, measured by loading `Runtime.create()` with `--expose-gc` and reading RSS
after 2.5 s, then `gc()`:

| session | RSS | `Runtime.create` |
|---|---|---|
| ta alone, no plugins | 35 MB | 8 ms |
| ta + 5 plugins (voice, hindsight, quota, refusal-fallback, models-refresh) | 61 MB | ~90 ms (first create, plugins load once) |

`ta --version` (process start + module import): ~0.20 s. Importing `dist/run.js` is ~100 ms of that.

A real tab grows with the conversation it holds (transcript lines, tool output, images): running
tabs on a busy machine measured 32 tabs at an average 150 MB, max 312 MB, total 4.8 GB.

## Where the memory goes

- **Node baseline**: ~31 MB RSS before ta code runs (Node 26; Node 24 was ~25 MB more).
- **ta import** (`dist/run.js` + pi-tui/pi-ai core): ~4 MB.
- **pi-ai built-in provider catalog**: was ~5 MB and ~100 ms at every start, because ta loaded all
  ~40 providers to find the ones `auth.json` has. Since 0.9.7 only the signed-in ones load
  (`builtinProviderById`), so a machine with no built-in login pays nothing.
- **Plugins** (largest remaining cost):
  - TypeScript plugins go through jiti (~3 MB once); loading many TS plugins used to cost ~20 MB
    more from a hook that re-entered itself, fixed in 0.9.0 (5,900 nested lookups → 1 per name).
  - The first HTTPS request in a plugin (quota, hindsight) costs ~10–15 MB (undici + TLS).
  - `pi-hindsight` (package) ~18 MB with its client and status polling.
- **Old versions**: a tab started before 0.9.x may still hold an older copy of the code; `/update`
  or a restart moves it.

## What was measured and fixed

- 0.9.0: plugin alias hook re-entered itself (~20 MB, ~200 ms per tab with TS plugins).
- 0.9.7: pi-ai built-in providers loaded lazily (8 ms vs ~100 ms to create a session; 35 MB vs
  41 MB with no plugins).

## How to measure again

```bash
node --expose-gc --max-semi-space-size=1 --input-type=module -e "
  const t = performance.now();
  const { Runtime } = await import('/opt/homebrew/opt/ta/libexec/node_modules/ta/dist/run.js');
  const rt = await Runtime.create({ cwd: '/tmp', noSession: true, noMcp: true, mode: 'tui', env: { ...process.env }, model: 'main', log: () => {} });
  console.log('create', (performance.now() - t) | 0, 'ms');
  await new Promise((r) => setTimeout(r, 2500)); gc();
  console.log('rss', (process.memoryUsage().rss / 1048576) | 0, 'MB');
  process.exit(0);"
```

`ps -axo rss,command | grep dist/cli.js` sums the live tabs.
