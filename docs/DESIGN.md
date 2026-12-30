# Why ta (design notes)

ta is a terminal coding agent built around one idea: keep the model's job small, and keep the
human's terminal responsive. These notes say what that means in the code, so a change can be judged
against it.

## Small requests

- **Four core tools**: `bash`, `read`, `edit`, `write`. Everything else (MCP tools, web tools,
  codemode, extension tools) is opt-in, so the tool schema in every request stays tiny.
- **A short system prompt** (a few KB on the first request), built from rules files and skills that
  are relevant, not from the whole repo.
- **Compaction is normal**, not an error path: long sessions get summarised on thresholds that can
  be tuned per model (`reserveTokens`, `keepRecentTokens`, per-model overrides in settings).
- **Cheap lanes stay cheap**: a small model sees the same small request; routing lives in LiteLLM or
  llama.cpp, not in the prompt.

## The agent stops itself

- **Loop guard**: a tool call repeated with identical arguments is blocked from its second run; a
  call right after a block, or output that keeps adding nothing new, stops the run. Limits:
  `TA_MAX_REPEATS`, `TA_MAX_STALE`, `TA_MAX_TOOL_CALLS`.
- **One writer per session**: a transcript open in another ta/pi process is refused instead of being
  forked silently.

## No dialogs unless asked

- No Yes/No prompts by default, so headless (`-p`), RPC and scripted runs never hang.
- The risk gate is opt-in (`TA_CONFIRM=1`) and covers obviously destructive shell commands; it
  catches accidents, it is not a sandbox.

## Local-first routing

- `models.json` describes providers; aliases (`main`, `qwen-auto`, …) are resolved by a LiteLLM
  router or llama.cpp, where fallbacks and quotas live.
- ta warns when a model's thinking level never reaches the server (`compat.supportsReasoningEffort`,
  `compat.thinkingFormat`) instead of guessing a field the server may reject.
- Startup cost matters: only the providers and plugins a session needs are loaded.

## pi compatibility, not pi reimplementation

- Session files are pi's v3 JSONL, `models.json`/`settings.json`/`mcp.json` are pi's formats, and
  the extension API is pi's API: extensions, skills, prompts and themes move between the two.
- Where pi's API cannot be honoured (two events that need a cache warmer or a message-shaped system
  prompt), ta says so in the README rather than faking it.

## Updates are boring

- `ta update` / `/update` drives Homebrew, npm or the Windows installer, reopens the session on the
  new build, and cleans old kegs once no tab runs them.
- Releases are built and checked in CI: secrets scan, package-content check, `npm audit`, registry
  signatures, OSV, a pinned dependency tree, and a public tap that only holds the formula.
