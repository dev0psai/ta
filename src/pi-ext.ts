// Extension host: loads extensions and extension packages written for this extension API unchanged.
//
// What a plugin gets (the subset of the ExtensionAPI real plugins use; `pi` is the API object's name):
//   pi.on(event, handler)        session_start, session_shutdown, input, before_agent_start,
//                                agent_start, agent_end, agent_settled, model_select,
//                                turn_end and agent_before_settle (boundary events: return
//                                { entries: [context_edit | custom_message], continue })
//   pi.registerTool / registerCommand / registerShortcut (key -> handler, dispatched by the TUI)
//   pi.sendMessage (display) / sendUserMessage (submit, or steer/followUp while running)
//   pi.setModel / getThinkingLevel / setThinkingLevel, pi.events (in-process bus)
//   ctx.cwd, ctx.mode, ctx.isIdle(), ctx.reload(), ctx.newSession(), ctx.abort()
//   ctx.model, ctx.thinkingLevel, ctx.scopedModels, ctx.modelRegistry (getAvailable,
//     find, getProvider, refresh, streamSimple)
//   ctx.sessionManager (getEntries, getEntry, getLeafEntry, buildSessionProjection)
//   ctx.ui: setStatus, notify, select, input, confirm, theme, getEditorText,
//     setEditorText, onTerminalInput, setWidget
// Missing API makes the plugin fail to load; it is skipped and logged.
//
// Imports plugins expect are mapped to ta's copies:
//   @mariozechner/* and @earendil-works/* (pi-tui, pi-ai, pi-agent-core), typebox, @sinclair/typebox.
//
// Which plugins load: ~/.config/ta/plugins.json
//   { "plugins": ["ai-quota-status.ts", "npm:pi-hindsight"] }
// Names resolve against <data folder>/extensions, npm:<pkg> against the data folder's
// package dir (npm/node_modules). No file = DEFAULT_PLUGINS.
// TA_PLUGINS (comma list, "" = none) overrides the file.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { packageExtensions, packageRoot, packageSkillDirs } from "./packages.ts";
import { createRequire, registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn as spawnChild } from "node:child_process";
import { constants as osConstants } from "node:os";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { getTheme, listThemes, themeByName, Theme } from "./theme.ts";
import { configDir } from "./user-settings.ts";
import { parseJson, readJsonObject, writeJsonFile } from "./jsonfile.ts";

export const DEFAULT_PLUGINS = ["ai-quota-status.ts", "voice-input.ts"];

/** The theme object for plugins (ctx.ui.theme): the same theme the UI uses. */
export const theme = {
	fg: (token: string, s: string) => getTheme().fg(token, s),
	bg: (token: string, s: string) => getTheme().bg(token, s),
	bold: (s: string) => getTheme().bold(s),
	italic: (s: string) => getTheme().italic(s),
	underline: (s: string) => getTheme().underline(s),
	strikethrough: (s: string) => getTheme().strikethrough(s),
};

// ---- module aliasing: the package names plugins import -> ours ------------
/**
 * URL of one of ta's own packages. pi-ai and pi-agent-core export only an "import" condition, so
 * require.resolve fails on them (ERR_PACKAGE_PATH_NOT_EXPORTED) and every plugin importing
 * @earendil-works/pi-ai (kiro, cursor-sdk, gemini-app) failed to load; import.meta.resolve
 * follows the ESM conditions.
 */
function resolveOwn(req: NodeJS.Require, spec: string): string | undefined {
	try {
		return pathToFileURL(req.resolve(spec)).href;
	} catch {}
	try {
		return import.meta.resolve(spec);
	} catch {
		return undefined;
	}
}
let hooksInstalled = false;
function installAliases(): void {
	if (hooksInstalled) return;
	hooksInstalled = true;
	const req = createRequire(import.meta.url);
	// req.resolve runs through this same hook (registerHooks covers require too): without the
	// guard every lookup re-entered it, thousands of nested calls per plugin load (~20 MB RSS and
	// ~200 ms per tab). Resolve each name once, with the hook passing through while it does.
	const cache = new Map<string, string | undefined>();
	let inside = false;
	const resolveOurs = (spec: string): string | undefined => {
		if (cache.has(spec)) return cache.get(spec);
		inside = true;
		let url: string | undefined;
		try {
			url = resolveOwn(req, spec);
		} finally {
			inside = false;
		}
		cache.set(spec, url);
		return url;
	};
	// @earendil-works/pi-coding-agent: types only for most extensions; CustomEditor (value) comes
	// from ta's pi-compat (compiled next to this file, or the .ts source when running from src).
	const compat = (): string => {
		for (const f of ["./pi-compat.js", "./pi-compat.ts"]) {
			const p = fileURLToPath(new URL(f, import.meta.url));
			if (existsSync(p)) return pathToFileURL(p).href;
		}
		return "data:text/javascript,export default {};";
	};
	const ownRoot = pathToFileURL(join(fileURLToPath(new URL(".", import.meta.url)), "..")).href;
	const isOurs = (parent?: string) => !!parent && parent.startsWith(ownRoot) && !parent.includes("/examples/");
	const view = (): string => {
		for (const f of ["./pi-ai-view.js", "./pi-ai-view.ts"]) {
			const p = fileURLToPath(new URL(f, import.meta.url));
			if (existsSync(p)) return pathToFileURL(p).href;
		}
		return resolveOurs("@earendil-works/pi-ai/compat") ?? "data:text/javascript,export default {};";
	};
	const map: Record<string, string> = {
		"@mariozechner/pi-tui": "@earendil-works/pi-tui",
		"@mariozechner/pi-ai": "@earendil-works/pi-ai",
		"@mariozechner/pi-agent-core": "@earendil-works/pi-agent-core",
		"@sinclair/typebox": "typebox",
	};
	registerHooks({
		resolve(specifier, context, next) {
			if (inside) return next(specifier, context);
			// Subpaths too ("typebox/value", "@sinclair/typebox/value", "@mariozechner/pi-ai/oauth"):
			// plugins resolve from their own folder, which has no copy of the package.
			const sub = /^@sinclair\/typebox(\/.*)?$/.exec(specifier);
			const old = /^@mariozechner\/(pi-ai|pi-tui|pi-agent-core)(\/.*)?$/.exec(specifier);
			let target = map[specifier] ?? (sub ? `typebox${sub[1] ?? ""}` : old ? `@earendil-works/${old[1]}${old[2] ?? ""}` : specifier.startsWith("@earendil-works/") || specifier === "typebox" || specifier.startsWith("typebox/") ? specifier : undefined);
			// A plugin importing "@earendil-works/pi-ai" gets pi's extension view of it (compat entry +
			// TypeBox's Type + StringEnum), as in pi 1.10. ta's own imports are left alone.
			if (target === "@earendil-works/pi-ai" && !isOurs(context.parentURL)) return { url: view(), shortCircuit: true };
			// pi-coding-agent itself: plugins import only types from it (stripped),
			// but a value import gets an empty module rather than a crash.
			if (specifier === "@mariozechner/pi-coding-agent" || specifier === "@earendil-works/pi-coding-agent") {
				return { url: compat(), shortCircuit: true };
			}
			if (target) {
				const url = resolveOurs(target);
				if (url) return { url, shortCircuit: true };
			}
			return next(specifier, context);
		},
	});
}

/**
 * Load one plugin module. TypeScript goes through jiti: Node's built-in type
 * stripping loads its TS transformer on first use, ~25 MB RSS per tab; jiti's own transform is
 * ~3 MB for all plugins and caches its output on disk. Plain JS is imported natively. A fresh
 * module every call (moduleCache off, ?t= for native), so /reload sees edits.
 */
/** ta's pi-ai extension view (compiled next to this file, or the .ts source when running from src). */
function viewFile(): string | undefined {
	for (const f of ["./pi-ai-view.js", "./pi-ai-view.ts"]) {
		const p = fileURLToPath(new URL(f, import.meta.url));
		if (existsSync(p)) return p;
	}
	return undefined;
}
let jitiInstance: { import: (id: string, o?: { default?: boolean }) => Promise<unknown> } | undefined;
async function importPlugin(f: string): Promise<Record<string, unknown>> {
	if (/\.(m|c)?tsx?$/.test(f) && process.env.TA_PLUGIN_LOADER !== "node") {
		installAliases();
		if (!jitiInstance) {
			const { createJiti } = (await import("jiti")) as unknown as { createJiti: (url: string, o: Record<string, unknown>) => NonNullable<typeof jitiInstance> };
			// Aliases to the exact entry files ta itself loaded (not package folders), so jiti
			// reuses ta's already-loaded pi-tui / pi-ai / typebox instead of compiling second copies.
			const req = createRequire(import.meta.url);
			const at = (spec: string) => {
				const url = resolveOwn(req, spec);
				return url ? fileURLToPath(url) : undefined;
			};
			const alias: Record<string, string> = {};
			// jiti's alias is a prefix rule, tried in order: "pkg" -> "<entry file>" turned "pkg/sub"
			// into "<entry file>/sub" (pi-ai/compat, typebox/value failed to load). So every exported
			// subpath gets its own entry, resolved to the real file and listed before the bare name.
			const pkgs: Record<string, string> = {
				"@earendil-works/pi-ai": "@earendil-works/pi-ai",
				"@earendil-works/pi-tui": "@earendil-works/pi-tui",
				"@earendil-works/pi-agent-core": "@earendil-works/pi-agent-core",
				typebox: "typebox",
				"@mariozechner/pi-ai": "@earendil-works/pi-ai",
				"@mariozechner/pi-tui": "@earendil-works/pi-tui",
				"@mariozechner/pi-agent-core": "@earendil-works/pi-agent-core",
				"@sinclair/typebox": "typebox",
			};
			const subs = (pkg: string): string[] => {
				try {
					// package.json is often not exported: walk up from the resolved entry file.
					let dir = dirname(at(pkg) ?? "");
					while (dir && dir !== dirname(dir) && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
					const exp = (parseJson(readFileSync(join(dir, "package.json"), "utf8")) as { exports?: Record<string, unknown> }).exports ?? {};
					return Object.keys(exp).filter((k) => k.startsWith("./") && !k.includes("*") && k !== "./package.json").map((k) => k.slice(1));
				} catch {
					return [];
				}
			};
			const entries: Array<[string, string]> = [];
			for (const [from, to] of Object.entries(pkgs)) {
				for (const sub of subs(to)) {
					const where = at(`${to}${sub}`);
					if (where) entries.push([`${from}${sub}`, where]);
				}
				// pi's extensions see pi-ai through its extension view (compat entry + TypeBox Type).
				const where = to === "@earendil-works/pi-ai" ? viewFile() : at(to);
				if (where) entries.push([from, where]);
			}
			// Longest first: "pkg/sub" must match before "pkg".
			entries.sort((a, b) => b[0].length - a[0].length);
			for (const [k, v] of entries) alias[k] = v;

			// pi-coding-agent: types only, plus CustomEditor for custom editors (ta's pi-compat).
			alias["@mariozechner/pi-coding-agent"] = alias["@earendil-works/pi-coding-agent"] = (() => {
				for (const f of ["./pi-compat.js", "./pi-compat.ts"]) {
					const p = fileURLToPath(new URL(f, import.meta.url));
					if (existsSync(p)) return p;
				}
				return fileURLToPath(new URL("./empty-module.js", import.meta.url));
			})();
			jitiInstance = createJiti(import.meta.url, { moduleCache: false, alias });
		}
		return (await jitiInstance.import(f)) as Record<string, unknown>;
	}
	return (await import(`${pathToFileURL(f).href}?t=${Date.now()}`)) as Record<string, unknown>;
}

// ---- types -----------------------------------------------------------------
type Handler = (event: any, ctx: HostCtx) => unknown;
/** Tool renderer slots: each returns a pi-tui Component. */
export interface ToolRenderer {
	renderCall?: (args: unknown, theme: unknown, context: Record<string, unknown>) => unknown;
	renderResult?: (result: unknown, options: { expanded: boolean; isPartial: boolean }, theme: unknown, context: Record<string, unknown>) => unknown;
	renderShell?: "self" | "default";
}
export interface HostCommand {
	name: string;
	description?: string;
	handler: (args: string, ctx: HostCtx) => unknown;
}
export interface SessionView {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	getEntries(): Array<{ type: string; message?: unknown; [k: string]: unknown }>;
	getEntry?(id: string): unknown;
	getLeafEntry?(): unknown;
	getLeafId?(): string | null;
	buildSessionProjection?(): { messages: unknown[]; entries: unknown[] };
	getCwd?(): string;
	getSessionDir?(): string;
	getSessionName?(): string | undefined;
	getHeader?(): unknown;
	getBranch?(): unknown[];
	getLabel?(id: string): string | undefined;
}

/**
 * What the runtime lends plugins: the model registry, model and thinking
 * switching, sending messages, sessions, and the editor. Each piece is
 * optional; a plugin calling a missing one gets a clear error, not a crash.
 */
export interface HostRuntime {
	systemPromptOptions?(): Record<string, unknown>;
	/** pi.registerVirtualModel changed the catalog. */
	virtualModelsChanged?(): void;
	model?(): { provider: string; id: string } | undefined;
	thinkingLevel?(): string;
	setModel?(m: { provider?: string; id: string }): Promise<boolean>;
	setThinkingLevel?(level: string): void;
	modelRegistry?: unknown;
	scopedModels?(): Array<{ model: unknown }>;
	sendUserMessage?(content: string, opts?: { deliverAs?: "steer" | "followUp" }): void;
	newSession?(): Promise<void>;
	abort?(): void;
	getEditorText?(): string;
	setEditorText?(text: string): void;
	onTerminalInput?(listener: (data: string) => { consume?: boolean } | undefined): () => void;
	setWidget?(key: string, lines: string[] | undefined): void;
	/** The UI pieces of pi's ctx.ui that map onto ta's TUI (missing ones throw a clear error). */
	pasteToEditor?(text: string): void;
	setTitle?(title: string): void;
	setWorkingMessage?(message?: string): void;
	setWorkingVisible?(visible: boolean): void;
	setHiddenThinkingLabel?(label?: string): void;
	getToolsExpanded?(): boolean;
	setToolsExpanded?(expanded: boolean): void;
	setWorkingIndicator?(options?: { frames?: string[]; intervalMs?: number }): void;
	/** Switch the theme by name; returns false when there is no such theme. */
	setThemeByName?(name: string): boolean;
	setHeader?(factory?: unknown): void;
	setFooter?(factory?: unknown): void;
	getEditorComponent?(): unknown;
	setEditorComponent?(factory?: unknown): void;
	addAutocompleteProvider?(factory: (current: unknown) => unknown): void;
	hasPendingMessages?(): boolean;
	// API pieces ta provides (all optional; missing ones throw a clear error).
	appendEntry?(customType: string, data?: unknown): void;
	appendUsage?(r: { kind: string; provider?: string; model?: string; usage: unknown; note?: string }): void;
	setSessionName?(name: string): void;
	getSessionName?(): string | undefined;
	setLabel?(entryId: string, label: string | undefined): void;
	activeTools?(): string[];
	allTools?(): Array<{ name: string; description: string; parameters: unknown }>;
	setActiveTools?(names: string[]): void;
	commands?(): Array<{ name: string; description?: string; source: string }>;
	settings?(): Record<string, unknown>;
	compact?(o?: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }): void;
	waitForIdle?(): Promise<void>;
	contextUsage?(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
	systemPrompt?(): string;
	isProjectTrusted?(): boolean;
	shutdown?(): void;
	switchSession?(path: string): Promise<{ cancelled: boolean }>;
	fork?(entryId: string): Promise<{ cancelled: boolean }>;
	navigateTree?(entryId: string, o?: { summarize?: boolean; customInstructions?: string; label?: string }): Promise<{ cancelled: boolean }>;
	registerMcpServer?(name: string, config: Record<string, unknown>, source: string): void;
	unregisterMcpServer?(name: string): void;
	mcpServers?(): Array<Record<string, unknown>>;
	registerProvider?(p: Record<string, unknown>): void;
	unregisterProvider?(id: string): void;
}
export interface HostUi {
	notify(msg: string, level?: string): void;
	select?(title: string, options: string[]): Promise<string | undefined>;
	input?(title: string, placeholder?: string): Promise<string | undefined>;
	confirm?(title: string, message?: string): Promise<boolean>;
}
export interface HostCtx {
	mode: "tui" | "print";
	cwd: string;
	hasUI: boolean;
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	reload(): Promise<void>;
	sessionManager: SessionView;
	readonly model: { provider: string; id: string } | undefined;
	readonly thinkingLevel: string | undefined;
	readonly modelRegistry: unknown;
	readonly scopedModels: Array<{ model: unknown }> | undefined;
	newSession(): Promise<void>;
	abort(): void;
	compact(o?: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }): void;
	waitForIdle(): Promise<void>;
	getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
	getSystemPrompt(): string;
	getSystemPromptOptions(): Record<string, unknown>;
	isProjectTrusted(): boolean;
	shutdown(): void;
	switchSession(path: string, o?: unknown): Promise<{ cancelled: boolean }>;
	fork(entryId: string, o?: unknown): Promise<{ cancelled: boolean }>;
	navigateTree(entryId: string, o?: { summarize?: boolean; customInstructions?: string; label?: string }): Promise<{ cancelled: boolean }>;
	ui: {
		theme: typeof theme;
		setStatus(key: string, text: string | undefined): void;
		notify(msg: string, level?: string): void;
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		confirm(title: string, message?: string): Promise<boolean>;
		getEditorText(): string;
		setEditorText(text: string): void;
		onTerminalInput(listener: (data: string) => { consume?: boolean } | undefined): () => void;
		setWidget(key: string, lines: string[] | undefined, opts?: unknown): void;
		pasteToEditor(text: string): void;
		setTitle(title: string): void;
		setWorkingMessage(message?: string): void;
		setWorkingVisible(visible: boolean): void;
		setHiddenThinkingLabel(label?: string): void;
		getToolsExpanded(): boolean;
		setToolsExpanded(expanded: boolean): void;
		getAllThemes(): Array<{ name: string; path: string | undefined }>;
		getTheme(name: string): Theme | undefined;
		setTheme(theme: string | Theme): { success: boolean; error?: string };
		setWorkingIndicator(options?: { frames?: string[]; intervalMs?: number }): void;
		setHeader(factory?: unknown): void;
		setFooter(factory?: unknown): void;
		getEditorComponent(): unknown;
		setEditorComponent(factory?: unknown): void;
		addAutocompleteProvider(factory: (current: unknown) => unknown): void;
	};
}
/** A message a plugin injects for the model (before_agent_start result). */
export interface InjectedMessage {
	customType: string;
	content: string | unknown[];
	display?: boolean;
	details?: unknown;
}

/** pi.exec: no shell, SIGTERM then SIGKILL after 5 s, code 128+signal, maxBuffer cut with truncated. */
export function execNoShell(cmd: string, args: string[], o: { signal?: AbortSignal; timeout?: number; cwd?: string; maxBuffer?: number } = {}): Promise<{ stdout: string; stderr: string; code: number; killed: boolean; truncated: boolean }> {
	return new Promise((resolve) => {
		const max = o.maxBuffer ?? 256 * 1024 * 1024;
		let out = "";
		let err = "";
		let killed = false;
		let truncated = false;
		let child: ReturnType<typeof spawnChild>;
		try {
			child = spawnChild(cmd, args, { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"] });
		} catch (e) {
			resolve({ stdout: "", stderr: (e as Error).message, code: 127, killed: false, truncated: false });
			return;
		}
		const kill = () => {
			if (killed) return;
			killed = true;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5000).unref();
		};
		const take = (which: "out" | "err") => (b: Buffer) => {
			if (truncated) return;
			const room = max - out.length - err.length;
			const t = b.toString("utf8");
			if (t.length > room) {
				truncated = true;
				if (which === "out") out += t.slice(0, room);
				else err += t.slice(0, room);
				kill();
				return;
			}
			if (which === "out") out += t;
			else err += t;
		};
		child.stdout?.on("data", take("out"));
		child.stderr?.on("data", take("err"));
		const timer = o.timeout ? setTimeout(kill, o.timeout) : undefined;
		o.signal?.addEventListener("abort", kill, { once: true });
		child.on("error", (e) => (err += e.message));
		child.on("close", (code, signal) => {
			if (timer) clearTimeout(timer);
			const sig = signal ? (osConstants.signals as Record<string, number>)[signal] ?? 15 : 0;
			resolve({ stdout: out, stderr: err, code: code ?? (signal ? 128 + sig : 1), killed, truncated });
		});
	});
}

export class PiExtensionHost {
	readonly statuses = new Map<string, string>();
	readonly commands = new Map<string, HostCommand>();
	readonly tools: AgentTool<any>[] = [];
	/** Custom TUI rendering: per-tool renderCall/renderResult, tool renderer resolvers, message renderers, Markdown transformers. */
	readonly toolRenderers = new Map<string, ToolRenderer>();
	readonly rendererResolvers: Array<(toolName: string, next: () => ToolRenderer | undefined) => ToolRenderer | undefined> = [];
	readonly messageRenderers = new Map<string, (message: unknown, options: Record<string, unknown>, theme: unknown) => unknown>();
	readonly markdownTransformers = new Map<string, { fn: (md: string, ctx: Record<string, unknown>) => string; types?: string[] }>();
	/** Namespaces whose tools are still coming (pi.registerPendingNamespace). */
	readonly pendingNamespaces = new Map<string, { namespace: { name: string; description?: string }; ready: Promise<unknown> }>();
	/** Virtual models (pi.registerVirtualModel): provider/id -> definition. */
	readonly virtualModels = new Map<string, Record<string, unknown>>();
	/** Flags extensions registered, with the values given on the command line. */
	readonly flagDefs = new Map<string, { type?: string; description?: string; default?: unknown }>();

	/** The renderer for a tool: resolvers (load order), then the tool's own renderCall/renderResult. */
	rendererFor(toolName: string): ToolRenderer | undefined {
		const chain = (i: number): ToolRenderer | undefined => (i >= this.rendererResolvers.length ? this.toolRenderers.get(toolName) : this.rendererResolvers[i](toolName, () => chain(i + 1)));
		try {
			return chain(0);
		} catch (e) {
			this.log(`tool renderer for ${toolName} failed: ${(e as Error).message}`);
			return this.toolRenderers.get(toolName);
		}
	}

	/** Markdown after every transformer for the surface (display only; a throwing one is skipped). */
	transformMarkdown(md: string, ctx: { messageType: string; isStreaming?: boolean; availableWidth?: number }): string {
		let out = md;
		for (const { fn, types } of this.markdownTransformers.values()) {
			if (!(types ?? ["user", "assistant", "assistant-thinking"]).includes(ctx.messageType)) continue;
			try {
				const r = fn(out, { isStreaming: false, ...ctx });
				if (typeof r === "string") out = r;
			} catch (e) {
				this.log(`markdown transformer failed: ${(e as Error).message}`);
			}
		}
		return out;
	}
	readonly loaded: string[] = [];
	private handlers = new Map<string, Handler[]>();
	private ctx: HostCtx;
	private files: string[] = [];
	private log: (m: string) => void;
	private onDisplay: (customType: string, details: unknown, content: unknown, message?: unknown) => void;
	/** Set by the runtime once it exists (Runtime.create). */
	rt: HostRuntime = {};
	/** Shortcuts plugins registered (key -> handler), dispatched by the TUI. */
	readonly shortcuts = new Map<string, { description?: string; handler: (ctx: HostCtx) => unknown }>();
	/** Terminal input listeners plugins added; removed on reload/shutdown. */
	private inputUnsubs: Array<() => void> = [];

	constructor(o: {
		cwd: string;
		mode: "tui" | "print";
		isIdle: () => boolean;
		/** Messages queued for the agent (steer / follow-up) not yet taken. */
		hasPendingMessages?: () => boolean;
		session: SessionView;
		ui: HostUi;
		onChange?: () => void;
		onDisplay?: (customType: string, details: unknown, content: unknown, message?: unknown) => void;
		log?: (m: string) => void;
	}) {
		this.log = o.log ?? (() => {});
		this.onDisplay = o.onDisplay ?? (() => {});
		const host = this;
		const need = <T>(v: T | undefined, what: string): T => {
			if (v === undefined) throw new Error(`${what} is not available in ta ${o.mode} mode`);
			return v;
		};
		this.ctx = {
			mode: o.mode,
			cwd: o.cwd,
			hasUI: o.mode === "tui",
			isIdle: o.isIdle,
			hasPendingMessages: () => o.hasPendingMessages?.() ?? false,
			reload: () => this.reload(),
			sessionManager: o.session,
			get model() {
				return host.rt.model?.();
			},
			get thinkingLevel() {
				return host.rt.thinkingLevel?.();
			},
			get modelRegistry() {
				return host.rt.modelRegistry;
			},
			get scopedModels() {
				return host.rt.scopedModels?.();
			},
			newSession: () => need(host.rt.newSession, "ctx.newSession")(),
			abort: () => host.rt.abort?.(),
			compact: (opts) => need(host.rt.compact, "ctx.compact")(opts),
			waitForIdle: () => (host.rt.waitForIdle ? host.rt.waitForIdle() : Promise.resolve()),
			getContextUsage: () => host.rt.contextUsage?.(),
			getSystemPrompt: () => host.rt.systemPrompt?.() ?? "",
			// ctx.getSystemPromptOptions: the inputs the prompt is built from.
			getSystemPromptOptions: () => host.rt.systemPromptOptions?.() ?? {},
			isProjectTrusted: () => host.rt.isProjectTrusted?.() ?? false,
			shutdown: () => host.rt.shutdown?.(),
			switchSession: (path) => need(host.rt.switchSession, "ctx.switchSession")(path),
			fork: (id) => need(host.rt.fork, "ctx.fork")(id),
			navigateTree: (id, opts) => need(host.rt.navigateTree, "ctx.navigateTree")(id, opts),
			ui: {
				theme,
				setStatus: (key, text) => {
					if (text === undefined) this.statuses.delete(key);
					else this.statuses.set(key, text);
					o.onChange?.();
				},
				notify: (m, l) => o.ui.notify(m, l),
				// ui_prompt_start / ui_prompt_end around blocking dialogs (best effort, not awaited).
				select: (t, opts) => host.prompting("select", t, () => (o.ui.select ? o.ui.select(t, opts) : Promise.resolve(undefined))),
				input: (t, p) => host.prompting("input", t, () => (o.ui.input ? o.ui.input(t, p) : Promise.resolve(undefined))),
				confirm: (t, m) => host.prompting("confirm", t, () => (o.ui.confirm ? o.ui.confirm(t, m) : Promise.resolve(false))),
				getEditorText: () => host.rt.getEditorText?.() ?? "",
				setEditorText: (t) => host.rt.setEditorText?.(t),
				onTerminalInput: (l) => {
					const off = need(host.rt.onTerminalInput, "ctx.ui.onTerminalInput")(l);
					host.inputUnsubs.push(off);
					return off;
				},
				setWidget: (k, lines) => host.rt.setWidget?.(k, lines),
				pasteToEditor: (t) => need(host.rt.pasteToEditor, "ctx.ui.pasteToEditor")(t),
				setTitle: (t) => host.rt.setTitle?.(t),
				setWorkingMessage: (m) => host.rt.setWorkingMessage?.(m),
				setWorkingVisible: (v) => host.rt.setWorkingVisible?.(v),
				setHiddenThinkingLabel: (l) => host.rt.setHiddenThinkingLabel?.(l),
				getToolsExpanded: () => host.rt.getToolsExpanded?.() ?? false,
				setToolsExpanded: (v) => host.rt.setToolsExpanded?.(v),
				getAllThemes: () => listThemes(),
				getTheme: (name) => themeByName(name),
				setTheme: (theme) => {
					const name = typeof theme === "string" ? theme : (theme as Theme | undefined)?.name;
					if (!name) return { success: false, error: "no theme given" };
					if (typeof theme !== "string" && !(theme instanceof Theme)) return { success: false, error: "use a theme name or a Theme from getTheme()" };
					const ok = host.rt.setThemeByName?.(name) ?? false;
					return ok ? { success: true } : { success: false, error: `no theme named ${name}` };
				},
				setWorkingIndicator: (options) => host.rt.setWorkingIndicator?.(options),
				setHeader: (factory) => host.rt.setHeader?.(factory),
				setFooter: (factory) => host.rt.setFooter?.(factory),
				getEditorComponent: () => host.rt.getEditorComponent?.(),
				setEditorComponent: (factory) => host.rt.setEditorComponent?.(factory),
				addAutocompleteProvider: (factory) => host.rt.addAutocompleteProvider?.(factory),
			},
		};
	}

	private api(source: string) {
		return {
			on: (event: string, h: Handler) => {
				const list = this.handlers.get(event) ?? [];
				list.push(h);
				this.handlers.set(event, list);
			},
			registerCommand: (name: string, def: { description?: string; handler: HostCommand["handler"] }) => {
				this.commands.set(name, { name, description: def.description, handler: def.handler });
			},
			registerTool: (def: any) => {
				if (!def?.name || typeof def.execute !== "function") return;
				if (typeof def.renderCall === "function" || typeof def.renderResult === "function") this.toolRenderers.set(def.name, { renderCall: def.renderCall, renderResult: def.renderResult, renderShell: def.renderShell });
				const ctx = this.ctx;
				this.tools.push({
					name: def.name,
					label: def.label ?? def.name,
					description: def.description ?? "",
					parameters: def.parameters,
					execute: async (id, params, signal, onUpdate) => {
						const r = await def.execute(id, params, signal, onUpdate, ctx);
						return { content: r?.content ?? [], details: r?.details ?? {}, ...(r?.isError ? { isError: true } : {}) };
					},
				} as AgentTool<any>);
			},
			sendMessage: (msg: InjectedMessage) => {
				if (msg?.display !== false) this.onDisplay(msg.customType, msg.details, msg.content, msg);
			},
			sendUserMessage: (content: string | Array<{ type: string; text?: string }>, opts?: { deliverAs?: "steer" | "followUp" }) => {
				const text = typeof content === "string" ? content : content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
				this.need(this.rt.sendUserMessage, "pi.sendUserMessage")(text, opts);
			},
			setModel: async (m: { provider?: string; id: string }) => (this.rt.setModel ? this.rt.setModel(m) : false),
			getThinkingLevel: () => this.rt.thinkingLevel?.() ?? "off",
			setThinkingLevel: (level: string) => this.need(this.rt.setThinkingLevel, "pi.setThinkingLevel")(level),
			registerMessageRenderer: (customType: string, renderer: (message: unknown, options: Record<string, unknown>, theme: unknown) => unknown) => {
				if (typeof renderer === "function") this.messageRenderers.set(customType, renderer);
			},
			registerShortcut: (key: string, def: { description?: string; handler: (ctx: HostCtx) => unknown }) => {
				if (typeof (def as { handler?: unknown } | undefined)?.handler === "function") this.shortcuts.set(key, def);
			},
			appendEntry: (customType: string, data?: unknown) => this.need(this.rt.appendEntry, "pi.appendEntry")(customType, data),
			appendUsage: (r: { kind: string; provider?: string; model?: string; usage: unknown; note?: string }) => this.need(this.rt.appendUsage, "pi.appendUsage")(r),
			setSessionName: (name: string) => this.need(this.rt.setSessionName, "pi.setSessionName")(name),
			getSessionName: () => this.rt.getSessionName?.(),
			setLabel: (id: string, label: string | undefined) => this.need(this.rt.setLabel, "pi.setLabel")(id, label),
			getActiveTools: () => this.rt.activeTools?.() ?? [],
			getAllTools: () => this.rt.allTools?.() ?? [],
			setActiveTools: (names: string[]) => this.need(this.rt.setActiveTools, "pi.setActiveTools")(names),
			getCommands: () => this.rt.commands?.() ?? [...this.commands.values()].map((c) => ({ name: c.name, description: c.description, source: "extension" })),
			getSettings: () => this.rt.settings?.() ?? {},
			// pi.exec: run a program without a shell (the API's result shape).
			exec: (cmd: string, args: string[] = [], opts: { signal?: AbortSignal; timeout?: number; cwd?: string; maxBuffer?: number } = {}) => execNoShell(cmd, args, { ...opts, cwd: opts.cwd ?? this.ctx.cwd }),
			// CLI flags from extensions: ta's parser does not know them, so they read their default.
			// pi.registerFlag: the value comes from the command line (--name / --name=value), else the default.
			registerFlag: (name: string, def: { default?: unknown; type?: string; description?: string }) => {
				this.flagDefs.set(name, def ?? {});
				const given = this.cliFlags[name];
				if (given === undefined) this.flags.set(name, def?.default);
				else if (def?.type === "boolean") this.flags.set(name, given === true || /^(1|true|yes|on)$/i.test(String(given)));
				else this.flags.set(name, given === true ? (def?.default ?? true) : given);
			},
			getFlag: (name: string) => (this.flags.has(name) ? this.flags.get(name) : undefined),
			// Before the runtime exists these queue (applied once it is wired).
			registerMcpServer: (name: string, config: Record<string, unknown>) => {
				if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid MCP server name ${name}`);
				if (this.rt.registerMcpServer) this.rt.registerMcpServer(name, config, source);
				else this.pending.push(() => this.rt.registerMcpServer?.(name, config, source));
			},
			unregisterMcpServer: (name: string) => this.rt.unregisterMcpServer?.(name),
			getMcpServers: () => this.rt.mcpServers?.() ?? [],
			// models.json-shaped providers ({ id/name, baseUrl, api, apiKey, models }); pi-ai Provider objects are not supported.
			registerProvider: (p: Record<string, unknown>, cfg?: Record<string, unknown>) => {
				const spec = typeof p === "string" ? { id: p, ...(cfg ?? {}) } : p;
				if (this.rt.registerProvider) this.rt.registerProvider(spec);
				// While loading: kept for the runtime's catalog, so a startup --model can name it.
				else this.earlyProviders.push(spec);
			},
			unregisterProvider: (id: string) => this.rt.unregisterProvider?.(id),
			// Rendering hooks of the API that ta draws its own way: accepted and ignored.
			registerEntryRenderer: () => {},
			registerToolRenderer: (resolver: (toolName: string, next: () => ToolRenderer | undefined) => ToolRenderer | undefined) => {
				if (typeof resolver === "function") this.rendererResolvers.push(resolver);
			},
			// One transformer per extension; registering again replaces it.
			registerMarkdownTransformer: (fn: (md: string, ctx: Record<string, unknown>) => string, opts?: { messageTypes?: string[] }) => {
				if (typeof fn === "function") this.markdownTransformers.set(source, { fn, types: opts?.messageTypes });
			},
			registerPendingNamespace: (namespace: { name: string; description?: string }, ready: Promise<unknown>) => {
				if (!namespace?.name) return;
				const entry = { namespace, ready: Promise.resolve(ready) };
				this.pendingNamespaces.set(namespace.name, entry);
				const done = () => {
					if (this.pendingNamespaces.get(namespace.name) === entry) this.pendingNamespaces.delete(namespace.name);
				};
				entry.ready.then(done, (e) => {
					this.log(`namespace ${namespace.name}: ${(e as Error)?.message ?? e}`);
					done();
				});
			},
			getPendingNamespaces: () => [...this.pendingNamespaces.values()],
			registerVirtualModel: (m: Record<string, unknown>) => {
				if (!m?.provider || !m?.id || typeof m.route !== "function") throw new Error("pi.registerVirtualModel: provider, id and route() are required");
				this.virtualModels.set(`${m.provider}/${m.id}`, m);
				this.rt.virtualModelsChanged?.();
			},
			unregisterVirtualModel: (provider: string, id: string) => {
				if (this.virtualModels.delete(`${provider}/${id}`)) this.rt.virtualModelsChanged?.();
			},
			// The event bus between extensions (pi.events): a plain in-process emitter.
			events: this.bus,
			_source: source,
		};
	}

	/** Providers registered while loading (the runtime adds them to its catalog before picking a model). */
	readonly earlyProviders: Array<Record<string, unknown>> = [];
	/** Calls made while loading, before the runtime is wired (queued, then applied). */
	private pending: Array<() => void> = [];
	/** Run queued registrations (the runtime calls this once wired). */
	flushPending(): void {
		const p = this.pending;
		this.pending = [];
		for (const f of p) {
			try {
				f();
			} catch (e) {
				this.log(`plugin registration failed: ${(e as Error).message}`);
			}
		}
	}
	/** Flags extensions registered (name -> value; the default unless set). */
	readonly flags = new Map<string, unknown>();
	/** --flags from the command line that ta itself does not know. */
	cliFlags: Record<string, string | boolean> = {};
	private busHandlers = new Map<string, Array<(d: unknown) => void>>();
	private bus = {
		on: (ev: string, h: (d: unknown) => void) => {
			const l = this.busHandlers.get(ev) ?? [];
			l.push(h);
			this.busHandlers.set(ev, l);
			return () => this.busHandlers.set(ev, (this.busHandlers.get(ev) ?? []).filter((x) => x !== h));
		},
		emit: (ev: string, d?: unknown) => {
			for (const h of this.busHandlers.get(ev) ?? []) {
				try {
					h(d);
				} catch {}
			}
		},
	};

	private need<T>(v: T | undefined, what: string): T {
		if (v === undefined) throw new Error(`${what} is not available in ta here`);
		return v;
	}

	/** Context handed to plugin handlers (an ExtensionContext subset). */
	get context(): HostCtx {
		return this.ctx;
	}

	/**
	 * Boundary events (turn_end, agent_before_settle): handlers may return
	 * { entries, continue }. Entries are collected in order; continue is true if
	 * any handler asked for it. Each handler sees the entries so far.
	 */
	async emitBoundary(event: string, payload: Record<string, unknown>): Promise<{ entries: Array<Record<string, unknown>>; continue: boolean }> {
		const entries: Array<Record<string, unknown>> = [];
		let cont = false;
		for (const h of this.handlers.get(event) ?? []) {
			try {
				const r = (await h({ type: event, ...payload, entries: [...entries], continue: cont }, this.ctx)) as { entries?: Array<Record<string, unknown>>; continue?: boolean } | undefined;
				if (r?.entries) {
					// Handlers return the full list (event.entries passed through); keep only new ones.
					for (const e of r.entries) if (!entries.includes(e)) entries.push(e);
				}
				if (r?.continue) cont = true;
			} catch (e) {
				this.log(`plugin ${event} handler failed: ${(e as Error).message}`);
			}
		}
		return { entries, continue: cont };
	}

	/** Load plugin entry files (absolute). */
	async load(files: string[]): Promise<void> {
		installAliases();
		this.files = files;
		// Import (compile) all plugins at once, then run their init in config order, so the
		// registration order (tools, handlers, renderers) stays exactly as before.
		// jiti compiles one file at a time (parallel compiles hold several transform states at
		// once: ~50 MB more peak RSS that never comes back); the plain-JS ones import in parallel.
		const one = async (f: string) => {
				if (!existsSync(f)) return { f, missing: true as const };
				try {
					return { f, mod: await importPlugin(f) };
				} catch (e) {
					return { f, err: e as Error };
				}
		};
		const isTs = (f: string) => /\.(m|c)?tsx?$/.test(f);
		const jsDone = Promise.all(files.filter((f) => !isTs(f)).map(one));
		const tsDone: Array<Awaited<ReturnType<typeof one>>> = [];
		for (const f of files.filter(isTs)) tsDone.push(await one(f));
		const byFile = new Map([...(await jsDone), ...tsDone].map((r) => [r.f, r]));
		const mods = files.map((f) => byFile.get(f)!);
		for (const r of mods) {
			if ("missing" in r) {
				this.log(`plugin not found: ${r.f}`);
				continue;
			}
			try {
				if ("err" in r) throw r.err;
				const init = (r.mod.default ?? r.mod) as (pi: unknown) => unknown;
				if (typeof init !== "function") throw new Error("no default export");
				await init(this.api(r.f));
				this.loaded.push(r.f);
			} catch (e) {
				this.log(`plugin ${r.f} not loaded: ${(e as Error).message.split("\n")[0]}`);
			}
		}
	}

	async emit(event: string, payload: Record<string, unknown> = {}): Promise<unknown[]> {
		const out: unknown[] = [];
		for (const h of this.handlers.get(event) ?? []) {
			try {
				out.push(await h({ type: event, ...payload }, this.ctx));
			} catch (e) {
				this.log(`plugin ${event} handler failed: ${(e as Error).message}`);
			}
		}
		return out;
	}

	/** before_agent_start: messages plugins inject for this run. */
	/**
	 * before_agent_start (pi): handlers see the prompt, the current system prompt and
	 * systemPromptOptions (tools, guidelines, sections, cwd, context files, skills), may add
	 * sections or guidelines there, inject a message, or return a systemPrompt that replaces the
	 * whole prompt. Returns the injected messages and what changed in the prompt.
	 */
	async beforeAgentStart(prompt: string, o: { systemPrompt?: string; options?: Record<string, unknown> } = {}): Promise<InjectedMessage[] & { systemPrompt?: string; sections?: Record<string, string>; guidelines?: string[] }> {
		const options = (o.options ?? {}) as Record<string, unknown> & { sections?: Record<string, string>; promptGuidelines?: string[] };
		const before = JSON.stringify({ s: options.sections ?? {}, g: options.promptGuidelines ?? [] });
		const results = await this.emit("before_agent_start", { prompt, messageType: "user", systemPrompt: o.systemPrompt ?? "", systemPromptOptions: options });
		const out = results.flatMap((r) => ((r as { message?: InjectedMessage })?.message ? [(r as { message: InjectedMessage }).message] : [])) as InjectedMessage[] & { systemPrompt?: string; sections?: Record<string, string>; guidelines?: string[] };
		for (const r of results) {
			const sp = (r as { systemPrompt?: unknown } | undefined)?.systemPrompt;
			if (typeof sp === "string") out.systemPrompt = sp;
		}
		if (JSON.stringify({ s: options.sections ?? {}, g: options.promptGuidelines ?? [] }) !== before) {
			out.sections = options.sections;
			out.guidelines = options.promptGuidelines;
		}
		return out;
	}

	private promptDepth = 0;
	/** Runs a dialog; nested ones share one ui_prompt_start / ui_prompt_end span. */
	async prompting<T>(kind: string, title: string | undefined, run: () => Promise<T>): Promise<T> {
		if (this.promptDepth++ === 0) void this.emit("ui_prompt_start", { reason: "ui_prompt", kind, title });
		try {
			return await run();
		} finally {
			if (--this.promptDepth === 0) void this.emit("ui_prompt_end", { reason: "ui_prompt", kind, title });
		}
	}

	/** The handlers of one event, in load order (for chained events such as tool_result). */
	handlersOf(event: string): Handler[] {
		return [...(this.handlers.get(event) ?? [])];
	}

	hasHandlers(event: string): boolean {
		return (this.handlers.get(event)?.length ?? 0) > 0;
	}

	async runCommand(name: string, args: string): Promise<boolean> {
		const c = this.commands.get(name);
		if (!c) return false;
		await c.handler(args, this.ctx);
		return true;
	}

	private dropInput(): void {
		for (const off of this.inputUnsubs) off();
		this.inputUnsubs = [];
	}

	async reload(): Promise<void> {
		await this.emit("session_shutdown", { reason: "reload" });
		this.dropInput();
		this.shortcuts.clear();
		this.busHandlers.clear();
		this.handlers.clear();
		this.commands.clear();
		this.tools.length = 0;
		this.loaded.length = 0;
		await this.load(this.files);
		await this.emit("session_start", { reason: "reload" });
	}

	async shutdown(o: { reason?: string; targetSessionFile?: string } = { reason: "quit" }): Promise<void> {
		await this.emit("session_shutdown", o);
		this.dropInput();
	}
}

// ---- which plugins ---------------------------------------------------------
export function pluginConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.TA_PLUGINS_FILE || join(configDir(env), "plugins.json");
}

/**
 * Plugin specs from TA_PLUGINS, else plugins.json, else defaults. `forUpdate`: the list is about to
 * be changed and saved, so a file that cannot be read throws instead of reading as the defaults.
 */
export function pluginSpecs(env: NodeJS.ProcessEnv = process.env, forUpdate = false): string[] {
	if (env.TA_PLUGINS !== undefined) return env.TA_PLUGINS.split(",").map((s) => s.trim()).filter(Boolean);
	const p = pluginConfigPath(env);
	if (existsSync(p)) {
		try {
			const d = forUpdate ? readJsonObject<{ plugins?: string[] }>(p) : (parseJson(readFileSync(p, "utf8")) as { plugins?: string[] });
			if (Array.isArray(d.plugins)) return d.plugins;
		} catch (e) {
			if (forUpdate) throw e;
		}
	}
	return DEFAULT_PLUGINS;
}

/** Resolve one spec to entry files. npm:<pkg> uses the package's "pi.extensions". */
export function resolvePlugin(spec: string, agentDir: string): string[] {
	if (spec.startsWith("npm:")) {
		const name = spec.slice(4).replace(/@[^@/]+$/, ""); // drop @version
		const dir = join(agentDir, "npm", "node_modules", name);
		const pkgFile = join(dir, "package.json");
		if (!existsSync(pkgFile)) return [];
		const pkg = parseJson(readFileSync(pkgFile, "utf8")) as { pi?: { extensions?: string[] }; main?: string };
		const entries = pkg.pi?.extensions ?? [pkg.main ?? "index.js"];
		return entries.map((e) => join(dir, e));
	}
	if (spec.startsWith("pkg:")) {
		const root = packageRoot(spec.slice(4));
		return root ? packageExtensions(root) : [];
	}
	if (spec.includes("/") || spec.includes("\\")) {
		const p = spec.replace(/^~/, homedir());
		// A directory is a package (a local package path).
		try {
			if (statSync(p).isDirectory()) return packageExtensions(p);
		} catch {}
		return [p];
	}
	return [join(agentDir, "extensions", spec)];
}

/** Write the enabled list to plugins.json (keeps other keys). */
export function savePluginSpecs(specs: string[], env: NodeJS.ProcessEnv = process.env): string {
	const p = pluginConfigPath(env);
	writeJsonFile(p, { ...readJsonObject<Record<string, unknown>>(p), plugins: specs });
	return p;
}

/** Plugins ta can host here: extensions with a default export, and extension packages. */
export function availablePlugins(agentDir: string): string[] {
	const out: string[] = [];
	const ext = join(agentDir, "extensions");
	if (existsSync(ext)) for (const f of readdirSync(ext)) if (/\.(ts|js|mjs)$/.test(f)) out.push(f);
	const pkgs = join(agentDir, "npm", "node_modules");
	if (existsSync(pkgs))
		for (const n of readdirSync(pkgs)) {
			try {
				const pkg = parseJson(readFileSync(join(pkgs, n, "package.json"), "utf8")) as { pi?: unknown };
				if (pkg.pi) out.push(`npm:${n}`);
			} catch {}
		}
	return out;
}

export function pluginFiles(agentDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	return pluginSpecs(env).flatMap((s) => resolvePlugin(s, agentDir));
}

/** Skill dirs contributed by enabled npm plugins (the package's "pi.skills" manifest field). */
export function pluginSkillDirs(agentDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const out: string[] = [];
	for (const s of pluginSpecs(env)) {
		if (s.startsWith("pkg:")) {
			const root = packageRoot(s.slice(4), env);
			if (root) out.push(...packageSkillDirs(root));
			continue;
		}
		if (!s.startsWith("npm:")) {
			// Local package directory: its skills load with it.
			const p = s.replace(/^~/, homedir());
			try {
				if ((s.includes("/") || s.includes("\\")) && statSync(p).isDirectory()) out.push(...packageSkillDirs(p));
			} catch {}
			continue;
		}
		const dir = join(agentDir, "npm", "node_modules", s.slice(4).replace(/@[^@/]+$/, ""));
		try {
			const pkg = parseJson(readFileSync(join(dir, "package.json"), "utf8")) as { pi?: { skills?: string[] } };
			for (const k of pkg.pi?.skills ?? []) out.push(join(dir, k));
		} catch {}
	}
	return out;
}

