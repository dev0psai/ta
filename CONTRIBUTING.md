# Contributing to ta

Thanks for helping. Small, focused pull requests are easiest to review.

## Set up

```bash
git clone https://github.com/dev0psai/ta && cd ta
npm ci
npm run build
node dist/cli.js            # run your build
npm test                    # unit tests (clean environment: no TA_* / PI_* variables leak in)
npm run check               # typecheck + build + tests + smoke, what CI runs
```

Node 22 or newer. Tests run on Linux, Windows and macOS in CI.

## Pull requests

- One change per pull request, with a test when behaviour changes.
- Keep behaviour people rely on unless the change is the point; say so in the description.
- No secrets, private hosts or personal paths in code, tests or commit messages (CI scans for them).
- Commits need a verified email GitHub accepts (your noreply address is fine).

## Good first issues

Issues labelled [good first issue](https://github.com/dev0psai/ta/labels/good%20first%20issue) are small and
self-contained. Many are pieces of pi's extension API that ta does not have yet (see README,
"Extensions and packages").

## Security

Report security problems privately: https://github.com/dev0psai/ta/security/advisories/new
