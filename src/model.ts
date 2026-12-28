// pi-ai Model + Models registry for the providers in models.json.

import { createModels, createProvider, type CredentialStore, type Model } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { type Catalog, HOME_PROVIDER, type ModelSpec, type ProviderSpec } from "./config.ts";

export const PROVIDER_ID = HOME_PROVIDER;

const apis = { "openai-completions": openAICompletionsApi, "anthropic-messages": anthropicMessagesApi, "google-generative-ai": googleGenerativeAIApi } as const;

export function toModel(p: ProviderSpec, spec: ModelSpec, providerId = PROVIDER_ID): Model<"openai-completions"> {
	const api = (p.api ?? "openai-completions") as keyof typeof apis;
	return {
		id: spec.id,
		name: spec.name ?? spec.id,
		api,
		provider: providerId,
		baseUrl: p.baseUrl,
		reasoning: spec.reasoning ?? true,
		input: spec.input ?? ["text"],
		cost: (spec as { cost?: unknown }).cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: spec.contextWindow ?? 131_072,
		maxTokens: spec.maxTokens ?? 16_384,
		// LiteLLM and most OpenAI-compatible routers reject `store`; models.json compat wins.
		...(api === "openai-completions" ? { compat: { supportsStore: false, ...(p.compat ?? {}), ...((spec as { compat?: object }).compat ?? {}) } } : (p.compat ? { compat: p.compat } : {})),
	} as Model<"openai-completions">;
}

/**
 * Registry with every provider of the catalog. Keys are fetched on first use
 * per provider (keyFor), so a slow or broken key command only matters when
 * that provider is picked. `extra` adds models models.json does not list
 * (router aliases) to their provider.
 */
export function buildRegistry(cat: Catalog, keyFor: (provider: string) => string | Promise<string>, extra: Array<{ provider: string; spec: ModelSpec }> = [], credentials?: CredentialStore) {
	const models = createModels(credentials ? { credentials } : undefined);
	for (const [id, p] of Object.entries(cat.providers)) {
		// pi-ai's own provider (OAuth refresh, its API): used as is; credentials come from auth.json.
		if (p.builtin) {
			models.setProvider(p.builtin as never);
			continue;
		}
		const specs = [...p.models];
		for (const e of extra) if (e.provider === id && !specs.some((s) => s.id === e.spec.id)) specs.push(e.spec);
		models.setProvider(
			createProvider({
				id,
				name: p.name ?? id,
				baseUrl: p.baseUrl,
				...(p.headers ? { headers: p.headers } : {}),
				// The key is resolved lazily and never written anywhere.
				auth: { apiKey: { name: p.name ?? id, resolve: async () => ({ auth: { apiKey: await keyFor(id) } }) } } as never,
				models: specs.map((s) => toModel(p, s, id)),
				api: apis[(p.api ?? "openai-completions") as keyof typeof apis](),
			}),
		);
	}
	return models;
}

/** Single-provider registry (tests, home provider only). */
export function buildModels(p: ProviderSpec, apiKey: string, extra: ModelSpec[] = []) {
	return buildRegistry({ providers: { [PROVIDER_ID]: p }, skipped: [] }, () => apiKey, extra.map((spec) => ({ provider: PROVIDER_ID, spec })));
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
