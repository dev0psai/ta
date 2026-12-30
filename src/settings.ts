// Compaction settings from the data folder's settings.json, so every tool sharing it compacts at
// the same points: `compaction.{enabled,reserveTokens,keepRecentTokens}` and
// per-model `compaction.modelOverrides["litellm/<id>"]` (also matched by bare id,
// as some overrides are written that way). TA_* (TA_*) env wins.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type CompactionSettings, DEFAULTS } from "./compaction.ts";
import { agentDir, homeProvider } from "./config.ts";
import { parseJson } from "./jsonfile.ts";

type Raw = { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; modelOverrides?: Record<string, Raw> };

export function compactionSettings(provider: string, modelId: string, env: NodeJS.ProcessEnv = process.env): CompactionSettings {
	let raw: Raw = {};
	const path = join(agentDir(env), "settings.json");
	if (existsSync(path)) {
		try {
			raw = (parseJson(readFileSync(path, "utf8")) as { compaction?: Raw }).compaction ?? {};
		} catch {
			/* unreadable settings: defaults */
		}
	}
	const o = raw.modelOverrides?.[`${provider}/${modelId}`] ?? raw.modelOverrides?.[modelId] ?? {};
	const num = (v: unknown, d: number) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : d);
	const s: CompactionSettings = {
		enabled: o.enabled ?? raw.enabled ?? DEFAULTS.enabled,
		reserveTokens: num(o.reserveTokens, num(raw.reserveTokens, DEFAULTS.reserveTokens)),
		keepRecentTokens: num(o.keepRecentTokens, num(raw.keepRecentTokens, DEFAULTS.keepRecentTokens)),
	};
	if (env.TA_COMPACTION === "0") s.enabled = false;
	if (env.TA_RESERVE_TOKENS) s.reserveTokens = Number(env.TA_RESERVE_TOKENS);
	if (env.TA_KEEP_RECENT_TOKENS) s.keepRecentTokens = Number(env.TA_KEEP_RECENT_TOKENS);
	return s;
}

/** defaultModel ("litellm/<id>" or "<id>") and defaultThinkingLevel from settings.json, for new sessions. */
export function piDefaults(env: NodeJS.ProcessEnv = process.env): { model?: string; thinking?: string } {
	const path = join(agentDir(env), "settings.json");
	if (!existsSync(path)) return {};
	try {
		const d = parseJson(readFileSync(path, "utf8")) as { defaultProvider?: string; defaultModel?: string; defaultThinkingLevel?: string };
		// "litellm/x" and bare "x" (with litellm default provider) -> "x"; other providers keep
		// their "provider/x" form, which the runtime resolves against models.json.
		let model = d.defaultModel;
		const home = homeProvider();
		if (model?.startsWith(`${home}/`)) model = model.slice(home.length + 1);
		else if (model && !model.includes("/") && d.defaultProvider && d.defaultProvider !== home) model = `${d.defaultProvider}/${model}`;
		return { model, thinking: d.defaultThinkingLevel };
	} catch {
		return {};
	}
}
