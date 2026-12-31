// pi's notices (cache miss, reasoning drops, summary cost), the Anthropic subscription warning,
// cache warming and the custom update command.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cacheWarmedNotice, cacheWarmingMode, CacheWarmer } from "../src/cache-warmer.ts";
import { cacheMissNotice, detectCacheMiss, droppedReasoning, isAnthropicSubscriptionKey, noticesOf, reasoningDropNotice, summaryCostNotice } from "../src/notices.ts";
import { changelogSince } from "../src/commands.ts";
import { selfUpdateCommand } from "../src/selfupdate.ts";

const usage = (o: Partial<{ input: number; cacheRead: number; cacheWrite: number; costIn: number; costRead: number }> = {}) => ({
	input: o.input ?? 0,
	output: 100,
	cacheRead: o.cacheRead ?? 0,
	cacheWrite: o.cacheWrite ?? 0,
	cost: { input: o.costIn ?? 0, output: 0, cacheRead: o.costRead ?? 0, cacheWrite: 0, total: (o.costIn ?? 0) + (o.costRead ?? 0) },
});
const asst = (t: number, m: string, u: ReturnType<typeof usage>) => ({ type: "message", id: `m${t}`, parentId: null, timestamp: new Date(t).toISOString(), message: { role: "assistant", provider: "anthropic", model: m, timestamp: t, usage: u } });
const entry = (m: ReturnType<typeof asst>) => ({ type: "message", id: m.id, parentId: m.parentId, timestamp: m.timestamp, message: m.message }) as never;

test("cache miss: re-billed tokens after a model switch or an idle gap; none on the first turn", () => {
	const t0 = 1_000_000;
	const prev = asst(t0, "claude-a", usage({ input: 100, cacheRead: 100_000, cacheWrite: 1_000, costIn: 0.01, costRead: 0.005 }));
	// Same model, prompt grew, 20k of the 101k read again: a miss of 81k tokens, idle 1 min.
	const now = { ...asst(t0 + 60_000, "claude-a", usage({ input: 100, cacheRead: 20_000, cacheWrite: 81_000, costIn: 0.01, costRead: 0.001 })), message: { ...asst(0, "", usage()).message } };
	now.message = { role: "assistant", provider: "anthropic", model: "claude-a", timestamp: t0 + 60_000, usage: usage({ input: 100, cacheRead: 20_000, cacheWrite: 81_000, costIn: 0.01, costRead: 0.001 }) } as never;
	const miss = detectCacheMiss([entry(prev)], now.message as never);
	assert.equal(miss?.missedTokens, 81_100);
	assert.equal(miss?.modelChanged, false);
	assert.equal(miss?.idleMs, 60_000);
	assert.equal(cacheMissNotice(miss!), "Cache miss: 81k tokens re-billed");
	// Idle past the 5-minute TTL.
	const idle = { ...now, message: { ...now.message, timestamp: t0 + 10 * 60_000 } };
	assert.match(cacheMissNotice(detectCacheMiss([entry(prev)], idle.message as never)!)!, /^Cache miss after 10m idle: 81k tokens re-billed/);
	// Model switch.
	const sw = { ...now, message: { ...now.message, model: "claude-b" } };
	assert.match(cacheMissNotice(detectCacheMiss([entry(prev)], sw.message as never)!)!, /^Cache miss after model switch/);
	// First turn: nothing before it.
	assert.equal(detectCacheMiss([], now.message as never), undefined);
	// A compaction in between resets the comparison (new content, not re-billed).
	assert.equal(detectCacheMiss([entry(prev), { type: "compaction" } as never], now.message as never), undefined);
	// Small misses are noise.
	const small = { ...now, message: { ...now.message, usage: usage({ input: 100, cacheRead: 100_000, cacheWrite: 900, costRead: 0.005 }) } };
	assert.equal(detectCacheMiss([entry(prev)], small.message as never), undefined);
	// Below the notice threshold.
	assert.equal(cacheMissNotice({ missedTokens: 5_000, missedCost: 0.001, idleMs: 0, modelChanged: false }), undefined);
});

test("reasoning drops: counted once, not repeated on every replay", () => {
	const d = (n: number) => ({ type: "anthropic_input_transformations", details: { transformations: [...Array(n)].map(() => ({ type: "thinking_dropped", reason: "prefix mismatch" })) } });
	const m = (n: number) => ({ role: "assistant" as const, diagnostics: [d(n)] });
	assert.deepEqual(droppedReasoning(m(2) as never), { provider: "Anthropic", noun: "thinking blocks", count: 2, reasons: ["prefix mismatch"] });
	assert.equal(reasoningDropNotice(m(1) as never, undefined), "Anthropic dropped 1 thinking block: prefix mismatch (details in session)");
	assert.equal(reasoningDropNotice(m(2) as never, m(2) as never), undefined, "same count as the previous response: nothing new");
	assert.equal(reasoningDropNotice(m(3) as never, m(2) as never), "Anthropic dropped 3 thinking blocks: prefix mismatch (details in session)");
	assert.equal(reasoningDropNotice({ role: "assistant", diagnostics: [{ type: "openai_input_transformations", details: { transformations: [{ type: "reasoning" }] } }] } as never, undefined), "OpenAI dropped 1 reasoning item (details in session)");
	assert.equal(reasoningDropNotice({ role: "assistant" } as never, undefined), undefined);
});

test("summary cost notice, Anthropic key check, notices settings", () => {
	assert.equal(summaryCostNotice("compaction", usage({ input: 20_000, cacheRead: 12_000 }) as never), "Compaction: 32k tokens billed");
	assert.equal(summaryCostNotice("branch", { ...usage({ input: 5_000 }), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 } } as never), "Branch summary: 5.1k tokens billed (~$0.02)");
	assert.equal(summaryCostNotice("compaction", undefined), undefined);
	assert.ok(isAnthropicSubscriptionKey("sk-ant-oat01-x") && !isAnthropicSubscriptionKey("sk-ant-api03-x") && !isAnthropicSubscriptionKey(undefined));
	assert.deepEqual(noticesOf({}), { cacheMisses: false, compactionCosts: false, reasoningDrops: false, cacheWarming: false });
	assert.deepEqual(noticesOf({ notices: { cacheMisses: true, reasoningDrops: "yes" } }), { cacheMisses: true, compactionCosts: false, reasoningDrops: false, cacheWarming: false });
});

test("cache warmer: mode, schedule, decision, mode change, idle phase", async () => {
	assert.equal(cacheWarmingMode({}), "idle");
	assert.equal(cacheWarmingMode({ cacheWarming: "streaming" }), "streaming");
	assert.equal(cacheWarmingMode({ cacheWarming: "off" }), "off");
	assert.equal(cacheWarmingMode({}, { TA_CACHE_WARMING: "off" }), "off");
	const model = { id: "m", provider: "p", api: "anthropic-messages", reasoning: false, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 200_000, maxTokens: 8000, input: ["text"], promptCache: { short: 11, long: 3600 } } as never;
	const options = { cacheRetention: "short", maxTokens: 8000 } as never;
	let mode: "off" | "streaming" | "idle" = "idle";
	let warmed = 0;
	let ticks = 0;
	const h = {
		mode: () => mode,
		promptTokens: () => 100_000,
		warm: async () => ({ usage: { cost: { total: 0.0301 } } }),
		onWarmed: () => warmed++,
		decide: async (ev: { action: "warm" | "stop" }) => (ticks++ === 0 ? "stop" : ev.action),
	};
	// Shortest TTL pi-ai accepts (11 s): the refresh is due 10 s before expiry, i.e. after 1 s.
	const w = new CacheWarmer(h as never);
	w.start({ model, context: { messages: [] } as never, options }, () => true);
	assert.ok(w.active, "scheduled for a model with a promptCache lifetime");
	await new Promise((r) => setTimeout(r, 1600));
	assert.equal(warmed, 0, "first decision: the extension said stop");
	assert.equal(w.active, false, "stopped");
	// A model without a lifetime is never warmed.
	const w2 = new CacheWarmer({ ...h, mode: () => "idle" } as never);
	w2.start({ model: { ...(model as object), promptCache: undefined } as never, context: { messages: [] } as never, options }, () => true);
	assert.equal(w2.active, false);
	// "streaming" stops when the run settles; mode "off" cancels.
	const w3 = new CacheWarmer({ ...h, mode: () => "streaming" } as never);
	w3.start({ model, context: { messages: [] } as never, options }, () => true);
	assert.ok(w3.active);
	w3.onAgentSettled();
	assert.equal(w3.active, false, "streaming: stopped when the run settled");
	const w4 = new CacheWarmer({ ...h, mode: () => "off" } as never);
	w4.start({ model, context: { messages: [] } as never, options }, () => true);
	assert.equal(w4.active, false);
	w4.cancel();
	assert.equal(cacheWarmedNotice(0.0301), "Cache warmed: $0.0301");
	assert.equal(cacheWarmedNotice(0.0005), "Cache warmed: $0.0005");
});

test("selfUpdateCommand: env (split on spaces) beats settings argv; placeholders are filled by selfUpdate", () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-su-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ selfUpdateCommand: ["nix", "profile", "upgrade", "ta"] }));
	assert.deepEqual(selfUpdateCommand({ TA_AGENT_DIR: dir } as never), ["nix", "profile", "upgrade", "ta"]);
	assert.deepEqual(selfUpdateCommand({ TA_AGENT_DIR: dir, PI_SELF_UPDATE_COMMAND: "mise use -g npm:{packageName}@{version}" } as never), ["mise", "use", "-g", "npm:{packageName}@{version}"]);
	assert.deepEqual(selfUpdateCommand({ TA_AGENT_DIR: dir, TA_SELF_UPDATE_COMMAND: "a b" } as never), ["a", "b"]);
	assert.equal(selfUpdateCommand({ TA_AGENT_DIR: join(dir, "none") } as never), undefined);
});

test("changelogSince: releases after `from` up to `to`; collapsed one line each", () => {
	const md = "# Changelog\n\n## 0.9.25\n\n- **RPC: every pi command.** Added things.\n- more\n\n## 0.9.24\n\n- **Something.** else\n\n## 0.9.23\n\n- older\n";
	assert.equal(changelogSince(md, "0.9.23", "0.9.25"), "## 0.9.25\n\n- **RPC: every pi command.** Added things.\n- more\n\n## 0.9.24\n\n- **Something.** else");
	assert.equal(changelogSince(md, "0.9.23", "0.9.25", true), "- **0.9.25**: RPC: every pi command\n- **0.9.24**: Something");
	assert.equal(changelogSince(md, "0.9.25", "0.9.25"), "");
});

test("cache warmer warms again when the decision says so", { timeout: 10_000 }, async () => {
	const model = { id: "m", provider: "p", api: "anthropic-messages", reasoning: false, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 200_000, maxTokens: 8000, input: ["text"], promptCache: { short: 11 } } as never;
	let warmed = 0;
	let costSeen = 0;
	const w = new CacheWarmer({ mode: () => "idle", promptTokens: () => 150_000, warm: async () => ({ usage: { cost: { total: 0.05 } } }), onWarmed: ({ costTotal }) => ((warmed += 1), (costSeen = costTotal)) } as never);
	w.start({ model, context: { messages: [] } as never, options: { cacheRetention: "short" } as never }, () => true);
	await new Promise((r) => setTimeout(r, 1600));
	assert.equal(warmed, 1, "150k-token prompt: the warm pays for itself");
	assert.equal(costSeen, 0.05);
	assert.ok(w.active, "rescheduled");
	w.cancel();
	assert.equal(w.active, false);
	// The context moved on (another branch): no warm.
	let warmed2 = 0;
	const w2 = new CacheWarmer({ mode: () => "idle", promptTokens: () => 150_000, warm: async () => ({}), onWarmed: () => warmed2++ } as never);
	w2.start({ model, context: { messages: [] } as never, options: { cacheRetention: "short" } as never }, () => false);
	await new Promise((r) => setTimeout(r, 1600));
	assert.equal(warmed2, 0);
	assert.equal(w2.active, false);
});
