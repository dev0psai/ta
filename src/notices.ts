// pi's optional notices (settings.json "notices.*", all off by default) and the Anthropic
// subscription warning ("warnings.anthropicExtraUsage", on by default). They state observable facts
// about a turn; nothing here changes what is sent.
import type { Entry } from "./session.ts";

/** Prompt-cache TTL: longer idle gaps are worth mentioning (Anthropic's default is 5 minutes). */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** Per-turn misses at or below this are cache-breakpoint granularity noise (pi). */
const NOISE_FLOOR_TOKENS = 1024;

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
type Assistant = { role: "assistant"; provider?: string; model?: string; responseModel?: string; timestamp?: number; usage?: Usage; diagnostics?: Array<{ type?: string; details?: { transformations?: unknown } }> };

export interface CacheMiss {
	missedTokens: number;
	missedCost: number;
	idleMs: number;
	modelChanged: boolean;
}

const promptTokens = (u: Usage) => u.input + u.cacheRead + u.cacheWrite;
const modelKey = (m: { provider?: string; model?: string; responseModel?: string }) => `${m.provider}/${m.responseModel ?? m.model}`;

/** The request before `message` on the branch: prompt size, model, time. */
function previousRequest(entries: Entry[]): { promptTokens: number; modelKey: string; timestamp: number; reportedCache: boolean } | undefined {
	let prev: { promptTokens: number; modelKey: string; timestamp: number; reportedCache: boolean } | undefined;
	for (const e of entries) {
		const t = (e as { type: string }).type;
		// The context legitimately changed: the next prompt is new content, not re-billed content.
		if (t === "compaction" || t === "branch_summary") {
			prev = undefined;
			continue;
		}
		if (t === "usage" && (e as { kind?: string }).kind === "cache_warm") {
			const u = (e as { usage?: Usage }).usage;
			if (u && promptTokens(u) > 0) prev = { promptTokens: promptTokens(u), modelKey: `${(e as { provider?: string }).provider}/${(e as { model?: string }).model}`, timestamp: Date.parse((e as { timestamp: string }).timestamp), reportedCache: true };
		} else if (t === "message") {
			const m = (e as unknown as { message: Assistant }).message;
			if (m.role !== "assistant" || !m.usage || promptTokens(m.usage) <= 0) continue;
			prev = { promptTokens: promptTokens(m.usage), modelKey: modelKey(m), timestamp: m.timestamp ?? 0, reportedCache: (prev?.reportedCache ?? false) || m.usage.cacheRead + m.usage.cacheWrite > 0 };
		}
	}
	return prev;
}

/**
 * The cache miss of a just-finished assistant message against the request before it (pi's
 * detectCacheMiss): tokens that were in the previous prompt and were billed again instead of read
 * from the cache. `entries` must not contain `message` yet.
 */
export function detectCacheMiss(entries: Entry[], message: Assistant, cacheReadPricePerToken = 0): CacheMiss | undefined {
	const u = message.usage;
	if (!u) return undefined;
	const prev = previousRequest(entries);
	const now = promptTokens(u);
	if (!prev || now <= 0 || (u.cacheRead + u.cacheWrite === 0 && !prev.reportedCache)) return undefined;
	const missedTokens = Math.min(prev.promptTokens, now) - u.cacheRead;
	if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;
	const paidTokens = u.input + u.cacheWrite;
	const paidPerToken = paidTokens > 0 ? (u.cost.input + u.cost.cacheWrite) / paidTokens : 0;
	const readPerToken = u.cacheRead > 0 ? u.cost.cacheRead / u.cacheRead : cacheReadPricePerToken;
	return { missedTokens, missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken), idleMs: Math.max(0, (message.timestamp ?? 0) - prev.timestamp), modelChanged: modelKey(message) !== prev.modelKey };
}

export const formatTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const costOf = (c: number) => (c >= 0.01 ? ` (~$${c.toFixed(2)})` : "");

/** "Cache miss after model switch: 120k tokens re-billed (~$0.36)" (pi's wording). */
export function cacheMissNotice(m: CacheMiss): string | undefined {
	if (m.missedTokens < 20_000 && m.missedCost < 0.1) return undefined;
	const label = m.modelChanged ? "Cache miss after model switch" : m.idleMs >= CACHE_TTL_MS ? `Cache miss after ${Math.round(m.idleMs / 60_000)}m idle` : "Cache miss";
	return `${label}: ${formatTokens(m.missedTokens)} tokens re-billed${costOf(m.missedCost)}`;
}

/** "Compaction: 32k tokens billed (~$0.02)" for a compaction or branch summary (pi). */
export function summaryCostNotice(kind: "compaction" | "branch", usage: Usage | undefined): string | undefined {
	if (!usage) return undefined;
	const tokens = promptTokens(usage) + usage.output;
	return `${kind === "compaction" ? "Compaction" : "Branch summary"}: ${formatTokens(tokens)} tokens billed${costOf(usage.cost.total)}`;
}

const DROP_KINDS = new Map([
	["anthropic_input_transformations", { provider: "Anthropic", droppedType: "thinking_dropped", noun: ["thinking block", "thinking blocks"] }],
	["openai_input_transformations", { provider: "OpenAI", droppedType: "reasoning", noun: ["reasoning item", "reasoning items"] }],
]);

export interface DroppedReasoning {
	provider: string;
	noun: string;
	count: number;
	reasons: string[];
}

/** Reasoning blocks a provider reported as withheld from the request that produced `message` (pi). */
export function droppedReasoning(message: Assistant): DroppedReasoning | undefined {
	for (const d of message.diagnostics ?? []) {
		const kind = d.type ? DROP_KINDS.get(d.type) : undefined;
		const tr = d.details?.transformations;
		if (!kind || !Array.isArray(tr)) continue;
		const dropped = tr.filter((x): x is { type?: string; reason?: string } => typeof x === "object" && x !== null && (x as { type?: string }).type === kind.droppedType);
		if (!dropped.length) continue;
		return { provider: kind.provider, noun: kind.noun[dropped.length === 1 ? 0 : 1], count: dropped.length, reasons: [...new Set(dropped.map((x) => x.reason).filter((r): r is string => typeof r === "string"))] };
	}
	return undefined;
}

/**
 * "Anthropic dropped 2 thinking blocks: prefix mismatch (details in session)". Providers report a
 * withheld block again on every later request that replays it, so `previous` (the response before
 * this one) suppresses a repeat of the same diagnostic.
 */
export function reasoningDropNotice(message: Assistant, previous: Assistant | undefined): string | undefined {
	const d = droppedReasoning(message);
	if (!d) return undefined;
	const p = previous ? droppedReasoning(previous) : undefined;
	if (p && p.provider === d.provider && d.count <= p.count) return undefined;
	return `${d.provider} dropped ${d.count} ${d.noun}${d.reasons.length ? `: ${d.reasons.join(", ")}` : ""} (details in session)`;
}

export const ANTHROPIC_SUBSCRIPTION_WARNING = "Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in settings.json (warnings.anthropicExtraUsage: false).";
/** A Claude subscription token used as an API key (pi's check). */
export const isAnthropicSubscriptionKey = (key: string | undefined) => typeof key === "string" && key.startsWith("sk-ant-oat");

/** settings.json "notices": which notices are on (all false unless set). */
export function noticesOf(settings: Record<string, unknown>): { cacheMisses: boolean; compactionCosts: boolean; reasoningDrops: boolean; cacheWarming: boolean } {
	const n = (settings.notices ?? {}) as Record<string, unknown>;
	const on = (k: string) => n[k] === true;
	return { cacheMisses: on("cacheMisses"), compactionCosts: on("compactionCosts"), reasoningDrops: on("reasoningDrops"), cacheWarming: on("cacheWarming") };
}
