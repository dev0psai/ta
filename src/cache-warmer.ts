// pi's cache warming (settings.json "cacheWarming": "off" | "streaming" | "idle", default "idle"):
// keeps the provider's prompt cache entry alive during a run and, with "idle", for up to 30 minutes
// after it, by re-sending the same request with a one-token output cap before the entry expires
// (pi-ai's evaluateCacheWarming decides whether that pays for itself). Only models that declare a
// promptCache lifetime are warmed (pi-ai's Anthropic models, or a models.json entry with
// "promptCache"). Extensions can override each decision with the cache_warming_decision hook.
import type { Context } from "@earendil-works/pi-ai";
import {
	CACHE_WARMING_MAX_AGE_MS,
	CACHE_WARMING_MAX_IDLE_AGE_MS,
	CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
	evaluateCacheWarming,
	getCacheWarmingDelayMs,
	getCacheWarmingRequestOptions,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
	type Api,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

export type CacheWarmingMode = "off" | "streaming" | "idle";
export function cacheWarmingMode(settings: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): CacheWarmingMode {
	const m = env.TA_CACHE_WARMING ?? (settings.cacheWarming as string | undefined);
	return m === "off" || m === "streaming" || m === "idle" ? m : "idle";
}

export interface WarmerRequest {
	model: Model<Api>;
	context: Context;
	options: SimpleStreamOptions;
}

export interface CacheWarmerHost {
	/** Current mode (re-read so a settings change applies to the running warm). */
	mode(): CacheWarmingMode;
	/** Prompt size of the most recent real request on the branch. */
	promptTokens(): number;
	/** Send a warm request; resolves to the usage, or undefined when it failed. */
	warm(r: WarmerRequest, signal: AbortSignal): Promise<{ usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } }; provider?: string; model?: string } | undefined>;
	/** Extensions' cache_warming_decision hook; without one the decision stands. */
	decide?: (event: { type: "cache_warming_decision"; warmCost: number; missCost: number; continuationProbability: number; action: "warm" | "stop" }) => Promise<"warm" | "stop">;
	/** A warm request succeeded and was recorded. */
	onWarmed?: (info: { costTotal: number }) => void;
}

interface Run extends WarmerRequest {
	isCurrent: () => boolean;
	ttlMs: number;
	delayMs: number;
	refreshDeadlineAt: number;
	startedAt: number;
	controller: AbortController;
	phase: "streaming" | "idle";
	nextWarmAt: number;
	timer?: NodeJS.Timeout;
	override: boolean;
}

export class CacheWarmer {
	private run?: Run;
	private host: CacheWarmerHost;

	constructor(host: CacheWarmerHost) {
		this.host = host;
	}

	/** A real request was sent: keep its cache entry warm while the context still extends it. */
	start(r: WarmerRequest, isCurrent: () => boolean): void {
		this.clear();
		const mode = this.host.mode();
		if (mode === "off") return;
		if (!isCacheWarmingReplayable(r.model, r.options)) return;
		const ttlMs = getPromptCacheTtlMs(r.model, r.options);
		if (ttlMs === undefined) return;
		const delayMs = getCacheWarmingDelayMs(ttlMs);
		if (delayMs === undefined) return;
		const run: Run = { ...r, isCurrent, ttlMs, delayMs, refreshDeadlineAt: 0, startedAt: Date.now(), controller: new AbortController(), phase: "streaming", nextWarmAt: 0, override: false };
		this.run = run;
		this.schedule(run);
	}

	/** The agent run ended: stop when "streaming", else keep warming for up to 30 minutes. */
	onAgentSettled(): void {
		const run = this.run;
		if (!run) return;
		if (this.host.mode() === "streaming") return this.stop();
		run.phase = "idle";
		if (Date.now() >= run.startedAt + CACHE_WARMING_MAX_IDLE_AGE_MS) this.stop();
	}

	/** A settings or mode change: reconcile. */
	onModeChanged(): void {
		const run = this.run;
		if (!run) return;
		const mode = this.host.mode();
		if (mode === "off" || (mode === "streaming" && run.phase === "idle")) this.stop();
	}

	cancel(): void {
		this.clear();
	}

	get active(): boolean {
		return this.run !== undefined;
	}

	private clear(): void {
		const run = this.run;
		if (!run) return;
		this.run = undefined;
		if (run.timer) clearTimeout(run.timer);
		run.controller.abort();
	}

	private stop(): void {
		this.clear();
	}

	private schedule(run: Run): void {
		run.override = false;
		run.nextWarmAt = Date.now() + run.delayMs;
		run.refreshDeadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2);
		const deadline = run.startedAt + (run.phase === "idle" ? CACHE_WARMING_MAX_IDLE_AGE_MS : CACHE_WARMING_MAX_AGE_MS);
		if (run.nextWarmAt > deadline || Date.now() >= deadline) return this.stop();
		run.timer = setTimeout(() => void this.refresh(run), Math.max(0, run.nextWarmAt - Date.now()));
		run.timer.unref?.();
	}

	private valid(run: Run): boolean {
		if (this.run !== run) return false;
		const mode = this.host.mode();
		if (mode === "off" || (mode === "streaming" && run.phase === "idle")) {
			this.stop();
			return false;
		}
		if (!run.isCurrent()) {
			this.stop();
			return false;
		}
		return true;
	}

	private async refresh(run: Run): Promise<void> {
		run.timer = undefined;
		if (!this.valid(run)) return;
		if (Date.now() > run.refreshDeadlineAt) {
			this.stop();
			return;
		}
		const decision = evaluateCacheWarming(run.model, this.host.promptTokens(), run.phase);
		let action: "warm" | "stop" = decision.action;
		try {
			if (this.host.decide) action = await this.host.decide({ type: "cache_warming_decision", warmCost: decision.warmCost, missCost: decision.missCost, continuationProbability: decision.continuationProbability, action });
		} catch {
			/* an extension's failure leaves pi's decision */
		}
		if (!this.valid(run) || Date.now() > run.refreshDeadlineAt) return;
		run.override = action !== decision.action;
		if (action === "stop") {
			this.stop();
			return;
		}
		try {
			const r = await this.host.warm(run, run.controller.signal);
			if (!this.valid(run)) return;
			if (r) this.host.onWarmed?.({ costTotal: r.usage?.cost?.total ?? 0 });
		} catch {
			/* a failed warm is not reported as an error: the next real request simply misses */
		}
		if (this.run === run) this.schedule(run);
	}
}

/** pi's transcript line for one warm request: "Cache warmed: $0.0123". */
export function cacheWarmedNotice(costTotal: number): string {
	const cost = costTotal.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1");
	return `Cache warmed: $${cost}`;
}

export { CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS };
