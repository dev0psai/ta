import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiExtensionHost, pluginSkillDirs, pluginSpecs, resolvePlugin, savePluginSpecs } from "../src/pi-ext.ts";

// A pi-style package: imports pi's package names (aliased), TypeBox, registers a
// tool, injects a message before the run, records agent_end, sets a status.
const PLUGIN = `
import { Type } from "@sinclair/typebox";
import { Text } from "@mariozechner/pi-tui";
export default function (pi) {
  let ended = 0;
  pi.on("session_start", (_e, ctx) => ctx.ui.setStatus("demo", "demo:on " + ctx.sessionManager.getSessionId()));
  pi.on("before_agent_start", (e) => ({ message: { customType: "demo-recall", content: "<mem>" + e.prompt + "</mem>", display: true, details: { count: 1 } } }));
  pi.on("agent_end", (e, ctx) => { ended = e.messages.length; ctx.ui.setStatus("demo", "ended " + ended); });
  pi.registerTool({ name: "demo_tool", label: "Demo", description: "d", parameters: Type.Object({ q: Type.String() }),
    async execute(_id, p) { return { content: [{ type: "text", text: "got " + p.q + " " + (typeof Text) }], details: {} }; } });
  pi.registerCommand("demo", { description: "x", handler: async (args, ctx) => ctx.ui.notify("demo " + args) });
}`;

function makePkg(root: string) {
	const dir = join(root, "npm", "node_modules", "pi-demo");
	mkdirSync(join(dir, "skills", "demo-skill"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-demo", pi: { extensions: ["index.js"], skills: ["skills"] } }));
	writeFileSync(join(dir, "index.js"), PLUGIN);
	writeFileSync(join(dir, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: demo\n---\nx\n");
	return dir;
}

test("plugin config: env > plugins.json > default; npm: resolves via package pi.extensions", () => {
	const root = mkdtempSync(join(tmpdir(), "ta-pl-"));
	const dir = makePkg(root);
	const env = { TIM_AGENT_PLUGINS_FILE: join(root, "plugins.json") } as NodeJS.ProcessEnv;
	assert.deepEqual(pluginSpecs(env), ["ai-quota-status.ts", "voice-input.ts"]);
	savePluginSpecs(["npm:pi-demo@1.2.3", "x.ts"], env);
	assert.deepEqual(JSON.parse(readFileSync(join(root, "plugins.json"), "utf8")).plugins, ["npm:pi-demo@1.2.3", "x.ts"]);
	assert.deepEqual(pluginSpecs(env), ["npm:pi-demo@1.2.3", "x.ts"]);
	assert.deepEqual(pluginSpecs({ ...env, TIM_AGENT_PLUGINS: "" }), []);
	assert.deepEqual(resolvePlugin("npm:pi-demo@1.2.3", root), [join(dir, "index.js")]);
	assert.deepEqual(resolvePlugin("x.ts", root), [join(root, "extensions", "x.ts")]);
	assert.deepEqual(pluginSkillDirs(root, env), [join(dir, "skills")]);
});

test("plugin host: aliases pi imports, tools, before_agent_start, agent_end, status, commands", async () => {
	const root = mkdtempSync(join(tmpdir(), "ta-ph-"));
	const dir = makePkg(root);
	const notes: string[] = [];
	const shown: string[] = [];
	const h = new PiExtensionHost({
		cwd: root,
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "sid-1", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: (m) => notes.push(m) },
		onDisplay: (t) => shown.push(t),
	});
	await h.load([join(dir, "index.js")]);
	assert.deepEqual(h.loaded, [join(dir, "index.js")]);
	await h.emit("session_start", { reason: "startup" });
	assert.equal(h.statuses.get("demo"), "demo:on sid-1");
	assert.deepEqual(h.tools.map((t) => t.name), ["demo_tool"]);
	const r = await h.tools[0].execute("1", { q: "x" } as never);
	assert.equal((r.content[0] as { text: string }).text, "got x function"); // pi-tui Text resolved
	const inj = await h.beforeAgentStart("hello");
	assert.deepEqual(inj, [{ customType: "demo-recall", content: "<mem>hello</mem>", display: true, details: { count: 1 } }]);
	await h.emit("agent_end", { messages: [1, 2, 3] });
	assert.equal(h.statuses.get("demo"), "ended 3");
	assert.equal(await h.runCommand("demo", "a b"), true);
	assert.deepEqual(notes, ["demo a b"]);
	assert.equal(await h.runCommand("nope", ""), false);
});

test("plugin host: a broken plugin is skipped, not fatal", async () => {
	const root = mkdtempSync(join(tmpdir(), "ta-pb-"));
	const f = join(root, "bad.js");
	writeFileSync(f, "export default function () { throw new Error('boom'); }");
	const logs: string[] = [];
	const h = new PiExtensionHost({ cwd: root, mode: "print", isIdle: () => true, session: { getSessionId: () => "", getSessionFile: () => undefined, getEntries: () => [] }, ui: { notify: () => {} }, log: (m) => logs.push(m) });
	await h.load([f, join(root, "missing.js")]);
	assert.deepEqual(h.loaded, []);
	assert.equal(logs.length, 2);
});
