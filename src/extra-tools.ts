// Tools that pi gets from extensions (web search, memory, transcription), rebuilt small:
//   web_search / web_fetch   LiteLLM search_tools proxy (Brave, Tavily fallback)
//   hindsight_recall / _retain / _reflect   explicit memory, next to the automatic recall/retain
//   transcribe_audio         local whisper.cpp through the dictation script (pi's, or voice/ta-dictate.*)
// Each tool is registered only when its backend is configured on this host,
// so a host without it pays no prompt tokens for a tool that cannot work.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { HindsightConfig } from "./hindsight.ts";

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: {}, ...(isError ? { isError } : {}) });

function clean(s: unknown): string {
	return String(s ?? "")
		.replace(/<[^>]+>/g, "")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.trim();
}

/** Readable text of an HTML or text page. */
export function pageText(raw: string): { title: string; text: string } {
	const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
	const title = m ? clean(m[1].replace(/\s+/g, " ")) : "";
	let t = raw
		.replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>|<\/p>|<\/div>|<\/h[1-6]>|<\/li>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	t = clean(t).replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n");
	return { title, text: t };
}

export function webTools(router: { baseUrl: string; apiKey: string | (() => Promise<string>) }): AgentTool<any>[] {
	const base = router.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
	const call = async (path: string, body: unknown, signal?: AbortSignal) => {
		const res = await fetch(`${base}/v1/search/${path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${typeof router.apiKey === "string" ? router.apiKey : await router.apiKey()}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
		});
		const raw = await res.text();
		let doc: any = null;
		try {
			doc = raw ? JSON.parse(raw) : null;
		} catch {}
		if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${String(doc?.error?.message ?? doc?.error ?? raw).slice(0, 200)}`);
		return doc ?? {};
	};

	const search: AgentTool<any> = {
		name: "web_search",
		label: "web_search",
		description: "Search the web (Brave, Tavily fallback) for current facts: versions, docs, pricing, releases. Returns titles, URLs and snippets.",
		parameters: obj({
			query: str({ description: "Search query" }),
			count: opt(int({ description: "Results, default 5, max 20" })),
			provider: opt(str({ description: "brave (default) or tavily" })),
		}),
		execute: async (_id, p, signal) => {
			const n = Math.min(Math.max(Number(p.count) || 5, 1), 20);
			const order = p.provider === "tavily" ? ["tavily-search", "brave-search"] : ["brave-search", "tavily-search"];
			let err: unknown;
			for (const tool of order) {
				try {
					const doc = await call(tool, { query: p.query, max_results: n }, signal);
					const r: any[] = Array.isArray(doc.results) ? doc.results : [];
					if (!r.length) continue;
					return text(r.map((x, i) => `${i + 1}. ${clean(x.title)}\n   ${x.url ?? ""}\n   ${clean(x.snippet ?? x.content).slice(0, 500)}`).join("\n\n"));
				} catch (e) {
					err = e;
				}
			}
			return text(`No results for "${p.query}".${err ? ` (${(err as Error).message})` : ""}`);
		},
	};

	const fetchTool: AgentTool<any> = {
		name: "web_fetch",
		label: "web_fetch",
		description: "Fetch one URL and return its readable text (first ~20k chars).",
		parameters: obj({ url: str({ description: "http(s) URL" }) }),
		execute: async (_id, p, signal) => {
			if (!/^https?:\/\//i.test(String(p.url))) return text("url must start with http:// or https://", true);
			try {
				// identity: a globally preloaded undici dispatcher (NODE_OPTIONS on
				// a Mac) skips fetch's decompression and returns raw brotli.
				const res = await fetch(p.url, {
					headers: { "User-Agent": "tim-agent/1", Accept: "text/html,text/plain,*/*", "Accept-Encoding": "identity" },
					signal: AbortSignal.timeout(45_000),
				});
				const pg = pageText(await res.text());
				return text(`${pg.title ? `${pg.title}\n\n` : ""}${pg.text.slice(0, 20_000)}`, !res.ok);
			} catch (e) {
				return text(`fetch failed: ${(e as Error).message}`, true);
			}
		},
	};
	return [search, fetchTool];
}

export function hindsightTools(cfg: HindsightConfig): AgentTool<any>[] {
	const url = (path: string) => `${cfg.apiUrl}/v1/default/banks/${encodeURIComponent(cfg.bank)}${path}`;
	const headers = { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey ?? ""}` };
	const post = async (path: string, body: unknown) => {
		const res = await fetch(url(path), { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(cfg.timeoutMs) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return res.json() as Promise<any>;
	};
	return [
		{
			name: "hindsight_recall",
			label: "hindsight_recall",
			description: "Search the user's long-term memory (Hindsight) for facts, past decisions and solutions. Use when asked to recall or when past context is needed.",
			parameters: obj({ query: str() }),
			execute: async (_id, p) => {
				try {
					const d = await post("/memories/recall", { query: p.query, budget: cfg.budget, query_timestamp: new Date().toISOString(), ...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}) });
					const r = (d.results ?? []).map((x: any) => `- ${x.text}`);
					return text(r.length ? r.join("\n") : "No memories found.");
				} catch (e) {
					return text(`recall failed: ${(e as Error).message}`, true);
				}
			},
		},
		{
			name: "hindsight_retain",
			label: "hindsight_retain",
			description: "Save an explicit fact to long-term memory. Only when the user asks; conversations are retained automatically.",
			parameters: obj({ content: str({ description: "The fact, with enough context to stand alone" }) }),
			execute: async (_id, p) => {
				try {
					await post("/memories", { items: [{ content: p.content, context: "tim-agent: explicit user save", timestamp: new Date().toISOString() }], async: false });
					return text("Memory retained.");
				} catch (e) {
					return text(`retain failed: ${(e as Error).message}`, true);
				}
			},
		},
		{
			name: "hindsight_reflect",
			label: "hindsight_reflect",
			description: "Answer a question by synthesizing across long-term memory.",
			parameters: obj({ query: str() }),
			execute: async (_id, p) => {
				try {
					const d = await post("/memories/reflect", { query: p.query });
					return text(String(d.text ?? d.answer ?? JSON.stringify(d)).slice(0, 8000));
				} catch (e) {
					return text(`reflect failed: ${(e as Error).message}`, true);
				}
			},
		},
	];
}

/**
 * The dictation script: PI_DICTATE_BIN, pi's (~/.pi/agent/bin/pi-dictate.*), else the one bundled
 * with tim-agent (voice/ta-dictate.*).
 */
export function dictateScript(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const ext = process.platform === "win32" ? "cmd" : "sh";
	if (env.PI_DICTATE_BIN) return existsSync(env.PI_DICTATE_BIN) ? env.PI_DICTATE_BIN : undefined;
	return [join(homedir(), ".pi", "agent", "bin", `pi-dictate.${ext}`), join(dirname(fileURLToPath(import.meta.url)), "..", "voice", `ta-dictate.${ext}`)].find((p) => existsSync(p));
}

export function transcribeTool(script: string): AgentTool<any> {
	return {
		name: "transcribe_audio",
		label: "transcribe_audio",
		description: "Transcribe a local audio or video file to text (local whisper.cpp, offline).",
		parameters: obj({ path: str({ description: "Audio/video file path" }), language: opt(str({ description: "e.g. en, ru; omit to detect" })) }),
		execute: (_id, p, signal) =>
			new Promise((done) => {
				const target = String(p.path).startsWith("~") ? join(homedir(), String(p.path).slice(1)) : String(p.path);
				if (!existsSync(target)) return done(text(`No such file: ${target}`, true));
				const env = { ...process.env, ...(p.language ? { PI_DICTATE_LANG: String(p.language) } : {}) };
				const child =
					process.platform === "win32"
						? spawn("cmd.exe", ["/c", script, "file", target], { env, signal })
						: spawn("bash", ["-lc", 'PI_DICTATE_AUDIO="$1" exec "$0" file', script, target], { env, signal });
				let out = "";
				let err = "";
				child.stdout.on("data", (d) => (out += d));
				child.stderr.on("data", (d) => (err += d));
				child.on("error", (e) => done(text(`transcription failed: ${e.message}`, true)));
				child.on("close", (code) => done(code === 0 && out.trim() ? text(out.trim()) : text(`Transcription failed: ${(err || "unknown").trim().slice(0, 500)}`, true)));
			}),
	};
}
