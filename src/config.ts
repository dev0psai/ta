// Model configuration: providers from models.json in the data folder. `litellm` is the home
// provider (web tools, router model list, bare model names); every other
// provider with a supported API is selectable as "<provider>/<model>".
//
// models.json shape (read-only here):
//   providers.litellm = { baseUrl, api: "openai-completions", apiKey, compat?, models: [{id, contextWindow, maxTokens, reasoning, input}] }
// apiKey is either a literal or "!command": the command's stdout is the key.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { savedApiKey } from "./user-settings.ts";
import { dataDir } from "./naming.ts";
import { DEFAULT_HOME_PROVIDER, homeProvider, setHomeProvider } from "./home.ts";
import { loadUserSettings } from "./user-settings.ts";
import { parseJson } from "./jsonfile.ts";

export interface ModelSpec {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: Array<"text" | "image">;
	/** pi's per-level map: null removes a level from /thinking; a string is the value sent. */
	thinkingLevelMap?: Partial<Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>>;
}

export interface ProviderSpec {
	baseUrl: string;
	api?: string;
	apiKey?: string;
	name?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	models: ModelSpec[];
	/** pi-ai built-in provider (openai-codex, anthropic, ...) signed in through auth.json. */
	builtin?: unknown;
	/**
	 * A provider an extension registered with its own transport (pi.registerProvider with
	 * streamSimple and/or oauth: kiro, gemini-app; or a ready pi-ai Provider object: cursor).
	 * Built into the registry by model.ts pluginProvider(); credentials come from auth.json.
	 */
	plugin?: Record<string, unknown>;
}

/** APIs ta can talk (pi-ai implementations it bundles). */
export const SUPPORTED_APIS = ["openai-completions", "anthropic-messages", "google-generative-ai"] as const;
export { DEFAULT_HOME_PROVIDER, homeProvider, setHomeProvider } from "./home.ts";

export interface Catalog {
	providers: Record<string, ProviderSpec>;
	/** Providers in models.json that ta cannot use (unsupported api, no baseUrl). */
	skipped: Array<{ id: string; reason: string }>;
	/** models.json entries with no models of their own that adjust a signed-in (pi-ai) provider. */
	overrides?: Record<string, ProviderSpec>;
}

/** Every usable provider in models.json. The home provider is litellm when present, else the first provider. */
export function loadCatalog(path = modelsPath(), env: NodeJS.ProcessEnv = process.env): Catalog {
	let raw: { providers?: Record<string, ProviderSpec> };
	try {
		raw = parseJson<{ providers?: Record<string, ProviderSpec> }>(readFileSync(path, "utf8"));
	} catch (e) {
		// A broken file is the user's config, not a ta bug: name the file and the parse error.
		throw new Error(`${path}: invalid JSON: ${(e as Error).message}`);
	}
	const providers: Record<string, ProviderSpec> = {};
	const overrides: Record<string, ProviderSpec> = {};
	const skipped: Catalog["skipped"] = [];
	for (const [id, p0] of Object.entries(raw.providers ?? {})) {
		// modelOverrides (pi): change metadata of models the provider already lists; unknown ids
		// are ignored. Entries for a built-in provider are applied when it is signed in (run.ts).
		const p = applyModelOverrides(p0);
		const api = p.api ?? "openai-completions";
		// No baseUrl/models: an override of a built-in provider (pi: route anthropic through a proxy,
		// modelOverrides, compat, headers). Kept for when that provider is signed in.
		if (!p.models?.length && isBuiltinId(id) && isBuiltinOverride(p)) overrides[id] = p;
		else if (!p.baseUrl) skipped.push({ id, reason: "no baseUrl" });
		else if (!(SUPPORTED_APIS as readonly string[]).includes(api)) skipped.push({ id, reason: `api ${api}` });
		else providers[id] = { ...p, api, models: p.models ?? [] };
	}
	// Home provider: TA_HOME_PROVIDER, else settings "homeProvider", else litellm; a file without
	// litellm (a first run with only anthropic, bifrost, a local server) uses its first provider as
	// home instead of refusing to start.
	let want = "";
	try {
		want = (env.TA_HOME_PROVIDER || loadUserSettings(env).homeProvider || "").trim();
	} catch {}
	const ids = Object.keys(providers).sort();
	const home = want && providers[want] ? want : providers[DEFAULT_HOME_PROVIDER] ? DEFAULT_HOME_PROVIDER : ids[0];
	if (!home) {
		// Nothing usable in the file (or no file): say what to do, not "provider litellm not found".
		// Only adjustments of signed-in providers (a proxy baseUrl for anthropic, ...): no home provider.
		if (!ids.length && Object.keys(overrides).length) return { providers, skipped, overrides };
		if (!ids.length && skipped.length) throw new Error(`${path}: no usable provider (${skipped.map((s) => `${s.id}: ${s.reason}`).join(", ")}); fix the entry, add a provider (README, First run), or sign in with \`ta auth login <provider>\``);
		if (!ids.length) throw new Error(`${path}: no providers defined; add one (README, First run) or sign in with \`ta auth login <provider>\``);
		loadProvider(path, DEFAULT_HOME_PROVIDER); // missing file: throws the precise reason
	}
	setHomeProvider(home);
	return { providers, skipped, ...(Object.keys(overrides).length ? { overrides } : {}) };
}

/** pi's modelOverrides: merged into the provider's listed models with the same id. */
export function applyModelOverrides(p: ProviderSpec): ProviderSpec {
	const o = (p as { modelOverrides?: Record<string, Partial<ModelSpec>> }).modelOverrides;
	if (!o || !p.models?.length) return p;
	return { ...p, models: p.models.map((m) => (o[m.id] ? { ...m, ...o[m.id], id: m.id } : m)) };
}

/** pi-ai ships a provider with this id (anthropic, openrouter, google, ...). */
export function isBuiltinId(id: string): boolean {
	return BUILTIN_IDS.has(id);
}
/** pi-ai's provider ids (dist/providers/*.js), for telling an override from a new provider. */
const BUILTIN_IDS = new Set(
	"amazon-bedrock ant-ling anthropic azure baseten cerebras cloudflare-ai-gateway cloudflare-workers-ai deepseek fireworks github-copilot google google-ai-ultra google-vertex groq huggingface kimi-coding meta minimax minimax-cn mistral moonshotai moonshotai-cn nvidia openai openai-codex opencode opencode-go openrouter qwen-token-plan qwen-token-plan-cn qwen-token-plan-individual qwen-token-plan-individual-cn radius together typesafe vercel-ai-gateway xai xiaomi xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp zai zai-coding-cn".split(" "),
);

/** A models.json entry that only adjusts a provider (no models of its own). */
function isBuiltinOverride(p: ProviderSpec): boolean {
	const x = p as unknown as Record<string, unknown>;
	return !!(x.modelOverrides || x.compat || x.headers || x.apiKey || x.authHeader !== undefined || x.baseUrl);
}

/** Display/reference form: litellm models by bare name, others as provider/model. */
export function refOf(provider: string, id: string): string {
	return provider === homeProvider() ? id : `${provider}/${id}`;
}

/** "bifrost/main" -> bifrost + main; "z-ai/glm" (no such provider) -> a litellm alias. */
export function parseRef(cat: Catalog, ref: string, provider?: string): { provider: string; id: string } {
	if (provider && cat.providers[provider]) return { provider, id: ref.startsWith(`${provider}/`) ? ref.slice(provider.length + 1) : ref };
	const i = ref.indexOf("/");
	if (i > 0 && cat.providers[ref.slice(0, i)]) return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
	return { provider: homeProvider(), id: ref };
}

/** All selectable model references, litellm first. */
export function catalogRefs(cat: Catalog): string[] {
	const home = homeProvider();
	const ids = Object.keys(cat.providers).sort((a, b) => (a === home ? -1 : b === home ? 1 : 0));
	return ids.flatMap((p) => cat.providers[p].models.map((m) => refOf(p, m.id)));
}

/**
 * pi's models.json value syntax for keys and headers: `$NAME` / `${NAME}` take an environment
 * variable (anywhere in the string), `$$` and `$!` are a literal `$` and `!`, anything else is
 * literal. A bare all-caps `NAME` that is set in the environment is also taken (older ta files).
 * An unset variable is an error that names it, instead of a 401 from the provider later.
 */
export function expandConfigValue(k: string, env: NodeJS.ProcessEnv = process.env, what = "apiKey"): string {
	if (/^[A-Z][A-Z0-9_]*$/.test(k) && env[k]) return env[k]!;
	const missing: string[] = [];
	const out = k.replace(/\$(\$|!|\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_m, all: string, braced?: string, bare?: string) => {
		if (all === "$" || all === "!") return all;
		const name = (braced ?? bare)!;
		const v = env[name] || process.env[name];
		if (!v) missing.push(name);
		return v ?? "";
	});
	if (missing.length) throw new Error(`${what} uses ${missing.map((n) => `$${n}`).join(", ")}, which ${missing.length > 1 ? "are" : "is"} not set in the environment`);
	return out;
}

/** Key for a non-home provider: literal, "!command", `$NAME`/`${NAME}` (pi), or a bare env name. */
export function resolveProviderKey(p: ProviderSpec, env: NodeJS.ProcessEnv = process.env): string {
	const k = p.apiKey;
	if (!k) return "";
	if (k.startsWith("!")) return runKeyCommand(k.slice(1).trim());
	return expandConfigValue(k, env, `apiKey of ${p.name ?? "provider"}`);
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
	if (env.TA_API_KEY) return env.TA_API_KEY;
	const saved = savedApiKey(env);
	if (saved) return saved;
	if (!apiKey) throw new Error("no apiKey for the provider: add apiKey to its models.json entry, sign in with `ta auth login <provider>`, or set TA_API_KEY");
	return apiKey.startsWith("!") ? undefined : expandConfigValue(apiKey, env);
}

/** Async key for a provider (literal, $ENV name, or !command). */
export async function providerKeyAsync(p: ProviderSpec, env: NodeJS.ProcessEnv = process.env): Promise<string> {
	const k = p.apiKey;
	if (!k) return "";
	if (k.startsWith("!")) return runKeyCommandAsync(k.slice(1).trim());
	return expandConfigValue(k, env, `apiKey of ${p.name ?? "provider"}`);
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

/** ta's data folder; see dataDir in naming.ts. */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return dataDir(env);
}

/** settings.json from the data folder; {} when missing. */
export function piSettings(env: NodeJS.ProcessEnv = process.env): Record<string, any> {
	const read = (f: string) => {
		try {
			return existsSync(f) ? (parseJson(readFileSync(f, "utf8")) as Record<string, any>) : {};
		} catch {
			return {};
		}
	};
	return read(join(agentDir(env), "settings.json"));
}

/**
 * Where sessions live (pi): --session-dir (TA_SESSION_DIR), PI_CODING_AGENT_SESSION_DIR,
 * the sessionDir setting, else <agent dir>/sessions. `flat` is true for a custom directory:
 * pi keeps those sessions directly in it (one folder, filtered by the header's cwd).
 */
export function sessionsLocation(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): { root: string; flat: boolean } {
	const custom = env.TA_SESSION_DIR || env.PI_CODING_AGENT_SESSION_DIR || (piSettings(env).sessionDir as string | undefined);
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

/** models.json to read: TA_MODELS (a separate file for ta), else the data folder's. */
export function modelsPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.TA_MODELS || join(agentDir(env), "models.json");
}

export function loadProvider(path = modelsPath(), providerId = homeProvider()): ProviderSpec {
	const raw = parseJson(readFileSync(path, "utf8")) as { providers?: Record<string, ProviderSpec> };
	const p = raw.providers?.[providerId];
	if (!p) throw new Error(`provider "${providerId}" not found in ${path}`);
	if (!p.baseUrl) throw new Error(`provider "${providerId}" has no baseUrl`);
	if ((p.api ?? "openai-completions") !== "openai-completions") {
		throw new Error(`provider "${providerId}" uses api ${p.api}; ta supports openai-completions only`);
	}
	return { ...p, models: p.models ?? [] };
}

/** Resolve an apiKey (literal, env var name or !command). Never logs the key. */
export function resolveApiKey(apiKey: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (env.TA_API_KEY) return env.TA_API_KEY;
	const saved = savedApiKey(env); // /login
	if (saved) return saved;
	if (!apiKey) throw new Error("no apiKey for the provider: add apiKey to its models.json entry, sign in with `ta auth login <provider>`, or set TA_API_KEY");
	if (!apiKey.startsWith("!")) return expandConfigValue(apiKey, env);
	return runKeyCommand(apiKey.slice(1).trim());
}

/** The "litellm/<id>" form (--model, older sessions) -> the LiteLLM alias "<id>". */
export function normalizeModelId(id: string): string {
	return id.startsWith("litellm/") ? id.slice("litellm/".length) : id;
}

export function pickModel(p: ProviderSpec, id: string | undefined, fallback = "main"): ModelSpec {
	const want = normalizeModelId(id ?? fallback);
	// Aliases not listed in models.json still work: LiteLLM knows them, we just lack metadata.
	return p.models.find((m) => m.id === want) ?? { id: want };
}
