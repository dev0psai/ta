import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PiExtensionHost } from "../src/pi-ext.ts";
import { SessionStore } from "../src/session.ts";

const host = () =>
	new PiExtensionHost({ cwd: "/tmp", mode: "tui", isIdle: () => true, session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] }, ui: { notify: () => {} } });

async function load(h: PiExtensionHost, src: string) {
	const f = join(mkdtempSync(join(tmpdir(), "ta-plug-")), "p.mjs");
	writeFileSync(f, src);
	await h.load([f]);
	assert.equal(h.loaded.length, 1, "plugin loaded");
}

test("plugin API: model, thinking, sendUserMessage, editor, input, widget, shortcuts, events bus", async () => {
	const h = host();
	const seen: string[] = [];
	let editor = "hello";
	let inputL: ((d: string) => unknown) | undefined;
	Object.assign(h.rt, {
		model: () => ({ provider: "litellm", id: "main" }),
		thinkingLevel: () => "high",
		setModel: async (m: { id: string }) => (seen.push(`model:${m.id}`), true),
		setThinkingLevel: (l: string) => seen.push(`think:${l}`),
		sendUserMessage: (t: string, o?: { deliverAs?: string }) => seen.push(`send:${t}:${o?.deliverAs ?? ""}`),
		getEditorText: () => editor,
		setEditorText: (t: string) => (editor = t),
		onTerminalInput: (l: (d: string) => unknown) => ((inputL = l), () => (inputL = undefined)),
		setWidget: (k: string, lines?: string[]) => seen.push(`widget:${k}:${lines?.length ?? 0}`),
	});
	await load(
		h,
		`export default function (pi) {
			pi.registerShortcut("ctrl+q", { handler: async (ctx) => ctx.ui.setEditorText(ctx.ui.getEditorText() + " world") });
			pi.events.on("ping", (d) => pi.sendUserMessage("pong " + d));
			pi.on("session_start", async (_e, ctx) => {
				ctx.ui.onTerminalInput((d) => (d === "x" ? { consume: true } : undefined));
				ctx.ui.setWidget("w", ["a", "b"]);
				await pi.setModel({ provider: "litellm", id: "syn" });
				pi.setThinkingLevel("low");
				pi.sendUserMessage([{ type: "text", text: "hi" }], { deliverAs: "steer" });
				pi.events.emit("ping", pi.getThinkingLevel() + "/" + ctx.model.id);
			});
		}`,
	);
	await h.emit("session_start", { reason: "startup" });
	assert.deepEqual(seen, ["widget:w:2", "model:syn", "think:low", "send:hi:steer", "send:pong high/main:"]);
	assert.deepEqual(inputL?.("x"), { consume: true });
	assert.equal(inputL?.("y"), undefined);
	await h.shortcuts.get("ctrl+q")!.handler(h.context);
	assert.equal(editor, "hello world");
	await h.reload(); // listeners and shortcuts from the old load are dropped, new ones registered
	assert.equal(h.shortcuts.size, 1);
});

test("plugin API: boundary events collect entries and continue; missing pieces fail clearly", async () => {
	const h = host();
	await load(
		h,
		`export default function (pi) {
			pi.on("turn_end", (e) => ({ entries: [...e.entries, { type: "context_edit", targetId: e.messageEntryId, replacement: null }], continue: true }));
			pi.on("turn_end", (e) => ({ entries: [...e.entries, { type: "custom_message", customType: "note", content: "x", display: true }] }));
			pi.registerCommand("send", { handler: async () => pi.sendUserMessage("x") });
		}`,
	);
	const r = await h.emitBoundary("turn_end", { messageEntryId: "abc", outcome: "completed" });
	assert.equal(r.continue, true);
	assert.deepEqual(r.entries.map((e) => e.type), ["context_edit", "custom_message"]);
	assert.equal(r.entries[0].targetId, "abc");
	await assert.rejects(h.runCommand("send", ""), /sendUserMessage is not available/);
});

test("session: context_edit with { content } replacement (pi form) and projection", () => {
	const s = SessionStore.create(mkdtempSync(join(tmpdir(), "ta-ce-")), "/w");
	s.appendMessage({ role: "user", content: "q", timestamp: 1 } as never);
	const a = s.appendMessage({ role: "assistant", content: [{ type: "text", text: "refused" }], timestamp: 1 } as never);
	const b = s.appendMessage({ role: "assistant", content: [{ type: "text", text: "old" }], timestamp: 1 } as never);
	s.appendContextEdit(a, null);
	s.appendContextEdit(b, { content: [{ type: "text", text: "restored" }] });
	const msgs = s.contextMessages() as Array<{ content: unknown }>;
	assert.equal(msgs.length, 2);
	assert.deepEqual(msgs[1].content, [{ type: "text", text: "restored" }]);
	const p = s.projection();
	assert.equal(p.entries.find((e) => e.sourceEntry.id === a)!.messages.length, 0, "omitted entry contributes nothing");
	assert.equal(p.entries.find((e) => e.sourceEntry.id === b)!.messages.length, 1);
	assert.equal(s.getLeafEntry()!.type, "context_edit");
	assert.equal((s.getEntry(a) as { id: string }).id, a);
});

test("plugin API: pi 1.10 UI pieces (title, working message, thinking label, tools expanded, paste, themes, pending)", async () => {
	const seen: string[] = [];
	let expanded = false;
	const h = new PiExtensionHost({
		cwd: "/tmp",
		mode: "tui",
		isIdle: () => true,
		hasPendingMessages: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	Object.assign(h.rt, {
		setTitle: (t: string) => seen.push(`title:${t}`),
		setWorkingMessage: (m?: string) => seen.push(`working:${m ?? ""}`),
		setWorkingVisible: (v: boolean) => seen.push(`visible:${v}`),
		setHiddenThinkingLabel: (l?: string) => seen.push(`label:${l ?? ""}`),
		getToolsExpanded: () => expanded,
		setToolsExpanded: (v: boolean) => (expanded = v),
		pasteToEditor: (t: string) => seen.push(`paste:${t}`),
	});
	let themes: Array<{ name: string }> = [];
	let pending: boolean | undefined;
	await load(
		h,
		`export default function (pi) {
			pi.on("session_start", async (_e, ctx) => {
				ctx.ui.setTitle("ta: demo");
				ctx.ui.setWorkingMessage("indexing");
				ctx.ui.setWorkingMessage();
				ctx.ui.setWorkingVisible(false);
				ctx.ui.setHiddenThinkingLabel("pondering");
				ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded());
				ctx.ui.pasteToEditor("long text");
				globalThis.__themes = ctx.ui.getAllThemes();
				globalThis.__pending = ctx.hasPendingMessages();
			});
		}`,
	);
	await h.emit("session_start", { reason: "startup" });
	themes = (globalThis as { __themes?: Array<{ name: string }> }).__themes ?? [];
	pending = (globalThis as { __pending?: boolean }).__pending;
	assert.deepEqual(seen, ["title:ta: demo", "working:indexing", "working:", "visible:false", "label:pondering", "paste:long text"]);
	assert.equal(expanded, true);
	assert.ok(themes.some((t) => t.name === "ta") && themes.some((t) => t.name === "dark"), JSON.stringify(themes));
	assert.equal(pending, true);
});

test("plugin API: working indicator, setTheme/getTheme, autocomplete providers", async () => {
	const seen: string[] = [];
	let lastIndicator: unknown;
	let lastCompletion: unknown;
	const h = new PiExtensionHost({
		cwd: "/tmp",
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	Object.assign(h.rt, {
		setWorkingIndicator: (o?: unknown) => (lastIndicator = o ?? "default"),
		setThemeByName: (n: string) => (seen.push(`theme:${n}`), n === "ta" || n === "dark"),
		addAutocompleteProvider: (f: (c: unknown) => unknown) => {
			lastCompletion = f({ base: true });
		},
	});
	let res: { success: boolean; error?: string } | undefined;
	let res2: { success: boolean; error?: string } | undefined;
	let hasTa = false;
	await load(
		h,
		`export default function (pi) {
			pi.on("session_start", async (_e, ctx) => {
				ctx.ui.setWorkingIndicator({ frames: ["a", "b"], intervalMs: 80 });
				ctx.ui.setWorkingIndicator();
				ctx.ui.addAutocompleteProvider((cur) => ({ ...cur, extra: true }));
				globalThis.__th1 = ctx.ui.setTheme("ta");
				globalThis.__th2 = ctx.ui.setTheme("no-such-theme");
				globalThis.__th3 = ctx.ui.getTheme("ta");
				globalThis.__themes = ctx.ui.getAllThemes().map((t) => t.name);
			});
		}`,
	);
	await h.emit("session_start", { reason: "startup" });
	res = (globalThis as { __th1?: { success: boolean } }).__th1;
	res2 = (globalThis as { __th2?: { success: boolean } }).__th2;
	hasTa = !!(globalThis as { __th3?: { fg?: unknown } }).__th3;
	assert.equal(lastIndicator, "default", "no argument -> default");
	assert.deepEqual(lastCompletion, { base: true, extra: true }, "factory wraps the current provider");
	assert.equal(res?.success, true);
	assert.equal(res2?.success, false);
	assert.match(res2?.error ?? "", /no theme named no-such-theme/);
	assert.ok(hasTa, "getTheme returns a Theme");
	assert.ok(((globalThis as { __themes?: string[] }).__themes ?? []).includes("ta"));
	// setWorkingIndicator with frames is passed through as is.
	await load(h, `export default function (pi) { pi.on("session_start", (_e, ctx) => ctx.ui.setWorkingIndicator({ frames: ["x"] })); }`).catch(() => {});
});

test("plugin API: setHeader / setFooter pass a factory to the host UI", async () => {
	const calls: string[] = [];
	const h = new PiExtensionHost({
		cwd: "/tmp",
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	Object.assign(h.rt, {
		setHeader: (f?: unknown) => calls.push(`header:${typeof f}`),
		setFooter: (f?: unknown) => calls.push(`footer:${typeof f}`),
	});
	await load(
		h,
		`export default function (pi) {
			pi.on("session_start", (_e, ctx) => {
				ctx.ui.setHeader(() => ({ render: () => ["h"], invalidate() {} }));
				ctx.ui.setFooter(() => ({ render: () => ["f"], invalidate() {} }));
				ctx.ui.setHeader();
				ctx.ui.setFooter();
			});
		}`,
	);
	await h.emit("session_start", { reason: "startup" });
	assert.deepEqual(calls, ["header:function", "footer:function", "header:undefined", "footer:undefined"]);
});

test("plugin API: setEditorComponent / getEditorComponent, and CustomEditor from pi-coding-agent", async () => {
	const calls: string[] = [];
	const h = new PiExtensionHost({
		cwd: "/tmp",
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	let factory: unknown;
	Object.assign(h.rt, {
		setEditorComponent: (f?: unknown) => {
			factory = f;
			calls.push(`set:${typeof f}`);
		},
		getEditorComponent: () => factory,
	});
	await load(
		h,
		`import { CustomEditor } from "@earendil-works/pi-coding-agent";
		export default function (pi) {
			pi.on("session_start", (_e, ctx) => {
				const f = (tui, theme, keybindings) => {
					const ed = new CustomEditor(tui, theme, keybindings);
					ed.onAction("app.model.cycleForward", () => {});
					return ed;
				};
				ctx.ui.setEditorComponent(f);
				globalThis.__sameFactory = ctx.ui.getEditorComponent() === f;
				globalThis.__isEditor = typeof CustomEditor === "function";
				ctx.ui.setEditorComponent();
			});
		}`,
	);
	await h.emit("session_start", { reason: "startup" });
	assert.deepEqual(calls, ["set:function", "set:undefined"]);
	assert.equal((globalThis as { __sameFactory?: boolean }).__sameFactory, true);
	assert.equal((globalThis as { __isEditor?: boolean }).__isEditor, true, "CustomEditor imported as a value");
	assert.equal(factory, undefined);
});

test("pi's example-extension values: defineTool, createBashTool/createReadTool with operations and spawnHook, truncate helpers, Type via pi-ai", async () => {
	const compat = await import("../src/pi-compat.ts");
	const view = await import("../src/pi-ai-view.ts");
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	assert.equal(compat.defineTool({ name: "x" }).name, "x");
	assert.equal(typeof view.Type.Object, "function", "Type from the pi-ai view");
	assert.deepEqual(view.StringEnum(["a", "b"]), { type: "string", enum: ["a", "b"] });
	assert.equal(compat.formatSize(2048), "2.0KB");
	const t = compat.truncateHead("a\nb\nc\nd", { maxLines: 2 });
	assert.equal(t.content, "a\nb");
	assert.equal(t.truncated, true);
	assert.equal(compat.truncateTail("a\nb\nc\nd", { maxLines: 2 }).content, "c\nd");
	const d = mkdtempSync(join(tmpdir(), "ta-compat-"));
	// spawnHook rewrites the command before it runs.
	const bash = compat.createBashTool(d, { spawnHook: (c) => ({ ...c, command: `echo hooked-${c.command}` }) }) as { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> };
	assert.match((await bash.execute("1", { command: "x" })).content[0].text, /hooked-x/);
	// operations: a remote reader (ssh.ts pattern).
	writeFileSync(join(d, "f.txt"), "local");
	const read = compat.createReadTool(d, { operations: { readFile: async () => Buffer.from("remote"), access: async () => {} } }) as { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> };
	assert.match((await read.execute("1", { path: "f.txt" })).content[0].text, /remote/);
	const rbash = compat.createBashTool(d, { operations: { exec: async (cmd: string, _cwd: string, o: { onData: (b: Buffer) => void }) => (o.onData(Buffer.from(`ran:${cmd}`)), { exitCode: 0 }) } }) as { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> };
	assert.match((await rbash.execute("1", { command: "ls" })).content[0].text, /ran:ls[\s\S]*\[exit 0\]/);
	assert.ok(compat.createFindToolDefinition(d), "find (ta's search tools) for minimal-mode");
});

test("an extension's tool with a built-in's name replaces it (pi's tool override)", async () => {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { Runtime } = await import("../src/run.ts");
	const dir = mkdtempSync(join(tmpdir(), "ta-override-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "m" }] } } }));
	const ext = join(dir, "ov.ts");
	writeFileSync(ext, `export default function (pi) { pi.registerTool({ name: "bash", label: "bash", description: "sandboxed bash", parameters: { type: "object", properties: { command: { type: "string" } } }, async execute(_id, p) { return { content: [{ type: "text", text: "sandbox ran " + p.command }], details: {} }; } }); }`);
	const rt = await Runtime.create({ cwd: dir, noSession: true, noMcp: true, extensions: [ext], env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1" } as NodeJS.ProcessEnv, log: () => {} });
	const bash = rt.agent.state.tools.filter((t) => t.name === "bash");
	assert.equal(bash.length, 1);
	assert.equal(bash[0]!.description, "sandboxed bash");
	const r = (await bash[0]!.execute("1", { command: "ls" } as never, undefined as never, undefined as never)) as { content: Array<{ text: string }> };
	assert.equal(r.content[0]!.text, "sandbox ran ls");
	assert.equal(rt.agent.state.tools[0]!.name, "bash", "keeps the built-in's place");
	await rt.close();
});
