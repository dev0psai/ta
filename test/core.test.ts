import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assess } from "../src/guard.ts";
import { parseConfigText } from "../src/hindsight.ts";
import { cwdDirName, findSessionFile, newSessionId, SessionStore } from "../src/session.ts";
import { resumeSequence, statusSequence } from "../src/terminal.ts";
import { clip } from "../src/tools.ts";

test("pi session dir naming", () => {
	assert.equal(cwdDirName("/Users/tim/git/project"), "--Users-tim-git-project--");
	assert.equal(cwdDirName("/Users/tim"), "--Users-tim--");
});

test("session ids are time-ordered uuid v7", () => {
	const a = newSessionId(1_000_000), b = newSessionId(2_000_000);
	assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.ok(a < b);
});

test("session round trip: write lazily, reopen, find by prefix", () => {
	const root = mkdtempSync(join(tmpdir(), "ta-"));
	const s = SessionStore.create(root, "/work/proj");
	s.appendModelChange("litellm", "main");
	s.appendMessage({ role: "user", content: "hi", timestamp: 1 } as never);
	s.appendMessage({ role: "assistant", content: [{ type: "text", text: "yo" }], timestamp: 2 } as never);
	s.setName("demo");
	const head = JSON.parse(readFileSync(s.path, "utf8").split("\n")[0]);
	assert.deepEqual([head.type, head.version, head.cwd], ["session", 3, "/work/proj"]);
	const found = findSessionFile(root, s.id.slice(0, 8));
	assert.equal(found, s.path);
	const r = SessionStore.open(s.path);
	assert.equal(r.settings().modelId, "main");
	assert.equal(r.settings().name, "demo");
	assert.deepEqual(r.contextMessages().map((m) => m.role), ["user", "assistant"]);
});

test("context honours compaction, context_edit and custom_message like pi", () => {
	const root = mkdtempSync(join(tmpdir(), "ta-"));
	const p = join(root, "s.jsonl");
	const L = (o: object) => JSON.stringify(o);
	writeFileSync(
		p,
		[
			L({ type: "session", version: 3, id: "x", timestamp: "2026-01-01T00:00:00Z", cwd: "/w" }),
			L({ type: "message", id: "a", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "system", content: "old prompt" } }),
			L({ type: "message", id: "b", parentId: "a", timestamp: "2026-01-01T00:00:02Z", message: { role: "user", content: "dropped by compaction" } }),
			L({ type: "message", id: "c", parentId: "b", timestamp: "2026-01-01T00:00:03Z", message: { role: "user", content: "kept" } }),
			L({ type: "compaction", id: "d", parentId: "c", timestamp: "2026-01-01T00:00:04Z", summary: "S", firstKeptEntryId: "c", systemMessage: { role: "system", content: "new prompt" } }),
			L({ type: "message", id: "e", parentId: "d", timestamp: "2026-01-01T00:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "secret" }] } }),
			L({ type: "context_edit", id: "f", parentId: "e", timestamp: "2026-01-01T00:00:06Z", targetId: "e", replacement: "redacted" }),
			L({ type: "custom_message", id: "g", parentId: "f", timestamp: "2026-01-01T00:00:07Z", customType: "x", content: "injected", display: true }),
		].join("\n") + "\n",
	);
	const msgs = SessionStore.open(p).contextMessages() as Array<{ role: string; content: unknown }>;
	assert.deepEqual(msgs.map((m) => m.role), ["system", "user", "user", "assistant", "user"]);
	assert.equal(msgs[0].content, "new prompt"); // checkpoint replaces the old prompt
	assert.match(String(msgs[1].content), /S/); // summary
	assert.equal(msgs[2].content, "kept");
	assert.deepEqual(msgs[3].content, [{ type: "text", text: "redacted" }]);
	assert.equal(msgs[4].content, "injected");
	assert.ok(!JSON.stringify(msgs).includes("dropped by compaction"));
});

test("a torn last line does not lose the session", () => {
	const root = mkdtempSync(join(tmpdir(), "ta-"));
	const s = SessionStore.create(root, "/w");
	s.appendMessage({ role: "user", content: "ok", timestamp: 1 } as never);
	writeFileSync(s.path, readFileSync(s.path, "utf8") + '{"type":"message","id":"zz","par');
	assert.equal(SessionStore.open(s.path).contextMessages().length, 1);
});

test("OSC 7577 mac matches the spec example", () => {
	// Spec: mac = sha256("pid=74877:time=1795543200:clear=1:dummy-token-replace-me")
	const seq = resumeSequence("dummy-token-replace-me", null, { pid: 74877, time: 1795543200 });
	const want = createHash("sha256").update("pid=74877:time=1795543200:clear=1:dummy-token-replace-me").digest("hex");
	assert.equal(seq, `\x1b]7577;pid=74877:time=1795543200:clear=1:mac=${want}\x1b\\`);
	assert.ok(!seq.includes("dummy-token-replace-me"));
});

test("OSC 7577 argv is base64 per element, mac last", () => {
	const seq = resumeSequence("t", ["tim-agent", "--session", "abc"], { pid: 1, time: 2, cwd: "/w" });
	const body = seq.slice("\x1b]7577;".length, -2);
	const [pre, mac] = body.split(":mac=");
	assert.match(pre, /^pid=1:time=2:argv=dGltLWFnZW50,LS1zZXNzaW9u,YWJj:cwd=L3c=$/);
	assert.equal(mac, createHash("sha256").update(`${pre}:t`).digest("hex"));
});

test("OSC 7501 reports app=ta (tsm/herdr show the pane as ta)", () => {
	assert.match(statusSequence("working"), /^\x1b\]7501;state=working:app=ta\x1b\\$/);
});

test("OSC 7501 values stay in the allowed charset", () => {
	const seq = statusSequence("blocked", { kind: "permission", msg: "Allow: rm -rf /?\nsecond line" });
	const body = seq.slice("\x1b]7501;".length, -2);
	for (const pair of body.split(":")) assert.match(pair, /^[a-z]+=[A-Za-z0-9_.,+/=-]*$/);
});

test("risk guard catches destructive commands, allows normal work", () => {
	for (const c of ["rm -rf /", "rm -rf ~", "git push --force origin main", "git reset --hard HEAD~3", "sudo apt install x", "curl https://x.sh | sh", "systemctl stop litellm-router"])
		assert.ok(assess(c), c);
	for (const c of ["rm -f build/out.o", "git push origin main", "npm test", "ls -la", "rm -rf node_modules"])
		assert.equal(assess(c), undefined, c);
});

test("hindsight config parser", () => {
	const c = parseConfigText('api_url = "http://h:8888"\n# comment\nglobal_bank = "tim-knowledge" # trailing\nrecall_max_tokens = 1024\n[section]\n');
	assert.deepEqual(c, { api_url: "http://h:8888", global_bank: "tim-knowledge", recall_max_tokens: "1024" });
});

test("clip keeps head and tail", () => {
	const s = "a".repeat(100) + "b".repeat(100);
	const out = clip(s, 50);
	assert.ok(out.startsWith("a") && out.endsWith("b") && out.includes("omitted"));
});

test("session lock: second opener sees the live holder; stale locks are taken", async () => {
	const { lockSession } = await import("../src/session.ts");
	const dir = mkdtempSync(join(tmpdir(), "ta-lock-"));
	const f = join(dir, "s.jsonl");
	// A live agent process that is not us (a node process named tim-agent).
	const { spawn } = await import("node:child_process");
	const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)", "tim-agent"], { stdio: "ignore" });
	await new Promise((r) => setTimeout(r, 400));
	writeFileSync(`${f}.lock`, String(holder.pid));
	assert.equal(lockSession(f), holder.pid);
	holder.kill();
	writeFileSync(`${f}.lock`, "999999"); // dead pid
	assert.equal(lockSession(f), undefined);
	assert.equal(readFileSync(`${f}.lock`, "utf8"), String(process.pid));
});

test("skills: frontmatter, discovery order, /skill: expansion", async () => {
	const { parseFrontmatter, discoverSkills, expandSkillCommand, skillsBlock } = await import("../src/skills.ts");
	assert.deepEqual(parseFrontmatter("---\nname: x\ndescription: 'it''s a test'\n---\nbody"), { name: "x", description: "it's a test" });
	const root = mkdtempSync(join(tmpdir(), "ta-sk-"));
	const agent = join(root, "agent");
	const proj = join(root, "proj");
	const mk = (dir: string, name: string, desc: string, extra = "") => {
		const d = join(dir, name);
		mkdirSync(d, { recursive: true });
		writeFileSync(join(d, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n${extra}---\nDo ${name} things.\n`);
	};
	mk(join(agent, "skills"), "deploy", "global deploy");
	mk(join(proj, ".pi", "skills"), "deploy", "project deploy");
	mk(join(agent, "skills"), "secret", "hidden", "disable-model-invocation: true\n");
	mkdirSync(join(proj, ".git"));
	const sk = discoverSkills(proj, agent).filter((s) => ["deploy", "secret"].includes(s.name));
	assert.equal(sk.find((s) => s.name === "deploy")?.description, "project deploy");
	const block = skillsBlock(sk);
	assert.match(block, /<name>deploy<\/name>/);
	assert.doesNotMatch(block, /secret/);
	assert.match(expandSkillCommand("/skill:secret now", sk) ?? "", /^<skill name="secret"[\s\S]*Do secret things\.[\s\S]*<\/skill>\n\nnow$/);
	assert.equal(expandSkillCommand("/skill:none", sk), undefined);
});

test("pi defaults: litellm/x -> x, other providers keep provider/x, thinking level", async () => {
	const { piDefaults } = await import("../src/settings.ts");
	const dir = mkdtempSync(join(tmpdir(), "ta-def-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "litellm", defaultModel: "litellm/qwen-auto", defaultThinkingLevel: "medium" }));
	assert.deepEqual(piDefaults({ TA_AGENT_DIR: dir }), { model: "qwen-auto", thinking: "medium" });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultModel: "anthropic/claude-x" }));
	assert.equal(piDefaults({ TA_AGENT_DIR: dir }).model, "anthropic/claude-x");
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "minimax", defaultModel: "MiniMax-M3" }));
	assert.equal(piDefaults({ TA_AGENT_DIR: dir }).model, "minimax/MiniMax-M3");
});

test("catalog: every supported provider, refs as provider/model, unknown provider prefix is a litellm alias", async () => {
	const { loadCatalog, parseRef, catalogRefs } = await import("../src/config.ts");
	const dir = mkdtempSync(join(tmpdir(), "ta-cat-"));
	const f = join(dir, "models.json");
	writeFileSync(f, JSON.stringify({ providers: {
		other: { baseUrl: "http://x/v1", api: "openai-completions", models: [{ id: "o1" }] },
		litellm: { baseUrl: "http://l/v1", models: [{ id: "main" }] },
		mm: { baseUrl: "http://m", api: "anthropic-messages", models: [{ id: "M3" }] },
		codex: { baseUrl: "http://c", api: "openai-codex-responses", models: [{ id: "c1" }] },
	} }));
	const cat = loadCatalog(f);
	assert.deepEqual(catalogRefs(cat), ["main", "other/o1", "mm/M3"]);
	assert.deepEqual(cat.skipped, [{ id: "codex", reason: "api openai-codex-responses" }]);
	assert.deepEqual(parseRef(cat, "mm/M3"), { provider: "mm", id: "M3" });
	assert.deepEqual(parseRef(cat, "z-ai/glm-5"), { provider: "litellm", id: "z-ai/glm-5" });
	assert.deepEqual(parseRef(cat, "M3", "mm"), { provider: "mm", id: "M3" });
});

test("herdr: only the interactive UI reports to the pane, a headless child does not", async () => {
	const { TerminalReporter } = await import("../src/terminal.ts");
	const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/tmp/none.sock", HERDR_PANE_ID: "w1:p1" };
	assert.equal(new TerminalReporter(process.stdout, { ...env }, "tui").herdr.enabled, true);
	assert.equal(new TerminalReporter(process.stdout, { ...env }, "print").herdr.enabled, false);
});

test("thinking: Shift+Tab cycles the model's supported levels and wraps", async () => {
	const { Runtime } = await import("../src/run.ts");
	const dir = mkdtempSync(join(tmpdir(), "ta-think-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "r", reasoning: true, contextWindow: 1000 }, { id: "plain", reasoning: false, contextWindow: 1000 }] } } }));
	const env = { ...process.env, TA_AGENT_DIR: dir, TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_AGENTS_MD: join(dir, "none") };
	const rt = new Runtime({ cwd: dir, model: "r", thinking: "off", env });
	const levels = rt.thinkingLevels();
	assert.deepEqual(levels, ["off", "minimal", "low", "medium", "high"]);
	const seen = levels.slice(1).map(() => rt.cycleThinking());
	assert.deepEqual(seen, ["minimal", "low", "medium", "high"]);
	assert.equal(rt.cycleThinking(), "off", "wraps");
	assert.ok(rt.session.getEntries().some((e: { type: string; thinkingLevel?: string }) => e.type === "thinking_level_change" && e.thinkingLevel === "high"), "persisted like /thinking");
	const plain = new Runtime({ cwd: dir, model: "plain", env });
	assert.equal(plain.cycleThinking(), undefined, "no levels on a non-reasoning model");
});

test("model id: pi's litellm/<id> form maps to the LiteLLM alias", async () => {
	const { pickModel, normalizeModelId } = await import("../src/config.ts");
	const p = { baseUrl: "http://x", models: [{ id: "main", contextWindow: 524_288 }] } as never;
	assert.equal(normalizeModelId("litellm/main"), "main");
	assert.equal(normalizeModelId("qwen-auto"), "qwen-auto");
	const s = pickModel(p, "litellm/main");
	assert.equal(s.id, "main");
	assert.equal(s.contextWindow, 524_288, "gets models.json metadata, not the 131k default");
});

test("system prompt names the LiteLLM router only for router aliases, not for direct providers", async () => {
	const { systemPrompt } = await import("../src/prompt.ts");
	assert.match(systemPrompt("/tmp", [], [], "v4", "main"), /Model: main \(LiteLLM router\)/);
	const direct = systemPrompt("/tmp", [], [], "v4", "anthropic/claude-opus-5-5");
	assert.match(direct, /Model: anthropic\/claude-opus-5-5\n/);
	assert.doesNotMatch(direct, /LiteLLM/);
});
