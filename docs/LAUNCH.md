# Launch post (draft)

Drafts for sharing ta. Not published; edit before posting. Facts here match 0.10.0.

---

## Short version (dev.to / Reddit / Mastodon)

**ta — a coding agent for the terminal that keeps requests small**

ta (formerly tim-agent) is a terminal coding agent: it runs shell commands, reads and edits files,
and works with any OpenAI-compatible provider, a LiteLLM router, or a local llama.cpp model.

What makes it different:

- **Small requests.** Four core tools and a short system prompt, so the first request is a few KB
  and cheap lanes stay cheap. Everything else (MCP, web tools, your own tools) is opt-in.
- **It stops itself.** A model that repeats the same tool call, or keeps producing output that adds
  nothing, is told to stop and then stopped, instead of filling the context window.
- **No Yes/No prompts by default.** Headless (`ta -p`) and scripted runs never hang on a dialog. A
  built-in risk gate for destructive shell commands is opt-in (`TA_CONFIRM=1`).
- **pi compatible.** Session files (v3 JSONL), `models.json`, and the extension API are pi's;
  extensions, skills, prompts and themes move between the two. `ta install git:…` adds an extension
  package. All 77 of pi 1.10's example extensions load and run.
- **Switch model mid-answer.** `Ctrl+P`, `/model`, `/thinking` while a reply streams; the next
  request of the same run uses it.
- **Tested per provider.** Each provider was run as the only one configured (default model, a
  tool task, an image, thinking off/high) on macOS and Windows; the results and the bugs it found
  are in `docs/FIRST-RUN-TEST.md`.
- **Boring updates.** `ta update` drives Homebrew, npm or the Windows installer and reopens the
  session on the new build.

Install:

```bash
brew install dev0psai/ta/ta          # macOS / Linux
winget install DevOpsAI.ta           # Windows (once the winget package is accepted;
                                     # until then ta-X.Y.Z-setup.exe from the releases page)
```

```bash
ta auth login                        # or point models.json at your router / local model
ta "fix the failing test in this repo"
```

Docs: README (with a demo GIF), `docs/COOKBOOK.md`, `docs/COMPATIBILITY.md`.
Source: https://github.com/dev0psai/ta (MIT).

---

## Hacker News title options

- Show HN: ta – a terminal coding agent that keeps requests small
- Show HN: A coding agent that stops itself when it loops

## What to say if asked

- **How is it different from pi?** Same session format and extension API (ta loads pi extensions
  unchanged); ta adds a loop guard, an opt-in risk gate, self-updating installs, and a leaner
  default prompt. `docs/COMPATIBILITY.md` lists what is public API.
- **Why not MCP by default?** Tools in the schema cost tokens on every request; ta ships four and
  lets you add MCP servers when you need them. Their tools stay out of the request by default: the
  model searches for them or calls them from scripts.
- **Local models?** `models.json` + a llama.cpp or LiteLLM endpoint; `ta --list-models` shows what
  is reachable and warns when a model's thinking level never reaches the server.
- **Windows?** NSIS installer (`ta-X.Y.Z-setup.exe`) and a winget manifest; Node 22+ required.
- **Is it stable?** 0.10.x takes fixes only; the public surface is pinned by tests and 1.0 will be a stability
  promise (`docs/ROADMAP-1.0.md`).
