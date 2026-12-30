// llama.cpp router support: models of a `llama serve` router join /model as the
// `llama.cpp` provider, and /llama loads and unloads them. The URL comes from
// LLAMA_BASE_URL, or from auth.json (/login llama.cpp), default http://127.0.0.1:9931.

import type { ModelSpec, ProviderSpec } from "./config.ts";
import { readAuth } from "./auth.ts";

export const LLAMA_PROVIDER = "llama.cpp";
export const DEFAULT_LLAMA_URL = "http://127.0.0.1:9931";

export interface LlamaModel {
	id: string;
	status: { value: string; failed?: boolean };
}

/** Router URL and key, or undefined when llama.cpp is not configured (pi: /login llama.cpp or env). */
export function llamaConfig(env: NodeJS.ProcessEnv = process.env): { url: string; key?: string } | undefined {
	const stored = readAuth(env)[LLAMA_PROVIDER] as { key?: string; env?: Record<string, string> } | undefined;
	const url = env.LLAMA_BASE_URL || stored?.env?.LLAMA_BASE_URL;
	if (!url && !stored) return undefined;
	return { url: (url || DEFAULT_LLAMA_URL).replace(/\/+$/, "").replace(/\/v1$/, ""), key: env.LLAMA_API_KEY || stored?.key || undefined };
}

async function call(cfg: { url: string; key?: string }, path: string, init: RequestInit = {}, ms = 8000): Promise<unknown> {
	const r = await fetch(`${cfg.url}${path}`, {
		...init,
		headers: { "content-type": "application/json", ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) },
		signal: AbortSignal.timeout(ms),
	});
	const body = await r.json().catch(() => undefined);
	if (!r.ok) throw new Error((body as { error?: { message?: string } })?.error?.message ?? `llama.cpp returned HTTP ${r.status}`);
	return body;
}

export async function llamaModels(cfg: { url: string; key?: string }): Promise<LlamaModel[]> {
	const b = (await call(cfg, "/models")) as { data?: Array<Partial<LlamaModel> & { id?: unknown }> };
	// A router (`llama serve`) reports each model's status; a single `llama-server` serves one model
	// and has no status field: it is loaded by definition.
	return (b.data ?? [])
		.filter((m): m is Partial<LlamaModel> & { id: string } => typeof m.id === "string")
		.map((m) => ({ id: m.id, status: m.status && typeof m.status.value === "string" ? m.status : { value: "loaded" } }));
}

export const llamaLoad = (cfg: { url: string; key?: string }, model: string) => call(cfg, "/models/load", { method: "POST", body: JSON.stringify({ model }) }, 600_000);
export const llamaUnload = (cfg: { url: string; key?: string }, model: string) => call(cfg, "/models/unload", { method: "POST", body: JSON.stringify({ model }) }, 60_000);

/** The provider for the catalog: the router's models (loaded/sleeping, or all when it autoloads). */
export async function llamaProvider(env: NodeJS.ProcessEnv = process.env): Promise<ProviderSpec | undefined> {
	const cfg = llamaConfig(env);
	if (!cfg) return undefined;
	let models: LlamaModel[];
	try {
		models = await llamaModels(cfg);
	} catch {
		return undefined;
	}
	const specs: ModelSpec[] = models.map((m) => ({ id: m.id, name: `${m.id}${m.status.value === "loaded" ? "" : ` (${m.status.value})`}`, reasoning: true }));
	return { baseUrl: `${cfg.url}/v1`, api: "openai-completions", name: "llama.cpp", ...(cfg.key ? { apiKey: cfg.key } : { apiKey: "none" }), models: specs };
}
