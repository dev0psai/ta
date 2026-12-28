// Model configuration: providers from pi's models.json. `litellm` is the home
// provider (web tools, router model list, bare model names); every other
// provider with a supported API is selectable as "<provider>/<model>".
//
// models.json shape (pi's own file, read-only here):
//   providers.litellm = { baseUrl, api: "openai-completions", apiKey, compat?, models: [{id, contextWindow, maxTokens, reasoning, input}] }
// apiKey is either a literal or "!command" (pi's convention): the command's stdout is the key.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { savedApiKey } from "./user-settings.ts";

export interface ModelSpec {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: Array<"text" | "image">;
}

export interface ProviderSpec {
	baseUrl: string;
	api?: string;
	apiKey?: string;
	name?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	models: ModelSpec[];
	/** pi-ai built-in provider (openai-codex, anthropic, ...) signed in through pi's auth.json. */
	builtin?: unknown;
}

/** APIs tim-agent can talk (pi-ai implementations it bundles). */
export const SUPPORTED_APIS = ["openai-completions", "anthropic-messages", "google-generative-ai"] as const;
export const HOME_PROVIDER = "litellm";

export interface Catalog {
	providers: Record<string, ProviderSpec>;
	/** Providers in models.json that tim-agent cannot use (unsupported api, no baseUrl). */
	skipped: Array<{ id: string; reason: string }>;
}

/** Every usable provider in models.json; litellm (home) is required. */
export function loadCatalog(path = modelsPath()): Catalog {
	const raw = JSON.parse(readFileSync(path, "utf8")) as { providers?: Record<string, ProviderSpec> };
	const providers: Record<string, ProviderSpec> = {};
	const skipped: Catalog["skipped"] = [];
	for (const [id, p] of Object.entries(raw.providers ?? {})) {
		const api = p.api ?? "openai-completions";
		if (!p.baseUrl) skipped.push({ id, reason: "no baseUrl" });
		else if (!(SUPPORTED_APIS as readonly string[]).includes(api)) skipped.push({ id, reason: `api ${api}` });
		else providers[id] = { ...p, api, models: p.models ?? [] };
	}
	if (!providers[HOME_PROVIDER]) loadProvider(path); // throws the precise reason
	return { providers, skipped };
}

/** Display/reference form: litellm models by bare name, others as provider/model. */
export function refOf(provider: string, id: string): string {
	return provider === HOME_PROVIDER ? id : `${provider}/${id}`;
}

/** "bifrost/main" -> bifrost + main; "z-ai/glm" (no such provider) -> a litellm alias. */
export function parseRef(cat: Catalog, ref: string, provider?: string): { provider: string; id: string } {
	if (provider && cat.providers[provider]) return { provider, id: ref.startsWith(`${provider}/`) ? ref.slice(provider.length + 1) : ref };
	const i = ref.indexOf("/");
	if (i > 0 && cat.providers[ref.slice(0, i)]) return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
	return { provider: HOME_PROVIDER, id: ref };
}

/** All selectable model references, litellm first. */
export function catalogRefs(cat: Catalog): string[] {
	const ids = Object.keys(cat.providers).sort((a, b) => (a === HOME_PROVIDER ? -1 : b === HOME_PROVIDER ? 1 : 0));
	return ids.flatMap((p) => cat.providers[p].models.map((m) => refOf(p, m.id)));
}

/** Key for a non-home provider: literal, "!command", or the name of an environment variable (pi). */
export function resolveProviderKey(p: ProviderSpec, env: NodeJS.ProcessEnv = process.env): string {
	const k = p.apiKey;
	if (!k) return "";
	if (k.startsWith("!")) return runKeyCommand(k.slice(1).trim());
	if (/^[A-Z][A-Z0-9_]*$/.test(k) && env[k]) return env[k]!;
	return k;
}

/** Async variant (no blocking of the UI): pi runs key commands at request time too. */
export function runKeyCommandAsync(cmd: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 15_000 }, (err, out) => {
			const key = (out ?? "").trim();
			if (err || !key) reject(new Error(`apiKey command "${cmd.split(/\s+/)[0]}" failed: ${err ? err.message.split("\n")[0] : "empty output"}`));
			else resolve(key);
		});
	});
}

/** The litellm key without running anything: env, /login, or a literal; undefined means "run the command". */
export function quickApiKey(apiKey: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.TIM_AGENT_API_KEY) return env.TIM_AGENT_API_KEY;
	const saved = savedApiKey(env);
	if (saved) return saved;
	if (!apiKey) throw new Error("no apiKey for the provider (set TIM_AGENT_API_KEY or apiKey in models.json)");
	return apiKey.startsWith("!") ? undefined : apiKey;
}

/** Async key for a provider (literal, $ENV name, or !command). */
export async function providerKeyAsync(p: ProviderSpec, env: NodeJS.ProcessEnv = process.env): Promise<string> {
	const k = p.apiKey;
	if (!k) return "";
	if (k.startsWith("!")) return runKeyCommandAsync(k.slice(1).trim());
	if (/^[A-Z][A-Z0-9_]*$/.test(k) && env[k]) return env[k]!;
	return k;
}

function runKeyCommand(cmd: string): string {
	try {
		const out = execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
		const key = out.trim();
		if (!key) throw new Error("empty output");
		return key;
	} catch (e) {
		// Name the command, never its output.
		throw new Error(`apiKey command "${cmd.split(/\s+/)[0]}" failed: ${(e as Error).message.split("\n")[0]}`);
	}
}

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.TIM_AGENT_PI_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** pi's settings.json (agent dir) merged with a trusted project's .pi/settings.json; {} when missing. */
export function piSettings(env: NodeJS.ProcessEnv = process.env): Record<string, any> {
	const read = (f: string) => {
		try {
			return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Record<string, any>) : {};
		} catch {
			return {};
		}
	};
	return read(join(agentDir(env), "settings.json"));
}

/**
 * Where sessions live (pi): --session-dir (TIM_AGENT_SESSION_DIR), PI_CODING_AGENT_SESSION_DIR,
 * the sessionDir setting, else <agent dir>/sessions. `flat` is true for a custom directory:
 * pi keeps those sessions directly in it (one folder, filtered by the header's cwd).
 */
export function sessionsLocation(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): { root: string; flat: boolean } {
	const custom = env.TIM_AGENT_SESSION_DIR || env.PI_CODING_AGENT_SESSION_DIR || (piSettings(env).sessionDir as string | undefined);
	if (custom) {
		const d = custom.replace(/^~(?=$|\/)/, homedir());
		return { root: isAbsolute(d) ? d : resolve(cwd, d), flat: true };
	}
	return { root: join(agentDir(env), "sessions"), flat: false };
}

/** The sessions root; custom (flat) roots are registered so new sessions go straight into them. */
export function sessionsRoot(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
	const l = sessionsLocation(env, cwd);
	if (l.flat) flatRoots.add(l.root);
	return l.root;
}
/** Shared with SessionStore (session.ts imports nothing from here, so the set lives in config). */
export const flatRoots = new Set<string>();

/** models.json to read: TIM_AGENT_MODELS (a tim-agent-only file, e.g. on hosts where pi has no litellm provider), else pi's. */
export function modelsPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.TIM_AGENT_MODELS || join(agentDir(env), "models.json");
}

export function loadProvider(path = modelsPath(), providerId = "litellm"): ProviderSpec {
	const raw = JSON.parse(readFileSync(path, "utf8")) as { providers?: Record<string, ProviderSpec> };
	const p = raw.providers?.[providerId];
	if (!p) throw new Error(`provider "${providerId}" not found in ${path}`);
	if (!p.baseUrl) throw new Error(`provider "${providerId}" has no baseUrl`);
	if ((p.api ?? "openai-completions") !== "openai-completions") {
		throw new Error(`provider "${providerId}" uses api ${p.api}; tim-agent supports openai-completions only`);
	}
	return { ...p, models: p.models ?? [] };
}

/** Resolve pi's apiKey convention. Never logs the key. */
export function resolveApiKey(apiKey: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (env.TIM_AGENT_API_KEY) return env.TIM_AGENT_API_KEY;
	const saved = savedApiKey(env); // /login
	if (saved) return saved;
	if (!apiKey) throw new Error("no apiKey for the provider (set TIM_AGENT_API_KEY or apiKey in models.json)");
	if (!apiKey.startsWith("!")) return apiKey;
	return runKeyCommand(apiKey.slice(1).trim());
}

/** pi's "litellm/<id>" form (pi --model, older sessions) -> the LiteLLM alias "<id>". */
export function normalizeModelId(id: string): string {
	return id.startsWith("litellm/") ? id.slice("litellm/".length) : id;
}

export function pickModel(p: ProviderSpec, id: string | undefined, fallback = "main"): ModelSpec {
	const want = normalizeModelId(id ?? fallback);
	// Aliases not listed in models.json still work: LiteLLM knows them, we just lack metadata.
	return p.models.find((m) => m.id === want) ?? { id: want };
}
