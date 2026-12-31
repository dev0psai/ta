// The `codemode` tool: the model writes JavaScript that calls the other tools in
// a QuickJS sandbox (@earendil-works/pi-codemode). Only what the script
// returns or prints reaches the model. Off by default, as in pi: turned on with
// `--tools +codemode` or `defaultTools: ["+codemode"]` in settings.json.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { CodemodeOutputItem, CodemodeResult } from "@earendil-works/pi-codemode";
// The sandbox (QuickJS WASM) and discovery load on the first codemode call: most sessions never
// use codemode, and the modules cost a few MB per tab. The description is static text.
const lib = () => import("@earendil-works/pi-codemode");
const disc = () => import("@earendil-works/pi-codemode/discovery");
// Same text as pi-codemode/discovery CODEMODE_DESCRIPTION (checked by a test).
export const CODEMODE_DESCRIPTION = "Run JavaScript in a sandbox: the input is the raw body of an async function (not JSON, no code fence). Tools are `await tools.<name>(args)`: the tools you are offered, and the tools and namespaces in the `codemode` section. Calls resolve to JSON values, or text for tools without an output type, and reject on failure, unless a tool with an output type resolves with a value reporting it (check its fields). Only what you `return` or `text()` comes back, so filter, join and count inside the script.\nBefore first use, `return await api(...)` shows APIs: a namespace (signatures, or its tool names when it is large), tools by name (with their whole documentation), or `{ query: \"what you want to do\", namespace? }` to search. Ask for everything you need in one call; \"…\" marks text cut short.\nAlso: `console.log()`, `image(dataUrlOrImageBlock)`, `exit()`, `store(key, value)`/`load(key)` across calls, an optional first line `// @options: {\"max_output_tokens\": 10000, \"timeout_ms\": 60000}`.";
import { obj, str } from "@earendil-works/pi-schema";
import type { Entry } from "./session.ts";

export const CODEMODE_TOOL = "codemode";
/** Custom entry type for store() writes; resumed sessions keep the values. */
export const STORE_ENTRY = "codemode-store";

const MEMORY_LIMIT = 256 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
const CHARS_PER_TOKEN = 4;

/** What scripts get from tools.bash(): the structured bash result. */
const BASH_OUTPUT = {
	type: "object",
	properties: {
		output: { type: "string" },
		truncated: { type: "boolean" },
		exit_code: { type: ["integer", "null"] },
		wall_time_seconds: { type: "number" },
	},
	required: ["output", "truncated", "exit_code", "wall_time_seconds"],
};
const TEXT_OUTPUT = { type: "string" };
const MCP_OUTPUT = { type: "object", description: "MCP CallToolResult: { content, isError?, structuredContent? }" };

function outputSchemaOf(name: string): object {
	if (name === "bash") return BASH_OUTPUT;
	if (name.startsWith("mcp__")) return MCP_OUTPUT;
	return TEXT_OUTPUT;
}

type Result = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: unknown; isError?: boolean };
const textOf = (r: Result) => r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");

/** The value a script receives for a nested call (toScriptValue). */
function scriptValue(name: string, r: Result): unknown {
	const d = r.details as Record<string, unknown> | undefined;
	if (name === "bash" && d && typeof d.output === "string") return d;
	if (name.startsWith("mcp__") && d?.mcp) return d.mcp;
	if (r.isError) throw new Error(textOf(r) || `Tool "${name}" failed`);
	const img = r.content.find((c) => c.type === "image");
	if (name === "read" && img) return { type: "image", data: img.data, mimeType: img.mimeType, note: textOf(r) };
	return textOf(r);
}

/** load() values: the codemode-store entries on the branch, applied from the root. */
export function readStore(branch: Entry[]): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const e of branch as Array<Entry & { customType?: string; data?: { set?: Record<string, unknown>; delete?: string[] } }>) {
		if (e.type !== "custom" || e.customType !== STORE_ENTRY || !e.data || typeof e.data.set !== "object" || !Array.isArray(e.data.delete)) continue;
		for (const k of e.data.delete) store.delete(k);
		for (const [k, v] of Object.entries(e.data.set)) store.set(k, v);
	}
	return Object.fromEntries(store);
}

const valueText = (v: unknown) => (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));

/** Layout: `==> text N/M <==` between several text items, console lines in one block at the end. */
function formatOutput(output: CodemodeOutputItem[]) {
	const total = output.filter((i) => i.type === "text" && !i.console).length;
	const items: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
	const consoleLines: string[] = [];
	let n = 0;
	for (const i of output) {
		if (i.type === "image") items.push(i);
		else if (i.console) consoleLines.push(i.text);
		else {
			n++;
			items.push({ type: "text", text: total > 1 ? `==> text ${n}/${total} <==\n${i.text}` : i.text });
		}
	}
	if (consoleLines.length) items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	return items;
}

function joinText<T extends { type: string; text?: string }>(items: T[]): T[] {
	const out: T[] = [];
	for (const i of items) {
		const last = out.at(-1);
		if (i.type === "text" && last?.type === "text") last.text = last.text && !last.text.endsWith("\n") ? `${last.text}\n${i.text}` : `${last.text}${i.text}`;
		else out.push(i.type === "text" ? ({ ...i } as T) : i);
	}
	return out;
}

let tmpDir: string | undefined;
function spill(ext: string, data: string | Buffer): string {
	tmpDir ??= mkdtempSync(join(tmpdir(), "ta-codemode-"));
	const p = join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
	writeFileSync(p, data);
	return p;
}

function formatError(r: Extract<CodemodeResult, { ok: false }>): string {
	const e = r.error;
	const head = e.kind === "script" ? (e.stack ?? `${e.name ?? "Error"}: ${e.message}`) : e.kind === "timeout" ? `Script timed out: ${e.message}` : e.kind === "aborted" ? `Script aborted: ${e.message}` : `Script sandbox failed: ${e.message}`;
	const calls = r.calls.length ? `Tool calls made before the failure (they are not undone): ${r.calls.map((c) => `${c.name} (${c.status})`).join(", ")}` : "No tool calls were made.";
	return `${head}\n\n${calls}`;
}

// Scripts running at once across the process, each up to MEMORY_LIMIT (pi: PI_CODEMODE_MAX_WORKERS,
// default 2; others wait up to a minute in arrival order).
const WORKER_WAIT_MS = 60_000;
const maxWorkers = () => {
	const v = Number(process.env.TA_CODEMODE_MAX_WORKERS ?? process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(v) && v > 0 ? v : 2;
};
let activeWorkers = 0;
const waiters: Array<() => void> = [];
function reserveWorker(signal?: AbortSignal): Promise<"reserved" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	if (activeWorkers < maxWorkers()) {
		activeWorkers++;
		return Promise.resolve("reserved");
	}
	return new Promise((resolve) => {
		const grant = () => done("reserved");
		const done = (r: "reserved" | "aborted" | "timeout") => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const i = waiters.indexOf(grant);
			if (i >= 0) waiters.splice(i, 1);
			if (r === "reserved") activeWorkers++;
			resolve(r);
		};
		const onAbort = () => done("aborted");
		const timer = setTimeout(() => done("timeout"), WORKER_WAIT_MS);
		waiters.push(grant);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
function releaseWorker(): void {
	activeWorkers = Math.max(0, activeWorkers - 1);
	if (activeWorkers < maxWorkers()) waiters[0]?.();
}

export interface CodemodeHost {
	/** Tools a script may call (the active ones; codemode itself is left out). */
	tools(): AgentTool<any>[];
	branch(): Entry[];
	appendEntry(customType: string, data: unknown): void;
	/** Namespaces whose tools are still coming (pi.registerPendingNamespace). */
	pending?(): Array<{ namespace: { name: string; description?: string }; ready: Promise<unknown> }>;
}

export function makeCodemodeTool(host: CodemodeHost): AgentTool<any> {
	return {
		name: CODEMODE_TOOL,
		label: CODEMODE_TOOL,
		description: CODEMODE_DESCRIPTION,
		parameters: obj({ code: str({ description: "Raw JavaScript source." }) }),
		executionMode: "sequential",
		execute: async (_id, params, signal, onUpdate) => {
			const { CodemodeSandbox, findToolNamed, loadQuickJSWasm, pendingNamespaceOf, parseCodemodeSource, renderToolSample } = await lib();
			const { DISCOVERY_GLOBALS, discover } = await disc();
			const startedAt = performance.now();
			const { code, options } = parseCodemodeSource(String(params.code ?? ""));
			const callable = host.tools().filter((t) => t.name !== CODEMODE_TOOL);
			const rows: Array<{ name: string; status: string }> = [];
			const publish = () => onUpdate?.({ content: [{ type: "text", text: rows.map((r) => `${r.status === "running" ? "…" : r.status === "ok" ? "✓" : "✗"} ${r.name}`).join("\n") }], details: { calls: rows } } as never);
			const declared = callable.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as object, outputSchema: outputSchemaOf(t.name) }));
			const pending = host.pending?.() ?? [];
			const pendingNames = pending.map((p) => p.namespace.name);
			const catalog = { tools: declared.map((d) => ({ ...d, namespace: d.name.startsWith("mcp__") ? d.name.split("__")[1] : undefined })), namespaces: [...new Set(declared.filter((d) => d.name.startsWith("mcp__")).map((d) => d.name.split("__")[1]))].map((name) => ({ name })) };
			const sandbox = new CodemodeSandbox({
				tools: callable.map((t, i) => ({
					name: t.name,
					description: renderToolSample(declared[i] as never),
					execute: (args: unknown, ctx: { signal: AbortSignal }) => runTool(t, args, ctx.signal),
				})),
				globals: DISCOVERY_GLOBALS.map((name) => ({ name, spread: true, execute: (args: unknown) => discover(catalog as never, name, args as unknown[]) })),
				timeoutMs: options.timeoutMs ?? Number.POSITIVE_INFINITY,
				memoryLimitBytes: MEMORY_LIMIT,
				wasm: loadQuickJSWasm(),
			});
			async function runTool(t: AgentTool<any>, args: unknown, signal: AbortSignal): Promise<unknown> {
				const row = { name: t.name, status: "running" };
				rows.push(row);
				publish();
				try {
					const valid = validateToolArguments(t as never, { type: "toolCall", id: "codemode", name: t.name, arguments: (args ?? {}) as never });
					const r = (await t.execute(`codemode-${rows.length}`, valid, signal)) as Result;
					row.status = r.isError ? "error" : "ok";
					return scriptValue(t.name, r);
				} catch (e) {
					row.status = signal.aborted ? "cancelled" : "error";
					throw e;
				} finally {
					publish();
				}
			}
			// A call into a namespace that is still connecting waits for it (a minute at most), then runs the tool.
			const executePending = async (name: string, args: unknown, ctx: { signal: AbortSignal }) => {
				const ns = pendingNamespaceOf(name, pendingNames);
				const entry = pending.find((p) => p.namespace.name === ns);
				if (entry) await Promise.race([entry.ready.catch(() => {}), new Promise((r) => setTimeout(r, 60_000))]);
				const under = host.tools().filter((t) => t.name.startsWith(`${ns}__`));
				const tool = findToolNamed(under.map((t) => ({ name: t.name })), name);
				const t = tool && under.find((x) => x.name === tool.name);
				if (!t) throw new Error(`Tool "${name}" is not available: ${ns} ${under.length ? `has no such tool. Its tools: ${under.slice(0, 10).map((x) => x.name).join(", ")}` : "has no tools"}`);
				return runTool(t, args, ctx.signal);
			};
			let result: CodemodeResult;
			const slot = await reserveWorker(signal);
			if (slot !== "reserved") {
				await sandbox.close();
				throw new Error(slot === "aborted" ? "aborted" : `codemode: no free worker after ${WORKER_WAIT_MS / 1000}s (PI_CODEMODE_MAX_WORKERS=${maxWorkers()})`);
			}
			try {
				result = await sandbox.execute(code, { signal, store: readStore(host.branch()), pendingNamespaces: pendingNames, executePending });
			} finally {
				releaseWorker();
				await sandbox.close();
			}
			const out = [...result.output];
			if (result.ok) {
				const { set, delete: del } = result.storeWrites;
				if (Object.keys(set).length || del.length) host.appendEntry(STORE_ENTRY, { set, delete: del });
				if (result.value !== undefined) out.push({ type: "text", text: valueText(result.value) });
			}
			let items = formatOutput(out);
			if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result)}` });
			items = joinText(items);
			// Token budget: keep the start and end, the full text goes to a temp file.
			const texts = items.filter((i) => i.type === "text").map((i) => (i as { text: string }).text);
			const combined = texts.join("\n");
			const budget = (options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS) * CHARS_PER_TOKEN;
			if (combined.length > budget) {
				const head = combined.slice(0, Math.floor(budget / 2));
				const tail = combined.slice(combined.length - (budget - head.length));
				const p = spill(".txt", combined);
				items = [{ type: "text", text: `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split("\n").length}\n\n${head}…${Math.ceil((combined.length - budget) / CHARS_PER_TOKEN)} tokens truncated…${tail}\n\n[Full output: ${p} (read with offset/limit)]` }, ...items.filter((i) => i.type === "image")];
			}
			// Images are saved, with the path named before each one.
			const ext: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };
			items = joinText(
				items.flatMap((i) => {
					if (i.type !== "image") return [i];
					try {
						return [{ type: "text" as const, text: `[Image saved to ${spill(ext[i.mimeType] ?? ".bin", Buffer.from(i.data, "base64"))} (${i.mimeType})]` }, i];
					} catch (e) {
						return [{ type: "text" as const, text: `[Image could not be saved: ${(e as Error).message}]` }, i];
					}
				}),
			);
			const wall = ((performance.now() - startedAt) / 1000).toFixed(1);
			return {
				content: [{ type: "text", text: `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wall} seconds\nOutput:\n` }, ...items],
				details: { calls: rows },
				...(result.ok ? {} : { isError: true }),
			} as never;
		},
	};
}
