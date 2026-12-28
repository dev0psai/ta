import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs, selectTools } from "../src/args.ts";
import { expandAttachments } from "../src/attach.ts";
import { SessionStore } from "../src/session.ts";

test("pi's startup flags parse", () => {
	const a = parseArgs(["-c", "--no-session", "--tools", "read,bash", "--exclude-tools", "web_*", "--append-system-prompt", "be brief", "--append-system-prompt", "x.md", "--no-mcp", "--no-extensions", "--no-skills", "--no-context-files", "@a.py", "explain", "--", "-not-a-flag"]);
	assert.equal(a.continue, true);
	assert.equal(a.noSession, true);
	assert.equal(a.tools, "read,bash");
	assert.equal(a.excludeTools, "web_*");
	assert.deepEqual(a.appendSystemPrompt, ["be brief", "x.md"]);
	assert.ok(a.noMcp && a.noExtensions && a.noSkills && a.noContextFiles);
	assert.deepEqual(a.rest, ["@a.py", "explain", "-not-a-flag"]);
	assert.equal(parseArgs(["-r"]).resume, true);
	assert.equal(parseArgs(["--fork", "01a2"]).fork, "01a2");
	assert.equal(parseArgs(["--list-models"]).listModels, true);
	assert.equal(parseArgs(["--list-models", "qwen"]).listModels, "qwen");
	assert.equal(parseArgs(["--list-models", "-m", "main"]).listModels, true);
});

test("--tools / --exclude-tools follow pi's rules", () => {
	const all = ["bash", "read", "edit", "write", "web_search", "web_fetch", "mcp__gh__issues"];
	assert.deepEqual(selectTools(all, "read,bash"), ["bash", "read", "mcp__gh__issues"], "plain names replace the set; MCP kept");
	assert.deepEqual(selectTools(all, "read,mcp__gh__*"), ["read", "mcp__gh__issues"], "naming mcp__ selects MCP too");
	assert.deepEqual(selectTools(all, "-web_*"), ["bash", "read", "edit", "write", "mcp__gh__issues"], "-name removes from the default set");
	assert.deepEqual(selectTools(["bash", "read"], "read,+bash"), ["read", "bash"]);
	assert.deepEqual(selectTools(all, undefined, "mcp__*,write"), ["bash", "read", "edit", "web_search", "web_fetch"]);
});

test("@file attachments: text inlined, images as image blocks, unknown @words left alone", () => {
	const d = mkdtempSync(join(tmpdir(), "ta-att-"));
	writeFileSync(join(d, "a.py"), "print(1)\n");
	// 1x1 PNG
	writeFileSync(join(d, "p.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
	const r = expandAttachments("look at @a.py and @p.png, ask @someone", d);
	assert.equal(r.files.length, 2);
	assert.equal(r.images.length, 1);
	assert.equal(r.images[0].mimeType, "image/png");
	assert.match(r.text, /^look at @a\.py and @p\.png, ask @someone\n\n<file path="[^"]+a\.py">\nprint\(1\)\n\n<\/file>$/);
	assert.equal(expandAttachments("no files here", d).text, "no files here");
});

test("--no-session: nothing is written", () => {
	const root = mkdtempSync(join(tmpdir(), "ta-eph-"));
	const s = SessionStore.create(root, "/w", { ephemeral: true });
	s.appendMessage({ role: "user", content: "hi", timestamp: 1 } as never);
	assert.equal(s.contextMessages().length, 1);
	assert.equal(require_exists(s.path), false);
});
function require_exists(p: string): boolean {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}
import { statSync } from "node:fs";
