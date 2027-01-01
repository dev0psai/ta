# Cookbook

Short recipes. `ta --agent-dir` or `TA_AGENT_DIR` points at the data folder (default `~/.pi/agent`
if it exists, else `~/.config/ta/agent`); examples below write `models.json` there.

## A local llama.cpp model

```json
{
  "providers": {
    "litellm": {
      "name": "local",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "compat": { "supportsDeveloperRole": false, "supportsReasoningEffort": false },
      "models": [
        { "id": "qwen4-35b-a3b", "name": "Qwen4 35B (llama.cpp)", "reasoning": false, "contextWindow": 262144, "maxTokens": 8192 }
      ]
    }
  }
}
```

```bash
ta -m qwen4-35b-a3b "explain what this repo does"
```

`reasoning: true` plus `compat.supportsReasoningEffort: true` sends `reasoning_effort`; a server
that wants `chat_template_kwargs` instead uses `"thinkingFormat": "qwen"`. `ta --list-models` marks
models whose thinking level would not be sent.

## A LiteLLM router with aliases

```json
{
  "providers": {
    "litellm": {
      "name": "router",
      "baseUrl": "http://127.0.0.1:4000/v1",
      "api": "openai-completions",
      "apiKey": "!op read op://Private/litellm/key",
      "compat": { "supportsDeveloperRole": false, "supportsReasoningEffort": true },
      "models": [
        { "id": "main", "name": "main (fallback ladder)", "reasoning": true, "contextWindow": 1000000, "maxTokens": 32768 },
        { "id": "qwen-fast", "name": "qwen fast", "reasoning": true, "contextWindow": 262144, "maxTokens": 8192 }
      ]
    }
  }
}
```

`apiKey` starting with `!` runs the rest as a shell command (a password manager, a file read) the
first time a key is needed; `"$NAME"` takes an environment variable. Model names without a provider prefix (`main`) resolve on the home
provider, `litellm` by default; set `TA_HOME_PROVIDER=bifrost` (or `"homeProvider": "bifrost"` in
`~/.config/ta/settings.json`) to give the short names to another provider, e.g. when you keep the
same `main` ladder on both LiteLLM and Bifrost.

## Switch model mid-answer

While a reply streams: `Ctrl+P` / `Ctrl+N` cycle the scoped models, `Shift+Tab` cycles thinking, or
type `/model qwen-fast` / `/thinking high`. The switch applies from the next request of the same
run; text already streamed stays. `--models 'claude-*,qwen-*'` or `/scoped-models` limits what
cycling visits.

## An extension in twenty lines

`extensions/hello.ts` in the data folder (`~/.pi/agent/extensions/` or
`~/.config/ta/agent/extensions/`; a package installed with `ta install git:…` works too):

```ts
import { Type } from "@sinclair/typebox";

export default function (pi) {
  pi.registerTool({
    name: "repo_size",
    label: "Repo size",
    description: "Count tracked files",
    parameters: Type.Object({}),
    async execute() {
      const r = await pi.exec("git", ["ls-files"]);
      return { content: [{ type: "text", text: `${r.stdout.split("\n").filter(Boolean).length} files` }], details: {} };
    },
  });
  pi.on("session_start", (_e, ctx) => ctx.ui.setStatus("hello", "hello: on"));
}
```

Enable it with `/plugins on hello.ts` (from the next session), or in `~/.config/ta/plugins.json`
(`{"plugins": ["hello.ts"]}`; this list replaces the default one). To try a file without enabling
it: `ta -e ./hello.ts`. Extensions written for pi work unchanged; `/reload` picks up edits.

## An MCP server

`mcp.json` in the data folder:

```json
{
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"],
      "exposure": "deferred"
    }
  }
}
```

`exposure` decides what each request carries: `codemode` (default) and `deferred` keep the server's
tools out of the request until they are needed, `direct` declares them all. `/mcp` shows the state.

## Run ta inside tsm (session manager)

```bash
tsm new -C ~/code/project -n api        # new pane with ta
tsm ls                                  # panes, states (working / idle / done / blocked)
tsm send api "/model qwen-fast"         # type into the pane
tsm capture api --lines 20              # read its screen
tsm open <session-id>                   # resume a session in a pane
```

ta reports pane state over OSC 7501, so tsm and herdr show when a pane is working, waiting or done.
