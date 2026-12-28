// Hindsight memory: recall before each turn, retain after each run.
// Same API, config file and bank as pi-hindsight, so all harnesses share memory.
//
// Config: ~/.hindsight/config (TOML-ish key = "value" lines):
//   api_url, api_key, global_bank / project_bank_id, recall_budget,
//   recall_max_tokens, recall_timeout, recall_enabled, retain_enabled.
// Key fallback: HINDSIGHT_API_KEY, then the OS keychain (service "hindsight").

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export interface HindsightConfig {
	apiUrl: string;
	apiKey?: string;
	bank: string;
	budget: string;
	maxTokens?: number;
	timeoutMs: number;
	recall: boolean;
	retain: boolean;
}

export function parseConfigText(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of text.split("\n")) {
		const line = raw.replace(/\s+#.*$/, "").trim();
		if (!line || line.startsWith("#") || line.startsWith("[")) continue;
		const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
		if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
	}
	return out;
}

function keychainKey(): string | undefined {
	try {
		if (process.platform === "darwin") {
			return execFileSync("security", ["find-generic-password", "-s", "hindsight", "-a", userInfo().username, "-w"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 5000,
			}).trim() || undefined;
		}
		if (process.platform === "linux") {
			return execFileSync("secret-tool", ["lookup", "service", "hindsight"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || undefined;
		}
	} catch {
		/* no keychain entry */
	}
	return undefined;
}

export function loadHindsight(env: NodeJS.ProcessEnv = process.env): HindsightConfig | undefined {
	if (env.TIM_AGENT_HINDSIGHT === "0") return undefined;
	const path = env.HINDSIGHT_CONFIG || join(homedir(), ".hindsight", "config");
	if (!existsSync(path)) return undefined;
	const c = parseConfigText(readFileSync(path, "utf8"));
	const bank = env.HINDSIGHT_BANK_ID || c.project_bank_id || c.global_bank;
	if (!c.api_url || !bank) return undefined;
	return {
		apiUrl: c.api_url.replace(/\/$/, ""),
		apiKey: c.api_key || env.HINDSIGHT_API_KEY || keychainKey(),
		bank,
		budget: c.recall_budget || "low",
		maxTokens: c.recall_max_tokens ? Number(c.recall_max_tokens) : undefined,
		timeoutMs: c.recall_timeout ? Number(c.recall_timeout) : 30_000,
		recall: c.recall_enabled !== "false",
		retain: c.retain_enabled !== "false",
	};
}

export class Hindsight {
	private cfg: HindsightConfig;
	private log: (m: string) => void;

	constructor(cfg: HindsightConfig, log: (m: string) => void = () => {}) {
		this.cfg = cfg;
		this.log = log;
	}

	private headers() {
		return { "Content-Type": "application/json", Authorization: `Bearer ${this.cfg.apiKey ?? ""}` };
	}

	private url(path: string) {
		return `${this.cfg.apiUrl}/v1/default/banks/${encodeURIComponent(this.cfg.bank)}${path}`;
	}

	/** Memories relevant to `query`, as one block for the model; "" when none or on error. */
	async recall(query: string): Promise<string> {
		if (!this.cfg.recall || !query.trim()) return "";
		const body: Record<string, unknown> = { query: query.slice(0, 4000), budget: this.cfg.budget, query_timestamp: new Date().toISOString() };
		if (this.cfg.maxTokens) body.max_tokens = this.cfg.maxTokens;
		try {
			const res = await fetch(this.url("/memories/recall"), {
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.cfg.timeoutMs),
			});
			if (!res.ok) {
				this.log(`hindsight recall HTTP ${res.status}`);
				return "";
			}
			const data = (await res.json()) as { results?: Array<{ text?: string }> };
			const items = (data.results ?? []).map((r) => r.text).filter((t): t is string => !!t);
			if (!items.length) return "";
			return `<hindsight_memories>\nRelevant memories from past sessions (may be outdated; verify before relying on them):\n${items.map((t) => `- ${t}`).join("\n")}\n</hindsight_memories>`;
		} catch (e) {
			this.log(`hindsight recall failed: ${(e as Error).name}`);
			return "";
		}
	}

	/** Fire-and-forget append of the run transcript to the session's document. */
	retain(sessionId: string, prompt: string, transcript: string): void {
		if (!this.cfg.retain || !transcript.trim()) return;
		const body = {
			items: [
				{
					content: transcript.length > 50_000 ? `${transcript.slice(0, 50_000)}\n...[TRUNCATED]` : transcript,
					document_id: `session-${sessionId}`,
					update_mode: "append",
					context: `tim-agent coding session: ${prompt.slice(0, 100)}`,
					timestamp: new Date().toISOString(),
				},
			],
			async: true,
		};
		fetch(this.url("/memories"), { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
			.then((r) => this.log(`hindsight retain HTTP ${r.status}`))
			.catch((e) => this.log(`hindsight retain failed: ${(e as Error).name}`));
	}
}
