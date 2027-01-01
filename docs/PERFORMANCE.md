# Performance notes

Measured on a MacBook (arm64, Node 26.15.1 from Homebrew), 2027-01-01, ta 0.9.37.

## What a tab costs

A fresh interactive tab, measured by loading `Runtime.create()` with `--expose-gc` and reading RSS
after 2.5 s, then `gc()`:

| session | RSS | `Runtime.create` |
|---|---|---|
| ta alone, no plugins | 40 MB (49 MB after 30 s) | 8 ms |
| ta + the author's plugins | 65 MB (70 MB after 30 s) | ~85 ms (plugins load once) |

The second number is after the background load of the provider SDKs (see below). Node 24 needs
about 45-60 MB more for the same tab.

The same measurement across releases (no plugins / with plugins):

| release | RSS | `Runtime.create` |
|---|---|---|
| 0.9.7 | 35 / 60 MB | 6 / ~80 ms |
| 0.9.36 | 50 / 74 MB | ~104 / ~200 ms |
| 0.9.37 | 40 / 65 MB | 8 / ~85 ms |

`ta --version` (process start + module import): ~0.20 s. Importing `dist/run.js` is ~100 ms of that.

A real tab grows with the conversation it holds (transcript lines, tool output, images): running
tabs on a busy machine measured 31 tabs at an average 128 MB, max 358 MB, total 3.9 GB.

One headless call (`-p "Reply with exactly: ok"`, same model, Node 24, 3 runs each): ta 1.7-2.7 s
and 157-160 MB peak, pi 1.10 1.8-2.5 s and 175-179 MB peak, each with its own plugins; ta without
plugins 0.7-0.8 s and 143-148 MB.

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

- 0.9.33-0.9.36 loaded all three provider SDKs while creating the session (so that a deleted
  Homebrew keg cannot break model calls): ~95 ms and ~15 MB per tab. 0.9.37 loads the current
  model's SDK 0.2 s after start and the other two after 30 s, in the background.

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
