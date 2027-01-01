import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimateContextTokens,
	fileLists,
	findCutIndex,
	formatFiles,
	serializeConversation,
	shouldCompact,
	stripFiles,
	summaryPrompt,
} from "../src/compaction.ts";
import { SessionStore } from "../src/session.ts";
import { compactionSettings } from "../src/settings.ts";

const user = (t: string) => ({ role: "user", content: t, timestamp: 0 }) as never;
const asst = (t: string, calls: Array<{ name: string; arguments: unknown }> = [], usage?: number) =>
	({
		role: "assistant",
		content: [{ type: "text", text: t }, ...calls.map((c, i) => ({ type: "toolCall", id: `c${i}`, ...c }))],
		usage: usage ? { totalTokens: usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : undefined,
		stopReason: "stop",
		timestamp: 0,
	}) as never;
const tool = (t: string) => ({ role: "toolResult", toolCallId: "c0", toolName: "read", content: [{ type: "text", text: t }], timestamp: 0 }) as never;

test("threshold: contextTokens > window - reserve", () => {
	const s = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
	assert.equal(shouldCompact(100_000, 128_000, s), false);
	assert.equal(shouldCompact(111_617, 128_000, s), true);
	assert.equal(shouldCompact(200_000, 128_000, { ...s, enabled: false }), false);
	assert.equal(shouldCompact(1, 0, s), false); // unknown window: never
});

test("context estimate: last usage plus chars/4 after it", () => {
	const msgs = [user("x".repeat(400)), asst("ok", [], 5000), tool("y".repeat(4000))];
	assert.equal(estimateContextTokens(msgs), 5000 + 1000);
	assert.equal(estimateContextTokens([user("x".repeat(400))]), 100);
	// totalTokens with the other fields at 0 is a real measurement (0.10.2: it was skipped,
	// so a session whose provider reports usage that way never compacted).
	const bare = (n: number) => ({ role: "assistant", content: [{ type: "text", text: "ok" }], usage: { totalTokens: n, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 1 }) as never;
	assert.equal(estimateContextTokens([user("hi"), bare(9000), tool("z".repeat(400))]), 9000 + 100);
	// Output only, and no totalTokens: says nothing about the prompt size, so it is estimated.
	const out = { role: "assistant", content: [{ type: "text", text: "x".repeat(400) }], usage: { output: 50 }, stopReason: "stop", timestamp: 1 } as never;
	assert.equal(estimateContextTokens([out]), 100);
});

test("cut point keeps recent tokens and never starts at a tool result", () => {
	const big = "z".repeat(4000); // 1000 tokens each
	const msgs = [
		{ role: "system", content: "sys" } as never,
		user(big), asst(big, [{ name: "read", arguments: { path: "a.ts" } }]), tool(big),
		user(big), asst(big, [{ name: "edit", arguments: { path: "b.ts" } }]), tool(big),
		asst(big),
	];
	// 1500 tokens kept: walking back reaches the tool result at 6, which is not a
	// valid cut; the next valid point is the assistant at 7.
	assert.equal(findCutIndex(msgs, 1500, 1), 7);
	// 2500: reaches the assistant at 5.
	assert.equal(findCutIndex(msgs, 2500, 1), 5);
	// 3500: reaches the user at 4.
	assert.equal(findCutIndex(msgs, 3500, 1), 4);
	// Keeping everything: nothing to compact.
	assert.equal(findCutIndex(msgs, 100_000, 1), -1);
});

test("serialization: pi's tags, tool args, 2000-char tool result cap, no thinking", () => {
	const a = { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "Reading" }, { type: "toolCall", id: "1", name: "read", arguments: { path: "x.ts" } }], timestamp: 0 } as never;
	const out = serializeConversation([user("fix it"), a, tool("r".repeat(2500))]);
	assert.match(out, /^\[User\]: fix it\n\n\[Assistant\]: Reading\n\n\[Assistant tool calls\]: read\(path="x.ts"\)\n\n\[Tool result\]: r{2000}\n\n\[\.\.\. 500 more characters truncated\]$/);
	assert.doesNotMatch(out, /secret/);
});

test("file lists accumulate across compactions; modified wins over read", () => {
	const msgs = [asst("", [{ name: "read", arguments: { path: "a.ts" } }, { name: "read", arguments: { path: "b.ts" } }, { name: "edit", arguments: { path: "b.ts" } }])];
	const f = fileLists(msgs, { readFiles: ["old.md"], modifiedFiles: ["c.ts"] });
	assert.deepEqual(f, { readFiles: ["a.ts", "old.md"], modifiedFiles: ["b.ts", "c.ts"] });
	const text = `## Goal\nx${formatFiles(f)}`;
	assert.match(text, /<read-files>\na\.ts\nold\.md\n<\/read-files>\n\n<modified-files>\nb\.ts\nc\.ts\n<\/modified-files>$/);
	assert.equal(stripFiles(text), "## Goal\nx");
});

test("prompt: first vs update, optional focus", () => {
	const first = summaryPrompt("[User]: a");
	assert.match(first, /^<conversation>\n\[User\]: a\n<\/conversation>/);
	assert.match(first, /Create a structured context checkpoint summary/);
	const upd = summaryPrompt("[User]: b", "## Goal\nold", "the auth bug");
	assert.match(upd, /<previous-summary>\n## Goal\nold\n<\/previous-summary>/);
	assert.match(upd, /PRESERVE all existing information/);
	assert.match(upd, /Additional focus: the auth bug$/);
});

test("settings: pi settings.json, per-model overrides, env wins", () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-set-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 9000, modelOverrides: { "litellm/qwen-auto": { reserveTokens: 40960 }, "gemma-fast": { reserveTokens: 15000 } } } }));
	const env = { TA_AGENT_DIR: dir } as NodeJS.ProcessEnv;
	assert.deepEqual(compactionSettings("litellm", "main", env), { enabled: true, reserveTokens: 16384, keepRecentTokens: 9000 });
	assert.equal(compactionSettings("litellm", "qwen-auto", env).reserveTokens, 40960);
	assert.equal(compactionSettings("litellm", "gemma-fast", env).reserveTokens, 15000);
	assert.equal(compactionSettings("litellm", "main", { ...env, TA_COMPACTION: "0" }).enabled, false);
	assert.equal(compactionSettings("litellm", "main", { ...env, TA_RESERVE_TOKENS: "1000" }).reserveTokens, 1000);
});

test("session: compaction entry reloads as checkpoint + summary + kept, omits apply", () => {
	const root = mkdtempSync(join(tmpdir(), "ta-c-"));
	const s = SessionStore.create(root, "/w");
	s.appendMessage({ role: "system", content: "SYS", timestamp: 0 } as never);
	s.appendMessage(user("old question"));
	s.appendMessage(asst("old answer"));
	const keep = s.appendMessage(user("recent question"));
	const bad = s.appendMessage(asst("failed attempt"));
	s.appendOmit(bad);
	s.appendCompaction({ summary: "## Goal\nthings", firstKeptEntryId: keep, tokensBefore: 123, systemMessage: { role: "system", content: "SYS" } as never, details: { readFiles: [], modifiedFiles: [] } });
	s.appendMessage(asst("after"));
	const r = SessionStore.open(s.path);
	const ctx = r.context();
	assert.deepEqual(ctx.messages.map((m) => m.role), ["system", "user", "user", "assistant"]);
	assert.match(String((ctx.messages[1] as { content: string }).content), /^The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\nthings\n<\/summary>$/);
	assert.equal((ctx.messages[2] as { content: string }).content, "recent question");
	assert.deepEqual(ctx.entryIds.slice(0, 3), [undefined, undefined, keep]);
	assert.equal(r.lastCompaction()?.summary, "## Goal\nthings");
});

test("cut point: oversized trailing tool result keeps its assistant call", () => {
	const msgs = [{ role: "system", content: "s" } as never, user("go"), asst("", [{ name: "read", arguments: { path: "x" } }]), tool("t".repeat(8000))];
	assert.equal(findCutIndex(msgs, 1500, 1), 2);
});

test("context estimate ignores usage recorded before a compaction summary", async () => {
	const { SUMMARY_PREFIX } = await import("../src/compaction.ts");
	const summary = { role: "user", content: `${SUMMARY_PREFIX}## Goal\nx\n</summary>`, timestamp: 100 } as never;
	const kept = asst("a".repeat(400), [], 31_856); // stale: measured before compaction
	const est = estimateContextTokens([{ role: "system", content: "s" } as never, summary, kept, user("next")]);
	assert.ok(est < 1000, `estimate ${est} should be chars/4, not 31856`);
	const fresh = { ...(asst("b", [], 5000) as object), timestamp: 200 } as never;
	assert.equal(estimateContextTokens([summary, kept, fresh]), 5000);
});
