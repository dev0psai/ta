// The public surface (docs/COMPATIBILITY.md), pinned so a change to it is deliberate.
// Changing something here on purpose? Update the list in this test and docs/COMPATIBILITY.md
// and say so in CHANGELOG.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELP } from "../src/args.ts";
import { COMMANDS } from "../src/tui.ts";
import { LEGACY_NAMES, mapEnv } from "../src/naming.ts";
import { SESSION_VERSION, SessionStore } from "../src/session.ts";
import { PiExtensionHost } from "../src/pi-ext.ts";

test("package: name ta, one command ta, node >= 22.6", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string; bin: Record<string, string>; engines: { node: string } };
	assert.equal(pkg.name, "ta");
	assert.deepEqual(pkg.bin, { ta: "dist/cli.js" });
	assert.equal(pkg.engines.node, ">=22.6");
});

test("CLI: the documented flags stay in --help", () => {
	const flags = [
		"-p, --print",
		"--session",
		"-c, --continue",
		"-r, --resume",
		"--fork",
		"--no-session",
		"--agent-dir",
		"-m, --model",
		"--provider",
		"--thinking",
		"-t, --tools",
		"-e, --extension",
		"--theme",
		"--offline",
		"--tui-mode",
		"--export",
		"--list-models",
		"-y, --yes",
		"--verbose",
		"--version",
	];
	for (const f of flags) assert.ok(HELP.includes(f), `--help lost: ${f}`);
	for (const old of ["tim-agent", "TIM_AGENT_"]) assert.ok(!HELP.includes(old), `--help mentions the old name ${old}`);
});

test("slash commands: the documented set is still built in", () => {
	const names = new Set(COMMANDS.map((c) => c.name));
	for (const c of ["model", "thinking", "compact", "context", "plugins", "name", "session", "update", "reload", "resume", "new", "tree", "fork", "settings", "hotkeys", "copy", "export", "quit"]) {
		assert.ok(names.has(c), `slash command lost: /${c}`);
	}
});

test("session format: v3 header in, v3 header out; a v3 file written by another tool still opens", () => {
	assert.equal(SESSION_VERSION, 3);
	const dir = mkdtempSync(join(tmpdir(), "ta-surface-"));
	const file = join(dir, "s.jsonl");
	const id = "01a00000-0000-7000-8000-000000000001";
	const lines = [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
		JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1 } }),
	];
	writeFileSync(file, `${lines.join("\n")}\n`);
	const s = SessionStore.open(file);
	assert.equal(s.id, id);
	assert.deepEqual(s.getEntries().map((e) => (e as { type: string }).type), ["message"]);
	s.close?.();
	const created = SessionStore.create(join(dir, "sessions"), dir);
	created.appendModelChange("litellm", "main");
	const head = readFileSync(created.path, "utf8").split("\n")[0];
	assert.equal((JSON.parse(head) as { version: number }).version, 3);
	created.close?.();
});

test("environment: TA_* is the public prefix, old names map to it", () => {
	for (const k of ["TA_MODEL", "TA_HOME_PROVIDER", "TA_THEME", "TA_AGENT_DIR", "TA_CONFIG_DIR", "TA_PLUGINS", "TA_HINDSIGHT", "TA_CONFIRM", "TA_OFFLINE"]) {
		assert.ok(k in LEGACY_NAMES || k.startsWith("TA_"), k);
	}
	assert.equal(LEGACY_NAMES.TA_AGENT_DIR, "PI_CODING_AGENT_DIR");
	const env: NodeJS.ProcessEnv = { TA_MODEL: "a", TIM_AGENT_MODEL: "old", TIM_AGENT_THEME: "b" };
	mapEnv(env);
	assert.equal(env.TA_MODEL, "a", "TA_ wins");
	assert.equal(env.TA_THEME, "b", "TIM_AGENT_* still read as TA_*");
});

test("extension API: ctx.ui keeps the documented methods", async () => {
	const h = new PiExtensionHost({
		cwd: "/tmp",
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	const f = join(mkdtempSync(join(tmpdir(), "ta-surface-")), "p.mjs");
	writeFileSync(f, `export default function (pi) { pi.on("session_start", (_e, ctx) => { globalThis.__uiKeys = Object.keys(ctx.ui).sort(); }); }`);
	await h.load([f]);
	await h.emit("session_start", { reason: "startup" });
	const keys = (globalThis as { __uiKeys?: string[] }).__uiKeys ?? [];
	for (const m of [
		"addAutocompleteProvider",
		"confirm",
		"getAllThemes",
		"getEditorComponent",
		"getEditorText",
		"getTheme",
		"getToolsExpanded",
		"input",
		"notify",
		"onTerminalInput",
		"pasteToEditor",
		"select",
		"setEditorComponent",
		"setEditorText",
		"setFooter",
		"setHeader",
		"setHiddenThinkingLabel",
		"setStatus",
		"setTheme",
		"setTitle",
		"setWidget",
		"setWorkingIndicator",
		"setWorkingMessage",
		"setWorkingVisible",
		"theme",
	]) {
		assert.ok(keys.includes(m), `ctx.ui lost: ${m}`);
	}
});

test("BUILTIN_IDS (config.ts) matches pi-ai's provider modules", async () => {
	const { readdirSync } = await import("node:fs");
	const { isBuiltinId } = await import("../src/config.ts");
	const { fileURLToPath } = await import("node:url");
	const dir = fileURLToPath(new URL("../node_modules/@earendil-works/pi-ai/dist/providers/", import.meta.url));
	const ids = readdirSync(dir).filter((f) => /^[a-z0-9-]+\.js$/.test(f)).map((f) => f.slice(0, -3)).filter((id) => readdirSync(dir).includes(`${id}.models.js`));
	for (const id of ids) assert.ok(isBuiltinId(id), `pi-ai provider ${id} missing from BUILTIN_IDS`);
});
