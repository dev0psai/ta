// pi-ai Model + Models registry for the providers in models.json.

import { createModels, createProvider, type Api, type Credential, type CredentialStore, type Model, type Provider, type ProviderAuth, type ProviderAuthInteraction, type ProviderStreams } from "@earendil-works/pi-ai";
// The API modules are imported eagerly, not through pi-ai's *.lazy wrappers: a lazy import() goes
// to disk at the first request, and a Homebrew upgrade with cleanup deletes the keg a running tab
// started from. The next model call then failed with "Cannot find module …/openai-completions.js"
// (redcore, 2026-12-31: 32 tabs at once). Loaded at start, they stay in memory.
// So ta loads them itself, keeps the module objects, and starts loading them in the background as
// soon as a runtime exists (preloadApiModules); a request before that waits for the same promise.
type ApiModule = { stream: unknown; streamSimple: unknown };
const loaders: Record<string, () => Promise<ApiModule>> = {
	"openai-completions": () => import("@earendil-works/pi-ai/api/openai-completions") as Promise<ApiModule>,
	"anthropic-messages": () => import("@earendil-works/pi-ai/api/anthropic-messages") as Promise<ApiModule>,
	"google-generative-ai": () => import("@earendil-works/pi-ai/api/google-generative-ai") as Promise<ApiModule>,
};
const loaded = new Map<string, Promise<ApiModule>>();
const loadApi = (name: string) => {
	let p = loaded.get(name);
	if (!p) {
		p = loaders[name]!();
		p.catch(() => loaded.delete(name));
		loaded.set(name, p);
	}
	return p;
};
/**
 * Load provider API modules in the background, while the install is surely on disk: the one the
 * current model uses right after start (~40 ms, idle time), the others a little later. Each SDK is
 * 5-10 MB and ~40 ms of import, so loading all three inside Runtime.create cost every tab ~90 ms of
 * start and ~14 MB (0.9.33-0.9.36).
 */
export function preloadApiModules(first?: string): void {
	const later = () => {
		for (const name of Object.keys(loaders)) if (name !== first) void loadApi(name).catch(() => {});
	};
	setTimeout(() => {
		if (first && loaders[first]) void loadApi(first).catch(() => {});
		setTimeout(later, 30_000).unref?.();
	}, 200).unref?.();
}
import { lazyApi } from "@earendil-works/pi-ai/api/lazy";
import { type Catalog, expandConfigValue, homeProvider, type ModelSpec, type ProviderSpec, SUPPORTED_APIS } from "./config.ts";

const viaLoaded = (name: string) => () => lazyApi(() => loadApi(name) as never) as never;
const apis = { "openai-completions": viaLoaded("openai-completions"), "anthropic-messages": viaLoaded("anthropic-messages"), "google-generative-ai": viaLoaded("google-generative-ai") } as const;

/** Model fields pi's models.json passes through to pi-ai as they are (models-configuration.md). */
const PASS_THROUGH = ["thinkingLevelMap", "inputLimits", "promptCache", "samplingParams", "samplingParamsByThinkingLevel"] as const;

/** Header values resolve like apiKey (pi): `$NAME`, `${NAME}`, literal. `!command` is not run here. */
export function resolveHeaders(h: Record<string, string> | undefined, env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
	if (!h) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(h)) out[k] = typeof v === "string" && !v.startsWith("!") ? expandConfigValue(v, env, `header ${k}`) : v;
	return out;
}

export function toModel(p: ProviderSpec, spec: ModelSpec, providerId = homeProvider()): Model<"openai-completions"> {
	const s = spec as ModelSpec & Record<string, unknown>;
	// A model may name its own api / baseUrl (pi: "Overrides the provider api/baseUrl").
	const api = ((s.api as string | undefined) ?? p.api ?? "openai-completions") as keyof typeof apis;
	// Provider headers then the model's own (pi-ai sends model.headers; provider.headers is unused).
	const headers = p.headers || s.headers ? { ...resolveHeaders(p.headers), ...resolveHeaders(s.headers as Record<string, string> | undefined) } : undefined;
	const extra: Record<string, unknown> = {};
	for (const k of PASS_THROUGH) if (s[k] !== undefined) extra[k] = s[k];
	return {
		id: spec.id,
		name: spec.name ?? spec.id,
		api,
		provider: providerId,
		baseUrl: (s.baseUrl as string | undefined) ?? p.baseUrl,
		reasoning: spec.reasoning ?? true,
		input: spec.input ?? ["text"],
		cost: (s.cost as unknown) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: spec.contextWindow ?? 131_072,
		maxTokens: spec.maxTokens ?? 16_384,
		// thinkingLevelMap: which /thinking levels exist (null = not offered, e.g. "off": null for a
		// model that must think) and the value sent; plus input limits, prompt cache and sampling.
		...extra,
		...(headers ? { headers } : {}),
		// LiteLLM and most OpenAI-compatible routers reject `store`; models.json compat wins.
		...(api === "openai-completions" ? { compat: { supportsStore: false, ...(p.compat ?? {}), ...((s.compat as object | undefined) ?? {}) } } : p.compat || s.compat ? { compat: { ...(p.compat ?? {}), ...((s.compat as object | undefined) ?? {}) } } : {}),
	} as Model<"openai-completions">;
}

/**
 * An extension provider (pi.registerProvider) in pi's own terms: its transport for an api only
 * it knows, its sign-in flow, and a ready pi-ai Provider object for the plugins that build one
 * with createProvider (cursor, gemini-app). kiro registers config-style with streamSimple.
 */
export interface PluginProvider {
	provider?: Provider;
	api?: string;
	stream?: ProviderStreams["stream"];
	streamSimple?: ProviderStreams["streamSimple"];
	auth?: ProviderAuth;
	filterModels?: (models: readonly Model<Api>[], credential: Credential | undefined) => readonly Model<Api>[];
}

/**
 * pi.registerProvider argument with a transport or a sign-in of its own -> a catalog provider.
 * undefined when the registration is plain models.json style (api ta bundles, key in apiKey).
 * The pieces are rebuilt on every registry (buildRegistry below), so a re-registration after
 * /reload picks up the newest plugin.
 * Native pi-ai Provider objects (getModels + auth + streamSimple) are used as they are: cursor
 * keeps per-session state on its own stream function.
 */
export function pluginSpec(id: string, p: Record<string, unknown>): ProviderSpec | undefined {
	const given = (Array.isArray(p.models) ? p.models : []) as Array<Record<string, unknown>>;
	const models = given.map((m) => ({ ...m, id: String(m.id) })) as ProviderSpec["models"];
	const native = typeof p.getModels === "function" && typeof p.streamSimple === "function" && p.auth && typeof p.auth === "object";
	const own = native || typeof p.streamSimple === "function" || (p.oauth && typeof p.oauth === "object");
	if (!own) return undefined;
	const api = String(p.api ?? ((native ? (p.getModels as () => Array<{ api?: string }>)()[0]?.api : undefined) ?? "openai-completions"));
	if (native) {
		const provider = p as unknown as Provider;
		const fromProvider = (provider.getModels?.() ?? []) as unknown as ProviderSpec["models"];
		return { baseUrl: String(p.baseUrl ?? ""), api, name: p.name as string | undefined, models: models.length ? models : fromProvider, plugin: { provider } };
	}
	// As pi 1.12 requires: an own transport needs its own api name.
	if (typeof p.streamSimple === "function" && !p.api) throw new Error(`pi.registerProvider: provider ${id}: "api" is required when registering streamSimple`);
	if (typeof p.streamSimple !== "function" && !(SUPPORTED_APIS as readonly string[]).includes(api)) throw new Error(`pi.registerProvider: api ${api} needs the extension's streamSimple`);
	const plugin: PluginProvider = { api, auth: pluginAuth(id, p) };
	if (typeof p.streamSimple === "function") {
		// A credential-specific model (kiro's region and profile ARN) is applied per request,
		// which is what pi's oauth.modifyModels does for the whole list.
		const simple = p.streamSimple as PluginProvider["streamSimple"];
		const full = (p.stream as PluginProvider["stream"]) ?? (simple as unknown as PluginProvider["stream"]);
		plugin.streamSimple = withCredentialModels(p, simple)!;
		plugin.stream = withCredentialModels(p, full as unknown as PluginProvider["streamSimple"])! as unknown as PluginProvider["stream"];
	}
	return { baseUrl: String(p.baseUrl ?? ""), api, apiKey: p.apiKey as string | undefined, name: p.name as string | undefined, headers: p.headers as Record<string, string> | undefined, compat: p.compat as Record<string, unknown> | undefined, models, plugin: plugin as unknown as Record<string, unknown> };
}

/** pi's provider config oauth -> pi-ai's OAuthAuth (login, token refresh, request auth). */
function pluginAuth(id: string, p: Record<string, unknown>): ProviderAuth {
	const oauth = p.oauth as
		| {
				name?: string;
				isSubscription?: boolean;
				login?: (callbacks: Record<string, unknown>) => Promise<Record<string, unknown>>;
				refreshToken?: (credential: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
				getApiKey?: (credential: Record<string, unknown>) => string;
		  }
		| undefined;
	const apiKey = p.apiKey as string | undefined;
	const apiKeyAuth = {
		name: p.name ? String(p.name) : id,
		login: async (interaction: ProviderAuthInteraction) => ({ type: "api_key" as const, key: await interaction.prompt({ type: "secret", message: "Enter API key" }) }),
		resolve: async () =>
			apiKey && !apiKey.startsWith("$")
				? { auth: { apiKey }, source: "configured API key" }
				: apiKey
					? { auth: { apiKey: (process.env[apiKey.slice(1)] ?? "") as string }, source: apiKey }
					: undefined,
	};
	if (!oauth || typeof oauth.login !== "function") return { apiKey: apiKeyAuth };
	return {
		apiKey: apiKeyAuth,
		oauth: {
			name: oauth.name ?? id,
			...(oauth.isSubscription !== undefined ? { isSubscription: oauth.isSubscription } : {}),
			login: async (interaction: Record<string, unknown>) => ({ ...(await oauth.login!(interaction)), type: "oauth" }),
			refresh: async (credential: Record<string, unknown>, signal: AbortSignal) => ({
				...(!oauth.refreshToken ? credential : await oauth.refreshToken(credential, signal)),
				type: "oauth",
			}),
			toAuth: async (credential: Record<string, unknown>) => ({ apiKey: oauth.getApiKey ? oauth.getApiKey(credential) : String(credential.access ?? "") }),
		} as never,
	};
}

/** oauth.modifyModels for the model this request picked (kiro: baseUrl/region/profile per credential). */
function withCredentialModels(p: Record<string, unknown>, fn: PluginProvider["streamSimple"]) {
	if (!fn) return fn;
	const modify = (p.oauth as { modifyModels?: (models: unknown[], credential: unknown) => unknown[] } | undefined)?.modifyModels;
	if (typeof modify !== "function") return fn;
	return ((model: never, context: never, options?: { apiKey?: string }) => {
		let picked: unknown = model;
		try {
			const list = modify([model], { type: "oauth", access: options?.apiKey }) as Array<{ id?: string }>;
			picked = list.find((m) => m.id === (model as unknown as { id?: string }).id) ?? model;
		} catch {
			picked = model;
		}
		return fn(picked as never, context, options);
	}) as PluginProvider["streamSimple"];
}

/**
 * One extension provider as a pi-ai provider. The api says nothing to pi-ai, so the plugin's own
 * streamSimple is the only way to reach it (as pi's provider-composer does). Models keep the
 * fields the plugin put on them (kiroRegion, kiroProfileArn): its transport reads them.
 */
export function pluginProvider(id: string, p: ProviderSpec) {
	const plugin = p.plugin as PluginProvider;
	if (plugin.provider) return plugin.provider;
	const api = plugin.api ?? p.api ?? "openai-completions";
	// Sign-in only (kimi-coder: oauth + openai-completions): ta's bundled transport for that api.
	const streams = plugin.streamSimple ? { stream: (plugin.stream ?? plugin.streamSimple)!, streamSimple: plugin.streamSimple } : apis[api as keyof typeof apis]();
	return createProvider({
		id,
		name: p.name ?? id,
		baseUrl: p.baseUrl,
		...(p.headers ? { headers: p.headers } : {}),
		// Sign-in and token refresh belong to the plugin; auth.json is the store.
		auth: plugin.auth ?? ({ apiKey: { name: p.name ?? id, resolve: async () => undefined } } as never),
		models: p.models.map((s) => ({ ...(s as object), ...toModel(p, s, id), api })) as never,
		api: streams as never,
		...(plugin.filterModels ? { filterModels: plugin.filterModels as never } : {}),
	});
}

/**
 * Registry with every provider of the catalog. Keys are fetched on first use
 * per provider (keyFor), so a slow or broken key command only matters when
 * that provider is picked. `extra` adds models models.json does not list
 * (router aliases) to their provider.
 */
export function buildRegistry(cat: Catalog, keyFor: (provider: string) => string | Promise<string>, extra: Array<{ provider: string; spec: ModelSpec }> = [], credentials?: CredentialStore, env?: NodeJS.ProcessEnv) {
	// Built-in providers read their key variable (OPENROUTER_API_KEY, ...) through the auth
	// context: ta's env (tests, rpc hosts), falling back to the process environment.
	const authContext = env
		? {
				env: async (name: string) => {
					const v = env[name] ?? process.env[name];
					return typeof v === "string" && v.trim() ? v : undefined;
				},
				fileExists: async (path: string) => {
					const { access } = await import("node:fs/promises");
					const { homedir } = await import("node:os");
					try {
						await access(path.startsWith("~") ? homedir() + path.slice(1) : path);
						return true;
					} catch {
						return false;
					}
				},
			}
		: undefined;
	const models = createModels({ ...(credentials ? { credentials } : {}), ...(authContext ? { authContext } : {}) });
	for (const [id, p] of Object.entries(cat.providers)) {
		// pi-ai's own provider (OAuth refresh, its API): used as is; credentials come from auth.json.
		if (p.builtin) {
			models.setProvider(p.builtin as never);
			continue;
		}
		// An extension's provider brings its own api and sign-in.
		if (p.plugin) {
			models.setProvider(pluginProvider(id, p) as never);
			continue;
		}
		const specs = [...p.models];
		for (const e of extra) if (e.provider === id && !specs.some((s) => s.id === e.spec.id)) specs.push(e.spec);
		models.setProvider(
			createProvider({
				id,
				name: p.name ?? id,
				baseUrl: p.baseUrl,
				...(p.headers ? { headers: resolveHeaders(p.headers) } : {}),
				// The key is resolved lazily and never written anywhere. authHeader (pi): also send
				// it as "Authorization: Bearer" (for APIs that put the key elsewhere by default).
				auth: {
					apiKey: {
						name: p.name ?? id,
						resolve: async () => {
							const apiKey = await keyFor(id);
							return { auth: { apiKey, ...((p as { authHeader?: boolean }).authHeader && apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}) } };
						},
					},
				} as never,
				models: specs.map((s) => toModel(p, s, id)),
				// Every api the models use (a model may override the provider's).
				api: Object.fromEntries([...new Set([p.api ?? "openai-completions", ...specs.map((s) => (s as { api?: string }).api).filter(Boolean)])].filter((a) => a! in apis).map((a) => [a, apis[a as keyof typeof apis]()])) as never,
			}),
		);
	}
	return models;
}

/** Single-provider registry (tests, home provider only). */
export function buildModels(p: ProviderSpec, apiKey: string, extra: ModelSpec[] = []) {
	const home = homeProvider();
	return buildRegistry({ providers: { [home]: p }, skipped: [] }, () => apiKey, extra.map((spec) => ({ provider: home, spec })));
}

/**
 * pi-ai picks how to send the thinking level from the provider's host (deepseek.com, z.ai, …);
 * any other OpenAI-compatible server gets the "openai" format, which sends only reasoning_effort,
 * and only when supportsReasoningEffort is true. With supportsReasoningEffort: false and no
 * thinkingFormat, nothing at all is sent for any level, "off" included: the server's default
 * decides (often thinking on), and --thinking / /thinking silently do nothing.
 * Returns why the level cannot be expressed, or undefined when it can.
 */
export function thinkingUnexpressed(model: { api?: string; reasoning?: boolean; compat?: Record<string, unknown> }): string | undefined {
	if (model.api !== "openai-completions" || !model.reasoning) return undefined;
	const c = model.compat ?? {};
	if (c.thinkingFormat !== undefined && c.thinkingFormat !== "openai") return undefined;
	if (c.supportsReasoningEffort !== false) return undefined;
	return 'supportsReasoningEffort is false and there is no thinkingFormat, so no thinking level is sent (the server decides). Set compat.thinkingFormat in models.json: "qwen" (enable_thinking), "qwen-chat-template" (chat_template_kwargs), or allow reasoning_effort';
}
