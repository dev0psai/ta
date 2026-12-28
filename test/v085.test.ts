// v0.8.5: /tree branch summary + labels (pi entry formats), --mode json/rpc
// wire shapes, package specs and MCP OAuth helpers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args.ts";
import { treeRows } from "../src/commands.ts";
import { resourceMetadataUrl } from "../src/mcp-oauth.ts";
import { packageExtensions, packageName, packageSkillDirs } from "../src/packages.ts";
import { RPC_COMMANDS, wireEvent } from "../src/rpc.ts";
import { SessionStore } from "../src/session.ts";

const msg = (role: "user" | "assistant", text: string) => ({ role, content: [{ type: "text", text }], timestamp: Date.now() }) as never;

function session() {
	const s = SessionStore.create(mkdtempSync(join(tmpdir(), "ta-085-")), "/tmp/p");
	const a = s.appendMessage(msg("user", "colour is teal"));
	s.appendMessage(msg("assistant", "ok"));
	const c = s.appendMessage(msg("user", "write a haiku"));
	s.appendMessage(msg("assistant", "lighthouse beam"));
	return { s, a, c };
}

test("abandonedPath: entries from the leaf back to the common ancestor", () => {
	const { s, c } = session();
	const left = s.abandonedPath(s.getEntry(c)!.parentId);
	assert.equal(left.length, 2);
	assert.equal(left[0].id, c);
});

test("branchWithSummary: pi branch_summary entry, leaf moves, context wraps it as pi does", () => {
	const { s, c } = session();
	const oldLeaf = s.leafId;
	const target = s.getEntry(c)!.parentId;
	const id = s.branchWithSummary(target, "asked for a haiku");
	const e = s.getEntry(id)!;
	assert.equal(e.type, "branch_summary");
	assert.equal(e.fromId, oldLeaf);
	assert.equal(e.parentId, target);
	assert.equal(s.leafId, id);
	const last = s.context().messages.at(-1) as { role: string; content: Array<{ text: string }> };
	assert.equal(last.role, "user");
	assert.match(last.content[0].text, /^The following is a summary of a branch that this conversation came back from:\n\n<summary>\nasked for a haiku<\/summary>$/);
	// The tree shows it.
	assert.ok(treeRows(s.getEntries(), new Set(s.branch().map((x) => x.id)), s.leafId).some((r) => r.role === "summary"));
});

test("labels: latest label entry wins; empty clears", () => {
	const { s, a } = session();
	s.setLabel(a, "start");
	assert.equal(s.labels().get(a), "start");
	s.setLabel(a, "renamed");
	assert.equal(s.labels().get(a), "renamed");
	s.setLabel(a, undefined);
	assert.equal(s.labels().has(a), false);
});

test("treeRows all=true includes tool results", () => {
	const s = SessionStore.create(mkdtempSync(join(tmpdir(), "ta-085-")), "/tmp/p");
	s.appendMessage(msg("user", "ls"));
	s.appendMessage({ role: "toolResult", toolCallId: "1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false, timestamp: 1 } as never);
	const ids = new Set(s.branch().map((x) => x.id));
	assert.equal(treeRows(s.getEntries(), ids, s.leafId).length, 1);
	const all = treeRows(s.getEntries(), ids, s.leafId, true);
	assert.equal(all.length, 2);
	assert.match(all.find((r) => r.role === "toolResult")!.label, /^bash: a\.txt/);
});

test("--mode parses text/json/rpc and rejects others", () => {
	assert.equal(parseArgs(["--mode", "rpc"]).mode, "rpc");
	assert.equal(parseArgs(["--mode", "json", "hi"]).mode, "json");
	assert.throws(() => parseArgs(["--mode", "xml"]));
});

test("wireEvent: message_update is delta-only (no partial, no cumulative message)", () => {
	const r = wireEvent({ type: "message_update", message: { usage: { input: 1 } }, assistantMessageEvent: { type: "text_delta", delta: "hi", partial: { big: true } } } as never)!;
	assert.deepEqual(r, { type: "message_update", usage: { input: 1 }, assistantMessageEvent: { type: "text_delta", delta: "hi" } });
	assert.equal(wireEvent({ type: "agent_end", messages: [] } as never)!.willRetry, false);
	for (const c of ["prompt", "steer", "follow_up", "abort", "get_state", "get_messages", "set_model", "compact", "get_session_stats", "get_last_assistant_text", "new_session", "get_commands"]) assert.ok((RPC_COMMANDS as readonly string[]).includes(c), c);
});

test("package names and pi discovery (manifest, conventional dirs)", () => {
	assert.equal(packageName("npm:@scope/pkg@1.2.3"), "@scope/pkg");
	assert.equal(packageName("npm:pi-hindsight"), "pi-hindsight");
	assert.equal(packageName("git:github.com/example/pi-tools@v1"), "pi-tools");
	assert.equal(packageName("https://github.com/example/pi-tools.git"), "pi-tools");
	const root = mkdtempSync(join(tmpdir(), "ta-pkg-"));
	mkdirSync(join(root, "extensions"));
	mkdirSync(join(root, "skills"));
	writeFileSync(join(root, "extensions", "a.ts"), "");
	writeFileSync(join(root, "extensions", "notes.md"), "");
	assert.deepEqual(packageExtensions(root), [join(root, "extensions", "a.ts")]);
	assert.deepEqual(packageSkillDirs(root), [join(root, "skills")]);
	writeFileSync(join(root, "package.json"), JSON.stringify({ pi: { extensions: ["index.js"], skills: ["sk"] } }));
	assert.deepEqual(packageExtensions(root), [join(root, "index.js")]);
	assert.deepEqual(packageSkillDirs(root), [join(root, "sk")]);
});

test("OAuth: resource_metadata from WWW-Authenticate", () => {
	assert.equal(resourceMetadataUrl('Bearer error="invalid_token", resource_metadata="https://x.example/.well-known/oauth-protected-resource/mcp"'), "https://x.example/.well-known/oauth-protected-resource/mcp");
	assert.equal(resourceMetadataUrl("Bearer"), undefined);
	assert.equal(resourceMetadataUrl(null), undefined);
});

test("context size ignores replies whose provider reported only output tokens", async () => {
	const { estimateContextTokens } = await import("../src/compaction.ts");
	const big = { role: "user", content: "x".repeat(40_000), timestamp: 1 };
	const good = { role: "assistant", content: [{ type: "text", text: "a" }], usage: { input: 12_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 12_010 }, stopReason: "stop", timestamp: 2 };
	const outputOnly = { role: "assistant", content: [{ type: "text", text: "b" }], usage: { input: 0, output: 49, cacheRead: 0, cacheWrite: 0, totalTokens: 49 }, stopReason: "stop", timestamp: 3 };
	const n = estimateContextTokens([big, good, outputOnly] as never);
	assert.ok(n > 12_000, `got ${n}`);
});

test("lazy session entries: big old entries load on demand, context/branch/tree identical", async () => {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { SessionStore, full } = await import("../src/session.ts");
	const dir = mkdtempSync(join(tmpdir(), "lazy-"));
	const f = join(dir, "s.jsonl");
	const big = "x".repeat(20000);
	const lines = [{ type: "session", version: 3, id: "11111111-2222-4333-8444-555555555555", timestamp: "2026-01-01T00:00:00Z", cwd: dir }];
	let parent: string | null = null;
	for (let i = 0; i < 40; i++) {
		const id = `e${i}`;
		const role = i % 2 ? "assistant" : "user";
		const content = i < 30 && i % 3 === 0 ? [{ type: "text", text: big + i }] : [{ type: "text", text: `m${i}` }];
		lines.push({ type: "message", id, parentId: parent, timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`, message: { role, content } } as never);
		parent = id;
	}
	// A compaction keeping only e30.. : the big entries before it are history, not context.
	lines.push({ type: "compaction", id: "c1", parentId: parent, timestamp: "2026-01-01T00:01:00Z", summary: "earlier work", firstKeptEntryId: "e30", tokensBefore: 1000 } as never);
	parent = "c1";
	writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const s = SessionStore.open(f);
	const stubs = s.getEntryStubs().filter((e) => Object.getOwnPropertySymbols(e).length);
	assert.ok(stubs.length > 0, "big entries are lazy");
	assert.deepEqual(s.getEntries(), lines.slice(1), "getEntries returns the full file content");
	// context = summary + e30..e39 (10 kept messages)
	assert.equal(s.context().messages.length, 11);
	assert.equal(JSON.stringify(full(stubs[0]!)), JSON.stringify(lines.find((l) => (l as { id?: string }).id === stubs[0]!.id)));
	const tree = s.getTreeEntries();
	assert.equal(tree.length, 41);
	assert.ok(String((tree[0]!.message as { content: string }).content).length <= 200, "tree label is a short preview");
	// appending still works and the new entry is not lazy
	s.appendMessage({ role: "user", content: [{ type: "text", text: "new" }], timestamp: 1 } as never);
	assert.equal(s.context().messages.length, 12);
});

test("codemode: description is pi-codemode's, word for word (the module itself loads lazily)", async () => {
	const { CODEMODE_DESCRIPTION } = await import("../src/codemode.ts");
	const { CODEMODE_DESCRIPTION: pi } = await import("@earendil-works/pi-codemode/discovery");
	assert.equal(CODEMODE_DESCRIPTION, pi);
});

test("compaction keeps at most half of what fits: a small window still compacts with the default keepRecentTokens", async () => {
	const { findCutIndex } = await import("../src/compaction.ts");
	const msgs = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: "x".repeat(2000) }], timestamp: i })) as never[];
	// ~20k tokens of history: with keep=20000 nothing is old enough (the bug); with keep = (24576-16384)/2 there is a cut.
	assert.equal(findCutIndex(msgs, 20_000, 0), -1);
	assert.ok(findCutIndex(msgs, Math.floor((24_576 - 16_384) / 2), 0) > 0);
});
