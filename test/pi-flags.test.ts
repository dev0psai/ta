// pi 1.10 CLI flags, env variables and settings that tim-agent now honours.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchPatterns, parseArgs, selectTools } from "../src/args.ts";
import { listSessions, loadTemplates } from "../src/commands.ts";
import { sessionsLocation, sessionsRoot } from "../src/config.ts";
import { idleTimeoutMs } from "../src/http.ts";
import { cwdDirName, findSessionFile, SessionStore } from "../src/session.ts";
import { skillsFromPath } from "../src/skills.ts";
import { isTrusted } from "../src/user-settings.ts";

test("pi short flags and value flags parse", () => {
	const a = parseArgs(["-nt", "-nbt", "-ne", "-ns", "-np", "-nc", "-xt", "web_*", "-e", "x.ts", "-e", "y", "--skill", "s", "--prompt-template", "p", "--theme", "t.json", "--use-theme", "light", "--no-themes", "--offline", "--verbose", "-a", "--session-dir", "d", "--agent-dir", "ad", "--models", "a,b*", "--api-key", "k", "--system-prompt", "sp", "--tui-mode", "regular"]);
	assert.equal(a.noTools, true);
	assert.equal(a.noBuiltinTools, true);
	assert.equal(a.noExtensions && a.noSkills && a.noPromptTemplates && a.noContextFiles, true);
	assert.equal(a.excludeTools, "web_*");
	assert.deepEqual(a.extensions, ["x.ts", "y"]);
	assert.deepEqual([a.skills, a.promptTemplates, a.themes], [["s"], ["p"], ["t.json"]]);
	assert.equal(a.useTheme, "light");
	assert.equal(a.approve, true);
	assert.equal(parseArgs(["-na"]).approve, false);
	assert.deepEqual([a.sessionDir, a.agentDir, a.models, a.apiKey, a.systemPrompt, a.tuiMode], ["d", "ad", "a,b*", "k", "sp", "regular"]);
	assert.deepEqual(parseArgs(["--export", "f.jsonl", "o.html"]).export, { file: "f.jsonl", output: "o.html" });
	assert.deepEqual(parseArgs(["--export", "f.jsonl"]).export, { file: "f.jsonl", output: undefined });
});

test("-t is pi's --tools, but a thinking level keeps the old meaning", () => {
	assert.equal(parseArgs(["-t", "read,bash"]).tools, "read,bash");
	assert.equal(parseArgs(["-t", "high"]).thinking, "high");
	assert.equal(parseArgs(["-t", "high"]).tools, undefined);
});

test("--model name:level and --provider", () => {
	const a = parseArgs(["-m", "main:low"]);
	assert.deepEqual([a.model, a.thinking], ["main", "low"]);
	assert.equal(parseArgs(["-m", "main:low", "--thinking", "max"]).thinking, "max");
	assert.equal(parseArgs(["--provider", "dashscope", "-m", "qwen"]).model, "dashscope/qwen");
	assert.equal(parseArgs(["--provider", "litellm", "-m", "main"]).model, "main");
	assert.throws(() => parseArgs(["--provider", "x"]), /needs --model/);
});

test("session flag conflicts and id rules (pi)", () => {
	assert.throws(() => parseArgs(["--session-id", "a1", "-c"]), /cannot be combined/);
	assert.throws(() => parseArgs(["--fork", "x", "--no-session"]), /cannot be combined/);
	assert.throws(() => parseArgs(["--session-id", "-bad"]), /needs a value|letters/);
	assert.throws(() => parseArgs(["--session-id", "bad-"]), /letters/);
	assert.equal(parseArgs(["--session-id", "my.id_1"]).sessionId, "my.id_1");
});

test("--tools +name adds to the default set, plain names replace it", () => {
	const all = ["read", "bash", "edit", "write", "web_search"];
	const defaults = ["read", "bash", "edit"];
	assert.deepEqual(selectTools(all, "+web_search,-edit", undefined, defaults), ["read", "bash", "web_search"]);
	assert.deepEqual(selectTools(all, "read,write", undefined, defaults), ["read", "write"]);
	assert.deepEqual(selectTools(all, undefined, "web_*", defaults), ["read", "bash", "edit"]);
});

test("--models patterns: globs, exact, substring, :level suffix", () => {
	const ids = ["main", "qwen-auto", "qwen-fast", "dashscope/qwen3", "opencode-go/glm"];
	assert.deepEqual(matchPatterns(ids, "qwen-*"), ["qwen-auto", "qwen-fast"]);
	assert.deepEqual(matchPatterns(ids, "main:high,dashscope/*"), ["main", "dashscope/qwen3"]);
	assert.deepEqual(matchPatterns(ids, "glm"), ["opencode-go/glm"]);
	assert.deepEqual(matchPatterns(ids, "nothing"), []);
});

test("session dir: --session-dir / env / setting, flat layout, lookup and listing", () => {
	const base = mkdtempSync(join(tmpdir(), "ta-sd-"));
	const env = { PI_CODING_AGENT_DIR: join(base, "agent") } as NodeJS.ProcessEnv;
	assert.deepEqual(sessionsLocation(env, base), { root: join(base, "agent", "sessions"), flat: false });
	mkdirSync(join(base, "agent"), { recursive: true });
	writeFileSync(join(base, "agent", "settings.json"), JSON.stringify({ sessionDir: "rel" }));
	assert.deepEqual(sessionsLocation(env, base), { root: join(base, "rel"), flat: true });
	env.PI_CODING_AGENT_SESSION_DIR = join(base, "envdir");
	assert.equal(sessionsLocation(env, base).root, join(base, "envdir"));
	env.TIM_AGENT_SESSION_DIR = join(base, "flagdir");
	const root = sessionsRoot(env, base);
	assert.equal(root, join(base, "flagdir"));
	// Flat: the file goes straight into the root; found by id; listed for its cwd only.
	const s = SessionStore.create(root, "/work/a", { id: "fixed-id-1" });
	assert.equal(s.path.startsWith(join(root, "2")), true);
	s.appendMessage({ role: "user", content: "hello", timestamp: 1 } as never);
	const other = SessionStore.create(root, "/work/b");
	other.appendMessage({ role: "user", content: "hi", timestamp: 1 } as never);
	assert.equal(findSessionFile(root, "fixed-id-1"), s.path);
	assert.deepEqual(listSessions(root, "/work/a", { dirName: cwdDirName("/work/a"), cacheFile: false }).map((i) => i.id), ["fixed-id-1"]);
	assert.equal(listSessions(root, "/work/a", { all: true, cacheFile: false }).length, 2);
});

test("--skill and --prompt-template load single files and folders", () => {
	const d = mkdtempSync(join(tmpdir(), "ta-res-"));
	mkdirSync(join(d, "sk", "zebra"), { recursive: true });
	writeFileSync(join(d, "sk", "zebra", "SKILL.md"), "---\nname: zebra\ndescription: zebra facts\n---\nbody");
	assert.deepEqual(skillsFromPath(join(d, "sk")).map((s) => s.name), ["zebra"]);
	assert.deepEqual(skillsFromPath(join(d, "sk", "zebra", "SKILL.md")).map((s) => s.name), ["zebra"]);
	writeFileSync(join(d, "magic.md"), "---\ndescription: m\n---\nhi $1");
	const agent = join(d, "agent");
	mkdirSync(join(agent, "prompts"), { recursive: true });
	writeFileSync(join(agent, "prompts", "found.md"), "x");
	assert.deepEqual(loadTemplates(agent, d, [join(d, "magic.md")]).map((t) => t.name), ["found", "magic"]);
	// -np: discovery off, explicit paths still load.
	assert.deepEqual(loadTemplates(agent, d, ["magic.md"], false).map((t) => t.name), ["magic"]);
});

test("-a / -na override project trust for the run", () => {
	const cfg = mkdtempSync(join(tmpdir(), "ta-trust-"));
	const agent = join(cfg, "agent");
	assert.equal(isTrusted("/p", { TIM_AGENT_CONFIG_DIR: cfg, PI_CODING_AGENT_DIR: agent } as never), false);
	// pi's trust.json counts too.
	mkdirSync(agent, { recursive: true });
	writeFileSync(join(agent, "trust.json"), JSON.stringify({ "/p": true, "/q": false }));
	assert.equal(isTrusted("/p", { TIM_AGENT_CONFIG_DIR: cfg, PI_CODING_AGENT_DIR: agent } as never), true);
	assert.equal(isTrusted("/q", { TIM_AGENT_CONFIG_DIR: cfg, PI_CODING_AGENT_DIR: agent } as never), false);
	assert.equal(isTrusted("/p", { TIM_AGENT_CONFIG_DIR: cfg, PI_CODING_AGENT_DIR: agent, TIM_AGENT_TRUST: "0" } as never), false);
	assert.equal(isTrusted("/p", { TIM_AGENT_CONFIG_DIR: cfg, TIM_AGENT_TRUST: "1" } as never), true);
	assert.equal(isTrusted("/p", { TIM_AGENT_CONFIG_DIR: cfg, TIM_AGENT_TRUST: "0" } as never), false);
});

test("httpIdleTimeoutMs parsing (pi)", () => {
	assert.equal(idleTimeoutMs("disabled"), 0);
	assert.equal(idleTimeoutMs(900000), 900000);
	assert.equal(idleTimeoutMs("60000"), 60000);
	assert.equal(idleTimeoutMs(-1), undefined);
	assert.equal(idleTimeoutMs(""), undefined);
});

test("/update relaunch keeps run flags, swaps the session choice", async () => {
	const { relaunchArgs, prefixOf } = await import("../src/selfupdate.ts");
	assert.deepEqual(relaunchArgs(["-m", "main", "-c", "--tools", "read", "hello", "@f.txt"], "abc"), ["-m", "main", "--tools", "read", "--session", "abc"]);
	assert.deepEqual(relaunchArgs(["--session", "old", "-n", "x", "--no-mcp", "-p", "q"], "new"), ["--no-mcp", "--session", "new"]);
	assert.deepEqual(relaunchArgs(["--no-session", "-nt"], undefined), ["-nt"]);
	assert.equal(prefixOf("/Users/t/.local/node/lib/node_modules/tim-agent"), "/Users/t/.local/node");
	assert.equal(prefixOf("/Users/t/tim-agent"), undefined);
});

test("read: pi's 2000-line / 50KB window, never a hole in the middle", async () => {
	const { readWindow } = await import("../src/tools.ts");
	const many = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join("\n");
	const a = readWindow(many);
	assert.match(a, /^line 1\n/);
	assert.match(a, /line 2000\n\n\[Showing lines 1-2000 of 5000\. Use offset=2001 to continue\.\]$/);
	assert.doesNotMatch(a, /omitted/);
	assert.match(readWindow(many, 4990), /line 5000$/);
	assert.match(readWindow(many, 10, 5), /^line 10\n[\s\S]*line 14\n\n\[4986 more lines in file\. Use offset=15 to continue\.\]$/);
	const wide = Array.from({ length: 300 }, () => "x".repeat(300)).join("\n");
	assert.match(readWindow(wide), /\(50KB limit\)\. Use offset=\d+ to continue/);
	assert.match(readWindow("a\nb\n", 9), /past the end/);
	assert.equal(readWindow("a\nb\n"), "a\nb");
});

test("keybindings.json: app actions remap, tui.* go to pi-tui, bad entries warn", async () => {
	const { loadKeybindings, isAction, keyText, tuiKeys } = await import("../src/keys.ts");
	const d = mkdtempSync(join(tmpdir(), "ta-kb-"));
	writeFileSync(join(d, "keybindings.json"), JSON.stringify({ "app.model.select": "ctrl+k", "app.thinking.cycle": [], "tui.editor.cursorLineStart": ["ctrl+b"], "tui.nope": "x", "app.suspend": "ctrl+z", "app.clear": 5 }));
	const w = loadKeybindings({ PI_CODING_AGENT_DIR: d } as never);
	assert.deepEqual(w.map((x) => x.replace(/.*: /, "")).sort(), ["app.clear must be a key or a list of keys", "unknown action tui.nope"].sort());
	assert.equal(isAction("\x0b", "app.model.select"), true);
	assert.equal(isAction("\x0c", "app.model.select"), false);
	assert.equal(isAction("\x1b[Z", "app.thinking.cycle"), false);
	assert.equal(keyText("app.model.select"), "Ctrl+K");
	assert.deepEqual(tuiKeys().getKeys("tui.editor.cursorLineStart" as never), ["ctrl+b"]);
	loadKeybindings({ PI_CODING_AGENT_DIR: join(d, "none") } as never);
	assert.equal(isAction("\x0c", "app.model.select"), true);
});

test("pi.exec: code, timeout kill, maxBuffer cut", async () => {
	const { execNoShell } = await import("../src/pi-ext.ts");
	const r = await execNoShell("sh", ["-c", "echo hi; echo err >&2; exit 3"]);
	assert.deepEqual([r.stdout, r.stderr, r.code, r.killed, r.truncated], ["hi\n", "err\n", 3, false, false]);
	const t = await execNoShell("sleep", ["5"], { timeout: 100 });
	assert.deepEqual([t.killed, t.code], [true, 143]);
	const b = await execNoShell("sh", ["-c", "yes | head -c 100000"], { maxBuffer: 1000 });
	assert.equal(b.truncated, true);
	assert.equal(b.stdout.length <= 1000, true);
	const missing = await execNoShell("definitely-not-a-command-xyz", []);
	assert.notEqual(missing.code, 0);
});

test("!command: pi's bashExecution text for the model", async () => {
	const { bashExecutionToText } = await import("../src/run.ts");
	const base = { role: "bashExecution" as const, command: "ls", output: "a\nb", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 };
	assert.equal(bashExecutionToText(base), "Ran `ls`\n```\na\nb\n```");
	assert.equal(bashExecutionToText({ ...base, output: "" }), "Ran `ls`\n(no output)");
	assert.match(bashExecutionToText({ ...base, exitCode: 3 }), /Command exited with code 3$/);
	assert.match(bashExecutionToText({ ...base, cancelled: true, exitCode: 143 }), /\(command cancelled\)$/);
	assert.match(bashExecutionToText({ ...base, truncated: true }), /\[Output truncated\]$/);
});

test("pi SYSTEM.md replaces the base prompt; the trusted project's wins", async () => {
	const { systemMdBase } = await import("../src/prompt.ts");
	const d = mkdtempSync(join(tmpdir(), "ta-sys-"));
	const agent = join(d, "agent");
	mkdirSync(join(d, "proj", ".pi"), { recursive: true });
	mkdirSync(agent);
	assert.equal(systemMdBase(join(d, "proj"), agent, true), undefined);
	writeFileSync(join(agent, "SYSTEM.md"), "GLOBAL BASE");
	assert.equal(systemMdBase(join(d, "proj"), agent, true), "GLOBAL BASE");
	writeFileSync(join(d, "proj", ".pi", "SYSTEM.md"), "PROJECT BASE");
	assert.equal(systemMdBase(join(d, "proj"), agent, true), "PROJECT BASE");
	assert.equal(systemMdBase(join(d, "proj"), agent, false), "GLOBAL BASE");
});

test("self-update on Windows: npm prefix without lib/, and the running package is moved aside (EBUSY fix)", async () => {
	const { prefixOf, packageDir, moveAsideForUpdate } = await import("../src/selfupdate.ts");
	assert.equal(prefixOf("C:\\Users\\t\\AppData\\Roaming\\npm\\node_modules\\tim-agent", "win32"), "C:\\Users\\t\\AppData\\Roaming\\npm");
	assert.equal(prefixOf("/opt/homebrew/lib/node_modules/tim-agent", "darwin"), "/opt/homebrew");
	assert.equal(prefixOf("/x/node_modules/tim-agent", "darwin"), undefined, "Unix needs the lib/ level");
	assert.equal(moveAsideForUpdate("/nowhere", "darwin"), undefined, "only Windows moves aside");
	const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const prefix = mkdtempSync(join(tmpdir(), "upd-"));
	const pkg = join(prefix, "node_modules", "tim-agent");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(join(pkg, "package.json"), '{"version":"1.0.0"}');
	mkdirSync(join(prefix, "node_modules", "tim-agent.old-1"), { recursive: true }); // a leftover
	const aside = moveAsideForUpdate(prefix, "win32");
	assert.ok(aside && existsSync(join(aside, "package.json")), "old package moved aside intact");
	assert.equal(existsSync(pkg), false, "npm gets an empty slot");
	assert.equal(packageDir(prefix, "win32", "tim-agent"), pkg);
	assert.deepEqual(readdirSync(join(prefix, "node_modules")).filter((f) => f.startsWith("tim-agent")), [aside!.split(/[\\/]/).pop()], "earlier leftovers removed");
});

test("self-update finds npm on Windows (npm.cmd cannot be execFile'd): npm-cli.js next to node.exe", async () => {
	const { npmFor } = await import("../src/selfupdate.ts");
	const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const nodeDir = mkdtempSync(join(tmpdir(), "nodejs-"));
	const cli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
	mkdirSync(join(nodeDir, "node_modules", "npm", "bin"), { recursive: true });
	writeFileSync(cli, "");
	const prefix = mkdtempSync(join(tmpdir(), "prefix-"));
	assert.deepEqual(npmFor(prefix, "win32", join(nodeDir, "node.exe")), { cmd: join(nodeDir, "node.exe"), args: [cli] });
	assert.deepEqual(npmFor(prefix, "win32", join(mkdtempSync(join(tmpdir(), "x-")), "node.exe")), { cmd: "npm.cmd", args: [] });
	assert.deepEqual(npmFor(prefix, "darwin", "/x/node"), { cmd: "npm", args: [] });
});

test("no models.json: ta starts on the signed-in built-in providers (first run on a clean machine)", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { Runtime } = await import("../src/run.ts");
	const dir = mkdtempSync(join(tmpdir(), "nolitellm-"));
	// A real pi-ai built-in (no request is made): its model ids are what a signed-in user gets.
	const { builtinProviderList } = await import("../src/auth.ts");
	const p = (await builtinProviderList()).find((x: { id: string }) => x.id === "anthropic")!;
	const builtins = [{ id: p.id, name: p.name, provider: p, models: p.getModels().map((m: { id: string; name: string; contextWindow: number; maxTokens: number; reasoning: boolean }) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: m.reasoning, input: ["text"] })) }];
	const warns: string[] = [];
	const rt = new Runtime({ cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir, TIM_AGENT_MODELS: join(dir, "missing.json"), TIM_AGENT_HINDSIGHT: "0", TIM_AGENT_PLUGINS: "" } as never, builtinProviders: builtins as never, log: (m: string) => warns.push(m) });
	assert.equal(rt.provider, undefined, "no home provider to talk to");
	assert.match(String(rt.modelId), /^anthropic\//, "falls back to a signed-in provider");
	assert.ok(rt.modelIds().some((id: string) => String(id).startsWith("anthropic/")));
	// web tools come from the home provider's baseUrl: without LiteLLM there is no web_search.
	assert.ok(!JSON.stringify(rt.modelIds()).includes("main"));
	assert.ok(warns.some((w) => /LiteLLM|models\.json/.test(w)), "says how to add LiteLLM");
});

test("no models.json and nothing signed in: a clear message, not a file error", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { Runtime } = await import("../src/run.ts");
	const dir = mkdtempSync(join(tmpdir(), "nouser-"));
	assert.throws(
		() => new Runtime({ cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir, TIM_AGENT_MODELS: join(dir, "missing.json"), TIM_AGENT_HINDSIGHT: "0", TIM_AGENT_PLUGINS: "" } as never, builtinProviders: [] as never, log: () => {} }),
		(e: Error) => /auth login/.test(e.message) && !/ENOENT/.test(e.message),
	);
});

test("update check: one shared binary - only a newer release counts, and another install with it means restart", async () => {
	const { checkUpdate, runningPackage } = await import("../src/update.ts");
	const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const fetchers = [async () => "v0.8.59"];
	const env = { TIM_AGENT_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv;
	const now = Date.now();
	// Running the latest: nothing to say, however often it is asked.
	assert.equal(await checkUpdate("0.8.59", env, fetchers, now, true), undefined);
	assert.equal(await checkUpdate("0.8.59", env, fetchers, now, true), undefined);
	// Older: a real update.
	assert.equal((await checkUpdate("0.8.58", env, fetchers, now, true))?.version, "0.8.59");
	// Another install of this machine already has 0.8.59: this tab is on an old copy -> restart.
	const dir = (v: string) => {
		const d = mkdtempSync(join(tmpdir(), "inst-"));
		writeFileSync(join(d, "package.json"), JSON.stringify({ version: v }));
		return d;
	};
	const old = dir("0.8.58"), newd = dir("0.8.59");
	const u = await checkUpdate("0.8.58", env, fetchers, now, true, { runningDir: newd });
	assert.equal(u?.runningOldCopy, true);
	assert.match(u!.notice, /installed.*restart/i);
	assert.equal((await checkUpdate("0.8.58", env, fetchers, now, true, { runningDir: old }))?.runningOldCopy, undefined);
	assert.equal(runningPackage(newd)?.version, "0.8.59");
	assert.equal(runningPackage(join(newd, "nope")), undefined);
});

test("installDir: a real file path, not the URL pathname (/update relaunch on Windows ran node on '/C:/…')", async () => {
	const { installDir } = await import("../src/tui.ts");
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const dir = installDir();
	assert.ok(existsSync(join(dir, "package.json")), dir);
	assert.ok(!/^\/[A-Za-z]:/.test(dir), `no '/C:' pathname form: ${dir}`);
	if (process.platform === "win32") assert.equal(installDir("file:///C:/x/tim-agent/dist/tui.js"), "C:\\x\\tim-agent");
	else assert.equal(installDir("file:///opt/x/tim-agent/dist/tui.js"), "/opt/x/tim-agent");
});

test("self-update knows Homebrew installs: keg paths, current keg via opt/, PATH discovery, npm leftovers keep brew's bin", async () => {
	const { brewOf, currentPackageDir, allInstalls, binTakenOver, installs } = await import("../src/selfupdate.ts");
	const { mkdtempSync: mk, mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const mkdtempSync = (p: string) => realpathSync(mk(p)); // macOS: /var is /private/var
	if (process.platform === "win32") return; // Homebrew paths are Unix paths
	assert.deepEqual(brewOf("/opt/homebrew/Cellar/tim-agent/0.8.65/libexec/node_modules/tim-agent"), { prefix: "/opt/homebrew", keg: "/opt/homebrew/Cellar/tim-agent/0.8.65", formula: "tim-agent" });
	assert.deepEqual(brewOf("/opt/homebrew/Cellar/ta/0.8.76/libexec/node_modules/tim-agent"), { prefix: "/opt/homebrew", keg: "/opt/homebrew/Cellar/ta/0.8.76", formula: "ta" });
	assert.equal(brewOf("/opt/homebrew/lib/node_modules/tim-agent"), undefined, "npm in the brew prefix is not a keg");
	// A prefix that has neither opt link: the keg's own formula (no host state involved).
	assert.equal(currentPackageDir("/nonexistent-prefix/Cellar/tim-agent/0.8.65/libexec/node_modules/tim-agent"), "/nonexistent-prefix/opt/tim-agent/libexec/node_modules/tim-agent");
	assert.equal(currentPackageDir("/u/.local/node/lib/node_modules/tim-agent"), "/u/.local/node/lib/node_modules/tim-agent");
	// A brew prefix whose bin/tim-agent is Homebrew's, plus the old npm copy in the same prefix.
	const pre = mkdtempSync(join(tmpdir(), "brew-"));
	const keg = join(pre, "Cellar", "tim-agent", "0.8.65");
	mkdirSync(join(keg, "bin"), { recursive: true });
	writeFileSync(join(keg, "bin", "ta"), "#!/bin/sh\n");
	const npmPkg = join(pre, "lib", "node_modules", "tim-agent");
	mkdirSync(join(npmPkg, "dist"), { recursive: true });
	writeFileSync(join(npmPkg, "dist", "cli.js"), "");
	mkdirSync(join(pre, "bin"));
	symlinkSync(join("..", "Cellar", "tim-agent", "0.8.65", "bin", "ta"), join(pre, "bin", "tim-agent"));
	const npmOnly = mkdtempSync(join(tmpdir(), "npm-"));
	mkdirSync(join(npmOnly, "lib", "node_modules", "tim-agent", "dist"), { recursive: true });
	writeFileSync(join(npmOnly, "lib", "node_modules", "tim-agent", "dist", "cli.js"), "");
	mkdirSync(join(npmOnly, "bin"));
	symlinkSync(join("..", "lib", "node_modules", "tim-agent", "dist", "cli.js"), join(npmOnly, "bin", "tim-agent"));
	// A tab still running the old npm copy in the brew prefix: npm there, brew from PATH, npm-only too.
	const r = allInstalls({ PATH: [join(npmOnly, "bin"), join(pre, "bin")].join(":") }, npmPkg);
	assert.deepEqual(r, { npm: [pre, npmOnly], brew: [pre] });
	assert.deepEqual(installs({ PATH: join(pre, "bin") }, npmPkg), [pre], "installs() stays npm-only");
	assert.equal(binTakenOver(pre), true, "brew owns bin/tim-agent: update the npm leftover with --no-bin-links");
	assert.equal(binTakenOver(npmOnly), false);
	// An old tab's npm /update took bin/tim-agent back: still a brew install, via opt/tim-agent.
	const { rmSync } = await import("node:fs");
	rmSync(join(pre, "bin", "tim-agent"));
	symlinkSync(join("..", "lib", "node_modules", "tim-agent", "dist", "cli.js"), join(pre, "bin", "tim-agent"));
	assert.deepEqual(allInstalls({ PATH: join(pre, "bin") }, npmPkg), { npm: [pre], brew: [] }, "no opt link: npm only");
	mkdirSync(join(pre, "opt"));
	symlinkSync(join("..", "Cellar", "tim-agent", "0.8.65"), join(pre, "opt", "tim-agent"));
	assert.deepEqual(allInstalls({ PATH: join(pre, "bin") }, npmPkg), { npm: [pre], brew: [pre] }, "keg present: brew upgrades it too");
});

test("self-update keeps Homebrew's bin links when updating the npm leftover in the same prefix (npm removes them even with --no-bin-links)", async () => {
	if (process.platform === "win32") return;
	const { keepBinLinks } = await import("../src/selfupdate.ts");
	const { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, rmSync, existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const pre = mkdtempSync(join(tmpdir(), "brew-"));
	mkdirSync(join(pre, "bin"));
	const brewTa = join("..", "Cellar", "tim-agent", "0.8.66", "bin", "ta");
	symlinkSync(brewTa, join(pre, "bin", "ta"));
	symlinkSync(join("..", "Cellar", "tim-agent", "0.8.66", "bin", "tim-agent"), join(pre, "bin", "tim-agent"));
	const restore = keepBinLinks(pre);
	rmSync(join(pre, "bin", "ta")); // what npm i -g --no-bin-links did
	rmSync(join(pre, "bin", "tim-agent"));
	symlinkSync(join("..", "lib", "node_modules", "tim-agent", "dist", "cli.js"), join(pre, "bin", "tim-agent")); // or took it back
	restore();
	assert.equal(readlinkSync(join(pre, "bin", "ta")), brewTa);
	assert.equal(readlinkSync(join(pre, "bin", "tim-agent")), join("..", "Cellar", "tim-agent", "0.8.66", "bin", "tim-agent"));
	const empty = mkdtempSync(join(tmpdir(), "nobin-"));
	keepBinLinks(empty)();
	assert.equal(existsSync(join(empty, "bin", "ta")), false, "nothing to restore: nothing created");
});

test("cleanupKegs removes old Homebrew versions nothing runs from; keeps the current keg and kegs in use", async () => {
	if (process.platform === "win32") return;
	const { cleanupKegs } = await import("../src/selfupdate.ts");
	const { mkdtempSync, mkdirSync, symlinkSync, realpathSync, existsSync, readdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const pre = realpathSync(mkdtempSync(join(tmpdir(), "kegs-")));
	const cellar = join(pre, "Cellar", "tim-agent");
	for (const v of ["0.8.65", "0.8.66", "0.8.67", "0.8.68"]) mkdirSync(join(cellar, v, "libexec"), { recursive: true });
	mkdirSync(join(pre, "opt"));
	symlinkSync(join("..", "Cellar", "tim-agent", "0.8.68"), join(pre, "opt", "tim-agent"));
	const ps = [
		`/opt/homebrew/opt/node/bin/node --max-semi-space-size=1 ${cellar}/0.8.66/libexec/node_modules/tim-agent/dist/cli.js --session x`,
		`/bin/zsh`,
		`node ${cellar}/0.8.6/x`, // a prefix of 0.8.65's name: must not keep 0.8.65 alive
	].join("\n");
	assert.deepEqual(cleanupKegs(pre, ps).sort(), ["0.8.65", "0.8.67"]);
	assert.deepEqual(readdirSync(cellar).sort(), ["0.8.66", "0.8.68"], "the tab's keg and the current keg stay");
	assert.deepEqual(cleanupKegs(join(pre, "nowhere"), ""), [], "no brew install: nothing");
	assert.ok(existsSync(join(cellar, "0.8.68")));
});

test("pinDependencies: skipped without a shrinkwrap (older releases); with one it runs npm ci in the package, without install scripts", async () => {
	const { pinDependencies } = await import("../src/selfupdate.ts");
	const { mkdtempSync, writeFileSync, readFileSync, existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const pkg = mkdtempSync(join(tmpdir(), "pin-"));
	const log = join(pkg, "calls.txt");
	// A fake npm: records its arguments and working dir.
	const fake = join(pkg, "fake-npm.mjs");
	writeFileSync(fake, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, process.cwd() + " " + process.argv.slice(2).join(" ") + "\\n");`);
	await pinDependencies({ cmd: process.execPath, args: [fake] }, pkg);
	assert.equal(existsSync(log), false, "no shrinkwrap: npm not run");
	writeFileSync(join(pkg, "npm-shrinkwrap.json"), "{}");
	await pinDependencies({ cmd: process.execPath, args: [fake] }, pkg);
	const call = readFileSync(log, "utf8").trim();
	assert.ok(call.endsWith("ci --omit=dev --ignore-scripts --no-fund --no-audit"), call);
	assert.ok(call.startsWith(pkg) || call.includes("pin-"), "runs inside the installed package");
});

test("Homebrew: formula ta in tap dev0psai/ta; the old tim-agent formula is retired only when no process runs from it", async () => {
	const { BREW_TAP, BREW_FORMULA, OLD_FORMULA, OLD_BREW_TAPS, kegTap, optDir, retireOldFormula, currentPackageDir } = await import("../src/selfupdate.ts");
	assert.equal(BREW_TAP, "dev0psai/ta");
	assert.equal(BREW_FORMULA, "ta");
	assert.equal(OLD_FORMULA, "tim-agent");
	assert.deepEqual(OLD_BREW_TAPS, ["dev0psai/tim-agent", "bikboy/tim-agent"]);
	if (process.platform === "win32") return;
	const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const pre = realpathSync(mkdtempSync(join(tmpdir(), "rcpt-")));
	assert.equal(kegTap(pre), undefined, "no keg");
	assert.equal(optDir(pre), undefined);
	// Old formula only.
	mkdirSync(join(pre, "Cellar", "tim-agent", "0.8.75"), { recursive: true });
	mkdirSync(join(pre, "opt"));
	symlinkSync(join("..", "Cellar", "tim-agent", "0.8.75"), join(pre, "opt", "tim-agent"));
	writeFileSync(join(pre, "Cellar", "tim-agent", "0.8.75", "INSTALL_RECEIPT.json"), JSON.stringify({ source: { tap: "dev0psai/tim-agent" } }));
	assert.equal(kegTap(pre), "dev0psai/tim-agent");
	assert.equal(currentPackageDir(join(pre, "Cellar", "tim-agent", "0.8.75", "libexec", "node_modules", "tim-agent")), join(pre, "opt", "tim-agent", "libexec", "node_modules", "tim-agent"));
	const calls: string[][] = [];
	const brew = async (a: string[]) => (calls.push(a), a[0] === "tap" ? "dev0psai/tim-agent\ndev0psai/ta\n" : "");
	assert.equal(await retireOldFormula(pre, { ps: "", brew }), "", "no ta formula yet: nothing retired");
	// ta installed next to it.
	mkdirSync(join(pre, "Cellar", "ta", "0.8.76"), { recursive: true });
	symlinkSync(join("..", "Cellar", "ta", "0.8.76"), join(pre, "opt", "ta"));
	assert.equal(optDir(pre), join(pre, "opt", "ta"), "ta wins");
	assert.equal(currentPackageDir(join(pre, "Cellar", "tim-agent", "0.8.75", "libexec", "node_modules", "tim-agent")), join(pre, "opt", "ta", "libexec", "node_modules", "tim-agent"), "an old tab relaunches on the ta keg");
	const tab = `node --max-semi-space-size=1 ${join(pre, "Cellar", "tim-agent", "0.8.75")}/libexec/node_modules/tim-agent/dist/cli.js --session x`;
	assert.equal(await retireOldFormula(pre, { ps: tab, brew }), "kept", "a tab still runs the old formula");
	assert.deepEqual(calls, []);
	assert.equal(await retireOldFormula(pre, { ps: "/bin/zsh", brew }), "removed");
	assert.deepEqual(calls, [["uninstall", "--force", "--ignore-dependencies", "tim-agent"], ["tap"], ["untap", "dev0psai/tim-agent"]]);
});

test("update is needed while any install is behind: an npm copy on another version, or Homebrew still on the old tim-agent formula", async () => {
	if (process.platform === "win32") return;
	const { installsBehind } = await import("../src/selfupdate.ts");
	const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const pkg = (dir: string, v: string) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, "package.json"), JSON.stringify({ version: v })));
	const npmA = realpathSync(mkdtempSync(join(tmpdir(), "npmA-")));
	const npmB = realpathSync(mkdtempSync(join(tmpdir(), "npmB-")));
	pkg(join(npmA, "lib", "node_modules", "tim-agent"), "0.8.77");
	pkg(join(npmB, "lib", "node_modules", "tim-agent"), "0.8.76");
	assert.deepEqual(installsBehind({ npm: [npmA, npmB], brew: [] }, "0.8.77"), [npmB], "only the old npm copy");
	// Homebrew: ta current, but the old formula is still installed -> behind (it still has to be moved/retired).
	const brew = realpathSync(mkdtempSync(join(tmpdir(), "brew-")));
	pkg(join(brew, "Cellar", "ta", "0.8.77", "libexec", "node_modules", "tim-agent"), "0.8.77");
	mkdirSync(join(brew, "opt"));
	symlinkSync(join("..", "Cellar", "ta", "0.8.77"), join(brew, "opt", "ta"));
	mkdirSync(join(brew, "Cellar", "tim-agent", "0.8.75"), { recursive: true });
	assert.deepEqual(installsBehind({ npm: [], brew: [brew] }, "0.8.77"), [`${brew} (brew)`]);
	// Old formula gone: up to date.
	const { rmSync } = await import("node:fs");
	rmSync(join(brew, "Cellar", "tim-agent"), { recursive: true });
	assert.deepEqual(installsBehind({ npm: [npmA], brew: [brew] }, "0.8.77"), []);
	// Homebrew on the old formula only (no opt/ta): behind.
	const old = realpathSync(mkdtempSync(join(tmpdir(), "oldbrew-")));
	pkg(join(old, "Cellar", "tim-agent", "0.8.77", "libexec", "node_modules", "tim-agent"), "0.8.77");
	assert.deepEqual(installsBehind({ npm: [], brew: [old] }, "0.8.77"), [`${old} (brew)`]);
});

test("package rename (tim-agent -> ta): both names are found; the old package goes only when nothing runs from it", async () => {
	const { PKG_NAMES, prefixOf, packageDir, kegPackageDir, retireOldPackage } = await import("../src/selfupdate.ts");
	const { mkdtempSync, mkdirSync, writeFileSync, realpathSync, existsSync, utimesSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	assert.deepEqual([...PKG_NAMES], ["ta", "tim-agent"]);
	assert.equal(prefixOf("/u/.local/node/lib/node_modules/ta"), "/u/.local/node");
	assert.equal(prefixOf("/u/.local/node/lib/node_modules/tim-agent"), "/u/.local/node");
	if (process.platform === "win32") return;
	const pre = realpathSync(mkdtempSync(join(tmpdir(), "ren-")));
	const pkg = (n: string, v: string) => (mkdirSync(join(pre, "lib", "node_modules", n), { recursive: true }), writeFileSync(join(pre, "lib", "node_modules", n, "package.json"), JSON.stringify({ name: n, version: v })));
	pkg("tim-agent", "0.8.80");
	assert.equal(packageDir(pre), join(pre, "lib", "node_modules", "tim-agent"), "only the old one installed");
	assert.equal(retireOldPackage(pre, "ta", { ps: "" }), "", "no ta yet: nothing to retire");
	pkg("ta", "0.8.81");
	assert.equal(packageDir(pre), join(pre, "lib", "node_modules", "ta"), "ta wins");
	const oldDir = join(pre, "lib", "node_modules", "tim-agent");
	// A tab running the old package by path.
	assert.equal(retireOldPackage(pre, "ta", { ps: `123 Tue Dec 29 10:00:00 2026 node ${oldDir}/dist/cli.js --session x` }), "kept");
	// A tab started through bin/ta before ta was installed (its command line shows only the bin path).
	const ta = join(pre, "lib", "node_modules", "ta", "package.json");
	utimesSync(ta, new Date(), new Date(Date.now()));
	assert.equal(retireOldPackage(pre, "ta", { ps: `124 Mon Dec 28 09:00:00 2026 node --max-semi-space-size=1 ${join(pre, "bin", "ta")} --session y` }), "kept");
	// The same tab started through a symlink to the prefix (~/.local/node -> node-v24…).
	const { symlinkSync } = await import("node:fs");
	mkdirSync(join(pre, "bin"), { recursive: true });
	const link = `${pre}-link`;
	symlinkSync(pre, link);
	assert.equal(retireOldPackage(pre, "ta", { ps: `125 Mon Dec 28 09:00:00 2026 node --max-semi-space-size=1 ${join(link, "bin", "tim-agent")} --session z` }), "kept", "symlinked prefix");
	// Nothing on the old package: removed.
	assert.equal(retireOldPackage(pre, "ta", { ps: "1 Thu Nov 12 15:04:18 2026 /sbin/launchd" }), "removed");
	assert.equal(existsSync(oldDir), false);
	// Homebrew keg: either name inside libexec.
	const keg = realpathSync(mkdtempSync(join(tmpdir(), "keg-")));
	mkdirSync(join(keg, "libexec", "node_modules", "tim-agent"), { recursive: true });
	writeFileSync(join(keg, "libexec", "node_modules", "tim-agent", "package.json"), "{}");
	assert.equal(kegPackageDir(keg), join(keg, "libexec", "node_modules", "tim-agent"));
	mkdirSync(join(keg, "libexec", "node_modules", "ta"), { recursive: true });
	writeFileSync(join(keg, "libexec", "node_modules", "ta", "package.json"), "{}");
	assert.equal(kegPackageDir(keg), join(keg, "libexec", "node_modules", "ta"));
});
