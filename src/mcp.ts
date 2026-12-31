// Minimal MCP client: mcp.json (the data folder's, plus the project's .ta/mcp.json or .pi/mcp.json
// in trusted projects), stdio and streamable-HTTP servers, tools exposed to the
// model directly as mcp__<server>__<tool>. HTTP servers without an
// Authorization header can sign in with OAuth in the browser (mcp-oauth.ts).
// `enabled: false` in mcp.json and /mcp off (ta's settings) skip a server.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { accessToken, type OAuthConfig } from "./mcp-oauth.ts";
import { projectDirs } from "./naming.ts";
import { parseJson } from "./jsonfile.ts";

export interface McpServerSpec {
	name: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
	oauth?: OAuthConfig;
	enabled?: boolean;
	timeout?: number;
	description?: string;
	source: string;
	/** pi: how the model reaches the server's tools (default codemode; "codemode-deferred" = codemode). */
	exposure?: McpExposure;
	/** pi: per-tool exposure; exact names win over "*" patterns, first matching pattern wins. */
	toolExposure?: Record<string, McpExposure>;
}

export type McpExposure = "direct" | "codemode" | "deferred" | "hidden";

/** A tool with pi's exposure and namespace (MCP tools, extension tools registered with them). */
export type ExposedTool = AgentTool<any> & { exposure?: McpExposure | "model-only"; namespace?: { name: string; aliases?: string[]; description?: string; instructions?: string } };
const EXPOSURES = new Set(["direct", "codemode", "deferred", "hidden"]);

/** pi's getMcpToolExposure: a tool's exposure from toolExposure (exact, then patterns) or the server's. */
export function mcpToolExposure(spec: Pick<McpServerSpec, "exposure" | "toolExposure">, tool: string): McpExposure {
	const o = spec.toolExposure ?? {};
	if (o[tool] !== undefined) return o[tool];
	for (const [pattern, e] of Object.entries(o)) {
		if (!pattern.includes("*")) continue;
		const re = new RegExp(`^${pattern.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
		if (re.test(tool)) return e;
	}
	return spec.exposure ?? "codemode";
}

/** Normalize a config exposure value ("codemode-deferred" is pi's alias for codemode). */
function exposureOf(v: unknown): McpExposure | undefined {
	const x = v === "codemode-deferred" ? "codemode" : v;
	return typeof x === "string" && EXPOSURES.has(x) ? (x as McpExposure) : undefined;
}

/** Parameter names every provider accepts (pi: isMcpInputSchemaDeclarable). */
export function declarableSchema(schema: unknown): boolean {
	const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
	return Object.keys(props).every((k) => /^[A-Za-z0-9_.-]+$/.test(k));
}

export type McpState = "off" | "connecting" | "connected" | "failed" | "needs-auth";

/** Thrown on HTTP 401 from a server that can use OAuth. */
export class NeedsAuth extends Error {
	readonly wwwAuthenticate: string | null;
	constructor(www: string | null) {
		super("needs sign-in: /mcp login <server>");
		this.wwwAuthenticate = www;
	}
}

export interface McpStatus {
	name: string;
	state: McpState;
	tools: number;
	error?: string;
	source: string;
	transport: "stdio" | "http";
}

const home = (s: string) => s.replace(/^~(?=\/|$)/, homedir());

/** ${VAR} from the environment; a value that is "!command" runs it. */
export function expandValue(v: string, env: NodeJS.ProcessEnv): string {
	if (v.startsWith("!")) {
		try {
			return execFileSync("/bin/sh", ["-c", v.slice(1)], { encoding: "utf8", timeout: 15_000, env }).trim();
		} catch {
			return "";
		}
	}
	return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => env[k] ?? "");
}

/** Servers from the user file, overlaid by the project file (trusted projects only). */
export function loadMcpConfig(agentDir: string, cwd: string, trusted: boolean): McpServerSpec[] {
	const out = new Map<string, McpServerSpec>();
	// The project's files overlay the user file; .ta wins over .pi when both exist (read last).
	const files = [join(agentDir, "mcp.json"), ...(trusted ? projectDirs(cwd).reverse().map((d) => join(d, "mcp.json")) : [])];
	for (const f of files) {
		if (!existsSync(f)) continue;
		let j: { mcpServers?: Record<string, Partial<McpServerSpec> & { type?: string }> };
		try {
			j = parseJson(readFileSync(f, "utf8"));
		} catch {
			continue;
		}
		for (const [name, s] of Object.entries(j.mcpServers ?? {})) {
			if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
			const prev = out.get(name);
			// A project entry without command/url/type only overrides enabled, exposure, toolExposure (pi).
			if (prev && !s.command && !s.url && !s.type) {
				if (s.enabled !== undefined) prev.enabled = s.enabled;
				if (exposureOf(s.exposure)) prev.exposure = exposureOf(s.exposure);
				if (s.toolExposure) prev.toolExposure = { ...(prev.toolExposure ?? {}), ...normToolExposure(s.toolExposure) };
				continue;
			}
			out.set(name, { ...s, name, source: f, exposure: exposureOf(s.exposure), toolExposure: s.toolExposure ? normToolExposure(s.toolExposure) : undefined } as McpServerSpec);
		}
	}
	return [...out.values()];
}

function normToolExposure(o: Record<string, unknown>): Record<string, McpExposure> {
	const out: Record<string, McpExposure> = {};
	for (const [k, v] of Object.entries(o)) {
		const e = exposureOf(v);
		if (e) out[k] = e;
	}
	return out;
}

/** mcp.json top level "autoEnableCodemode" (default true); a project file overrides the user's. */
export function mcpAutoEnableCodemode(agentDir: string, cwd: string, trusted: boolean): boolean {
	let v = true;
	for (const f of [join(agentDir, "mcp.json"), ...(trusted ? projectDirs(cwd).reverse().map((d) => join(d, "mcp.json")) : [])]) {
		if (!existsSync(f)) continue;
		try {
			const j = parseJson<{ autoEnableCodemode?: unknown }>(readFileSync(f, "utf8"));
			if (typeof j.autoEnableCodemode === "boolean") v = j.autoEnableCodemode;
		} catch {}
	}
	return v;
}

/** Tool naming: mcp__<server>__<tool>, non [A-Za-z0-9_] -> _. */
export function mcpToolName(server: string, tool: string): string {
	return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
}

type Json = Record<string, unknown>;

/** One server connection (JSON-RPC 2.0). */
class Connection {
	private nextId = 1;
	private pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>();
	private proc?: ChildProcess;
	private buf = "";
	private sessionId?: string;
	stderr = "";
	readonly spec: McpServerSpec;
	private env: NodeJS.ProcessEnv;
	private cwd: string;

	constructor(spec: McpServerSpec, env: NodeJS.ProcessEnv, cwd: string) {
		this.spec = spec;
		this.env = env;
		this.cwd = cwd;
	}

	get transport(): "stdio" | "http" {
		return this.spec.url ? "http" : "stdio";
	}

	private timeoutMs(): number {
		return (this.spec.timeout ?? 60) * 1000;
	}

	async start(): Promise<void> {
		if (this.spec.url) return;
		if (!this.spec.command) throw new Error("no command or url");
		const env = { ...this.env };
		for (const [k, v] of Object.entries(this.spec.env ?? {})) env[k] = expandValue(v, this.env);
		this.proc = spawn(home(this.spec.command), (this.spec.args ?? []).map(home), {
			cwd: this.spec.cwd ? resolve(this.cwd, home(this.spec.cwd)) : this.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		this.proc.stdout!.setEncoding("utf8");
		this.proc.stdout!.on("data", (d: string) => {
			this.buf += d;
			let i: number;
			while ((i = this.buf.indexOf("\n")) >= 0) {
				const line = this.buf.slice(0, i).trim();
				this.buf = this.buf.slice(i + 1);
				if (line) this.onMessage(line);
			}
		});
		this.proc.stderr!.on("data", (d) => (this.stderr = (this.stderr + d).slice(-2000)));
		const failAll = (why: string) => {
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.fail(new Error(why));
			}
			this.pending.clear();
		};
		this.proc.on("error", (e) => failAll(e.message));
		this.proc.on("exit", (code) => failAll(`server exited (${code})${this.stderr ? `: ${this.stderr.trim().split("\n").pop()}` : ""}`));
	}

	private onMessage(line: string): void {
		let m: { id?: number; result?: unknown; error?: { message?: string }; method?: string };
		try {
			m = JSON.parse(line);
		} catch {
			return;
		}
		if (m.id !== undefined && this.pending.has(m.id) && !m.method) {
			const p = this.pending.get(m.id)!;
			this.pending.delete(m.id);
			clearTimeout(p.timer);
			if (m.error) p.fail(new Error(m.error.message ?? "MCP error"));
			else p.ok(m.result);
		} else if (m.method && m.id !== undefined) {
			// Server -> client requests (roots/list, sampling...): answer roots, refuse the rest.
			const result = m.method === "roots/list" ? { roots: [{ uri: `file://${this.cwd}`, name: "cwd" }] } : undefined;
			this.write(result ? { jsonrpc: "2.0", id: m.id, result } : { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported" } });
		}
	}

	private write(msg: Json): void {
		this.proc?.stdin?.write(`${JSON.stringify(msg)}\n`);
	}

	async request(method: string, params: Json = {}, signal?: AbortSignal): Promise<unknown> {
		const id = this.nextId++;
		const msg = { jsonrpc: "2.0", id, method, params };
		if (this.spec.url) return this.httpRequest(msg, signal);
		return new Promise((ok, fail) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				fail(new Error(`${method} timed out after ${this.timeoutMs() / 1000}s`));
			}, this.timeoutMs());
			this.pending.set(id, { ok, fail, timer });
			signal?.addEventListener(
				"abort",
				() => {
					if (!this.pending.has(id)) return;
					clearTimeout(timer);
					this.pending.delete(id);
					this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "aborted" } });
					fail(new DOMException("aborted", "AbortError"));
				},
				{ once: true },
			);
			this.write(msg);
		});
	}

	notify(method: string, params: Json = {}): void {
		const msg = { jsonrpc: "2.0", method, params };
		if (this.spec.url) void this.httpRequest(msg).catch(() => {});
		else this.write(msg);
	}

	/** OAuth applies only without a configured Authorization header (pi). */
	get usesOAuth(): boolean {
		return !!this.spec.url && !Object.keys(this.spec.headers ?? {}).some((k) => k.toLowerCase() === "authorization");
	}

	private async httpRequest(msg: Json, signal?: AbortSignal): Promise<unknown> {
		const send = async (forceRefresh: boolean) => {
			const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" };
			for (const [k, v] of Object.entries(this.spec.headers ?? {})) headers[k] = expandValue(v, this.env);
			if (this.usesOAuth) {
				const tok = await accessToken(this.spec.name, this.spec.url!, this.spec.oauth, this.env, forceRefresh);
				if (tok) headers.Authorization = `Bearer ${tok}`;
				else if (forceRefresh) return undefined;
			}
			if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
			const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs())]) : AbortSignal.timeout(this.timeoutMs());
			return fetch(this.spec.url!, { method: "POST", headers, body: JSON.stringify(msg), signal: sig });
		};
		let r = (await send(false))!;
		// Rejected token: refresh once, then report sign-in needed (pi).
		if (r.status === 401 && this.usesOAuth) r = (await send(true)) ?? r;
		const sid = r.headers.get("mcp-session-id");
		if (sid) this.sessionId = sid;
		if (r.status === 401 && this.usesOAuth) throw new NeedsAuth(r.headers.get("www-authenticate"));
		if (!("id" in msg)) return undefined;
		if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 401 ? " (needs sign-in: set an Authorization header in mcp.json)" : ""}`);
		const ct = r.headers.get("content-type") ?? "";
		const text = await r.text();
		const pick = (o: { id?: unknown; result?: unknown; error?: { message?: string } }) => {
			if (o.error) throw new Error(o.error.message ?? "MCP error");
			return o.result;
		};
		if (ct.includes("text/event-stream")) {
			for (const block of text.split(/\r?\n\r?\n/)) {
				const data = block
					.split(/\r?\n/)
					.filter((l) => l.startsWith("data:"))
					.map((l) => l.slice(5).trim())
					.join("\n");
				if (!data) continue;
				try {
					const o = JSON.parse(data);
					if (o.id === msg.id) return pick(o);
				} catch {}
			}
			throw new Error("no response in event stream");
		}
		return pick(JSON.parse(text));
	}

	close(): void {
		for (const p of this.pending.values()) clearTimeout(p.timer);
		this.pending.clear();
		const p = this.proc;
		if (!p || p.exitCode !== null) return;
		p.stdin?.end();
		const kill = (sig: NodeJS.Signals) => {
			try {
				if (process.platform !== "win32" && p.pid) process.kill(-p.pid, sig);
				else p.kill(sig);
			} catch {}
		};
		kill("SIGTERM");
		setTimeout(() => kill("SIGKILL"), 1500).unref();
	}
}

interface McpToolDef {
	name: string;
	description?: string;
	inputSchema?: Json;
}

/** All configured servers of one session. Tools appear once a server connects. */
export class McpHub {
	private conns = new Map<string, Connection>();
	private status = new Map<string, McpStatus>();
	private toolDefs = new Map<string, McpToolDef[]>();
	/** The server's instructions from initialize (a one-line summary goes into the prompt). */
	readonly instructions = new Map<string, string>();
	/** Last 401 challenge per server (its resource_metadata starts discovery). */
	readonly wwwAuth = new Map<string, string | null>();

	spec(name: string): McpServerSpec | undefined {
		return this.specs.find((s) => s.name === name);
	}

	private specs: McpServerSpec[];
	private env: NodeJS.ProcessEnv;
	private cwd: string;
	private disabled: Set<string>;
	onChange?: () => void;

	constructor(specs: McpServerSpec[], env: NodeJS.ProcessEnv, cwd: string, disabled: Set<string>, onChange?: () => void) {
		this.specs = specs;
		this.env = env;
		this.cwd = cwd;
		this.disabled = disabled;
		this.onChange = onChange;
		for (const s of specs) this.status.set(s.name, { name: s.name, state: "off", tools: 0, source: s.source, transport: s.url ? "http" : "stdio" });
	}

	/** pi.registerMcpServer: add (or replace) a server for this session; mcp.json wins on a name clash. */
	async register(spec: McpServerSpec): Promise<void> {
		const cur = this.specs.find((x) => x.name === spec.name);
		if (cur && !cur.source?.startsWith("extension")) return;
		this.unregister(spec.name);
		this.specs.push(spec);
		this.status.set(spec.name, { name: spec.name, state: "off", tools: 0, source: spec.source, transport: spec.url ? "http" : "stdio" });
		if (this.isEnabled(spec.name)) await this.connect(spec.name);
	}

	/** pi.unregisterMcpServer: close it and drop its tools (only extension-registered servers). */
	unregister(name: string): boolean {
		const i = this.specs.findIndex((x) => x.name === name && x.source?.startsWith("extension"));
		if (i < 0) return false;
		this.conns.get(name)?.close();
		this.conns.delete(name);
		this.toolDefs.delete(name);
		this.status.delete(name);
		this.specs.splice(i, 1);
		this.onChange?.();
		return true;
	}

	/** Configured servers (pi.getMcpServers). */
	servers(): McpServerSpec[] {
		return this.specs.slice();
	}

	/** Turn a server on or off for ta (the caller saves it). */
	setDisabled(name: string, off: boolean): void {
		if (off) this.disabled.add(name);
		else this.disabled.delete(name);
	}

	isEnabled(name: string): boolean {
		const s = this.specs.find((x) => x.name === name);
		return !!s && s.enabled !== false && !this.disabled.has(name);
	}

	/** Connect every enabled server; resolves when all have settled (each bounded by its timeout). */
	async connectAll(): Promise<void> {
		await Promise.all(this.specs.filter((s) => this.isEnabled(s.name)).map((s) => this.connect(s.name)));
	}

	async connect(name: string): Promise<void> {
		const spec = this.specs.find((s) => s.name === name);
		if (!spec) throw new Error(`no MCP server ${name}`);
		this.conns.get(name)?.close();
		const c = new Connection(spec, this.env, this.cwd);
		this.conns.set(name, c);
		const st = this.status.get(name)!;
		st.state = "connecting";
		st.error = undefined;
		this.onChange?.();
		try {
			await c.start();
			const init = (await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "ta", version: "1" } })) as { instructions?: string } | undefined;
			if (typeof init?.instructions === "string") this.instructions.set(name, init.instructions);
			c.notify("notifications/initialized");
			const tools: McpToolDef[] = [];
			let cursor: string | undefined;
			do {
				const r = (await c.request("tools/list", cursor ? { cursor } : {})) as { tools?: McpToolDef[]; nextCursor?: string };
				tools.push(...(r.tools ?? []));
				cursor = r.nextCursor;
			} while (cursor);
			this.toolDefs.set(name, tools);
			st.state = "connected";
			st.tools = tools.length;
		} catch (e) {
			st.state = e instanceof NeedsAuth ? "needs-auth" : "failed";
			st.error = (e as Error).message.replace("<server>", name);
			if (e instanceof NeedsAuth) this.wwwAuth.set(name, e.wwwAuthenticate);
			st.tools = 0;
			this.toolDefs.delete(name);
			c.close();
		}
		this.onChange?.();
	}

	disconnect(name: string): void {
		this.conns.get(name)?.close();
		this.conns.delete(name);
		this.toolDefs.delete(name);
		const st = this.status.get(name);
		if (st) Object.assign(st, { state: "off", tools: 0, error: undefined });
		this.onChange?.();
	}

	list(): McpStatus[] {
		return [...this.status.values()];
	}

	/** Agent tools for every connected server, with their exposure (hidden ones left out). */
	tools(): ExposedTool[] {
		const out: ExposedTool[] = [];
		for (const [server, defs] of this.toolDefs) {
			const conn = this.conns.get(server);
			if (!conn) continue;
			const spec = this.spec(server);
			for (const d of defs) {
				let exposure = mcpToolExposure(spec ?? {}, d.name);
				if (exposure === "hidden") continue;
				// A direct tool whose parameter names providers reject would fail every request: codemode only (pi).
				if (exposure === "direct" && !declarableSchema(d.inputSchema)) exposure = "codemode";
				out.push({
					exposure,
					namespace: { name: `mcp__${server}`, aliases: [server], description: spec?.description ?? this.instructions.get(server)?.split("\n")[0]?.slice(0, 250) },
					name: mcpToolName(server, d.name),
					label: `${server}:${d.name}`,
					description: (d.description ?? `${d.name} (MCP server ${server})`).slice(0, 1024),
					parameters: (d.inputSchema ?? { type: "object", properties: {} }) as never,
					execute: async (_id, params, signal) => {
						const r = (await conn.request("tools/call", { name: d.name, arguments: params ?? {} }, signal)) as {
							content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
							isError?: boolean;
							structuredContent?: unknown;
						};
						const content = (r.content ?? []).map((c) =>
							c.type === "text" ? { type: "text" as const, text: c.text ?? "" } : c.type === "image" && c.data ? { type: "image" as const, data: c.data, mimeType: c.mimeType ?? "image/png" } : { type: "text" as const, text: JSON.stringify(c) },
						);
						if (!content.length && r.structuredContent !== undefined) content.push({ type: "text", text: JSON.stringify(r.structuredContent, null, 1) });
						// details.mcp: the CallToolResult, which codemode scripts receive (pi).
						return { content: content.length ? content : [{ type: "text", text: "(no content)" }], details: { mcp: r }, isError: !!r.isError } as never;
					},
				});
			}
		}
		return out;
	}

	close(): void {
		for (const c of this.conns.values()) c.close();
		this.conns.clear();
	}
}
