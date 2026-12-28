import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { expandTemplate, exportSession, listSessions, loadTemplates, sessionInfo, splitArgs, treeRows } from "../src/commands.ts";
import { cwdDirName, SessionStore } from "../src/session.ts";
import { loadMcpConfig, mcpToolName, McpHub } from "../src/mcp.ts";
import { isTrusted, loadUserSettings, saveApiKey, savedApiKey, saveUserSettings, setTrusted } from "../src/user-settings.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "ta-cmd-"));
// Keep the /resume cache out of the real ~/.cache.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "ta-cmd-cache-"));
const msg = (role: string, text: string) => ({ role, content: role === "user" ? text : [{ type: "text", text }], timestamp: 1 }) as never;

test("templates: frontmatter, project overrides user, pi substitutions", () => {
	const agent = tmp();
	const cwd = tmp();
	mkdirSync(join(agent, "prompts"));
	mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
	writeFileSync(join(agent, "prompts", "review.md"), '---\ndescription: Review staged\nargument-hint: "[focus]"\n---\nReview. Focus on ${1:-correctness}.');
	writeFileSync(join(agent, "prompts", "plain.md"), "\n\nFirst line here\nmore");
	writeFileSync(join(cwd, ".pi", "prompts", "plain.md"), "project version $@");
	const t = loadTemplates(agent, cwd);
	assert.deepEqual(t.map((x) => x.name), ["plain", "review"]);
	assert.equal(t[1].description, "Review staged");
	assert.equal(t[1].argumentHint, "[focus]");
	assert.equal(t[0].body, "project version $@");
	assert.equal(expandTemplate(t[1].body, ""), "Review. Focus on correctness.");
	assert.equal(expandTemplate(t[1].body, '"API compat"'), "Review. Focus on API compat.");
	assert.equal(expandTemplate("$1|$2|$@|${@:2}|${@:1:2}|$ARGUMENTS|${@:-none}", "a b c"), "a|b|a b c|b c|a b|a b c|a b c");
	assert.equal(expandTemplate("${@:-none}", ""), "none");
	assert.deepEqual(splitArgs(`one "two three" doesn't 'x y'`), ["one", "two three", "doesn't", "x y"]);
});

test("sessions: info, listing per folder, fork/clone copies, tree, export", () => {
	const root = tmp();
	const cwd = "/work/proj";
	const s = SessionStore.create(root, cwd);
	s.setName("my work");
	const u1 = s.appendMessage(msg("user", "first question"));
	s.appendMessage(msg("assistant", "first answer"));
	const u2 = s.appendMessage(msg("user", "second question"));
	s.appendMessage(msg("assistant", "second answer"));
	const other = SessionStore.create(root, "/elsewhere");
	other.appendMessage(msg("user", "elsewhere q"));

	const i = sessionInfo(s.path)!;
	assert.equal(i.name, "my work");
	assert.equal(i.firstMessage, "first question");
	assert.equal(i.messages, 4);
	assert.deepEqual(listSessions(root, cwd, { dirName: cwdDirName(cwd) }).map((x) => x.id), [s.id]);
	assert.equal(listSessions(root, cwd, { all: true }).length, 2);

	// fork before the second question: copy holds the first exchange only, parentSession set
	const parentOfU2 = s.getEntries().find((e) => e.id === u2)!.parentId;
	const f = SessionStore.copyBranch(s, root, cwd, parentOfU2);
	assert.notEqual(f.id, s.id);
	assert.equal(f.header.parentSession, s.path);
	assert.deepEqual(f.contextMessages().map((m) => (m as { role: string }).role), ["user", "assistant"]);
	const reread = SessionStore.open(f.path);
	assert.equal(reread.contextMessages().length, 2);
	assert.equal(reread.settings().name, "my work");
	// clone = whole branch
	assert.equal(SessionStore.copyBranch(s, root, cwd).contextMessages().length, 4);

	// tree: move back to after the first answer, branch off
	s.setLeaf(s.getEntries().find((e) => e.id === u2)!.parentId);
	s.appendMessage(msg("user", "alternative question"));
	const onPath = new Set(s.branch().map((e) => e.id));
	const rows = treeRows(s.getEntries(), onPath, s.leafId);
	assert.equal(rows.length, 5);
	const alt = rows.find((r) => r.label === "alternative question")!;
	const old = rows.find((r) => r.label === "second question")!;
	assert.ok(alt.onPath && alt.isLeaf);
	assert.ok(!old.onPath);
	assert.ok(old.depth > alt.depth, "abandoned branch is indented");
	assert.deepEqual(s.contextMessages().map((m) => (m as { content: unknown }).content).slice(-1), ["alternative question"]);
	assert.ok(rows.findIndex((r) => r.id === u1) === 0);

	const dir = tmp();
	const html = exportSession({ cwd: dir, id: s.id, name: "my work", sessionPath: s.path, branch: s.branch() });
	const h = readFileSync(html, "utf8");
	assert.match(h, /alternative question/);
	assert.doesNotMatch(h, /second question/, "only the active branch");
	assert.match(h, /<title>my work<\/title>/);
	const jl = exportSession({ cwd: dir, id: s.id, sessionPath: s.path, branch: [], target: "copy.jsonl" });
	assert.equal(readFileSync(jl, "utf8"), readFileSync(s.path, "utf8"));
});

test("user settings, trust and saved key", () => {
	const env = { TIM_AGENT_CONFIG_DIR: tmp() } as NodeJS.ProcessEnv;
	assert.deepEqual(loadUserSettings(env), {});
	saveUserSettings({ theme: "pi", scopedModels: ["main", "qwen-auto"] }, env);
	saveUserSettings({ theme: undefined }, env);
	assert.deepEqual(loadUserSettings(env), { scopedModels: ["main", "qwen-auto"] });
	assert.equal(isTrusted("/p", env), false);
	setTrusted("/p", true, env);
	assert.equal(isTrusted("/p", env), true);
	setTrusted("/p", false, env);
	assert.equal(isTrusted("/p", env), false);
	assert.equal(savedApiKey(env), undefined);
	const p = saveApiKey("sk-test", env);
	assert.equal(savedApiKey(env), "sk-test");
	if (process.platform !== "win32") assert.equal((statSync(p).mode & 0o777).toString(8), "600");
});

test("mcp: config merge (project override, trust), tool naming, stdio server end to end", async () => {
	const agent = tmp();
	const cwd = tmp();
	const server = join(cwd, "srv.mjs");
	writeFileSync(
		server,
		`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "add-two", description: "adds", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } }] } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: String(m.params.arguments.a + m.params.arguments.b) }] } });
});`,
	);
	writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { calc: { command: process.execPath, args: [server] }, off: { command: "nope", enabled: false } } }));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { off: { enabled: true } } }));
	assert.equal(loadMcpConfig(agent, cwd, false).find((s) => s.name === "off")!.enabled, false);
	assert.equal(loadMcpConfig(agent, cwd, true).find((s) => s.name === "off")!.enabled, true, "trusted project override");
	assert.equal(mcpToolName("my-srv", "do.it"), "mcp__my_srv__do_it");

	const hub = new McpHub(loadMcpConfig(agent, cwd, false), process.env, cwd, new Set());
	await hub.connectAll();
	const st = hub.list();
	assert.equal(st.find((x) => x.name === "calc")!.state, "connected");
	assert.equal(st.find((x) => x.name === "off")!.state, "off");
	const tools = hub.tools();
	assert.deepEqual(tools.map((t) => t.name), ["mcp__calc__add_two"]);
	const r = (await tools[0].execute("1", { a: 2, b: 40 } as never)) as { content: Array<{ text: string }> };
	assert.equal(r.content[0].text, "42");
	hub.close();
});

test("treeRows on a very long session: iterative walk (no stack overflow) and same order as before", async () => {
	const { treeRows } = await import("../src/commands.ts");
	const n = 30000;
	const entries: Array<{ id: string; parentId: string | null; type: string; timestamp: string; message: { role: string; content: string } }> = [];
	for (let i = 0; i < n; i++) entries.push({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, type: "message", timestamp: new Date(i).toISOString(), message: { role: i % 2 ? "user" : "assistant", content: `m${i}` } });
	const rows = treeRows(entries as never, new Set(["e0"]), `e${n - 1}`, true);
	assert.equal(rows.length, n);
	assert.equal(rows[0]!.label, "m0");
	assert.equal(rows[n - 1]!.id, `e${n - 1}`);
	assert.ok(rows.every((r) => r.depth === 0), "a single chain has no indentation");
	// A split: active branch first, the other branch indented, subtree before the next sibling.
	const b = [
		{ id: "r", parentId: null, type: "message", timestamp: "0", message: { role: "user", content: "root" } },
		{ id: "a1", parentId: "r", type: "message", timestamp: "1", message: { role: "assistant", content: "active" } },
		{ id: "a2", parentId: "a1", type: "message", timestamp: "2", message: { role: "user", content: "active child" } },
		{ id: "o1", parentId: "r", type: "message", timestamp: "3", message: { role: "assistant", content: "other" } },
		{ id: "o2", parentId: "o1", type: "message", timestamp: "4", message: { role: "user", content: "other child" } },
	];
	const r2 = treeRows(b as never, new Set(["r", "a1", "a2"]), "a2");
	assert.deepEqual(r2.map((r) => [r.id, r.depth]), [["r", 0], ["a1", 0], ["a2", 0], ["o1", 1], ["o2", 1]]);
});
