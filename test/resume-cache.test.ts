// /resume list cache and the "To resume this session" hint printed on quit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSessions, loadSessionCache, sessionInfo } from "../src/commands.ts";
import { cwdDirName, SessionStore } from "../src/session.ts";
import { resumeHint } from "../src/tui.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "ta-rc-"));
const msg = (role: string, text: string) => ({ role, content: role === "user" ? text : [{ type: "text", text }], timestamp: 1 }) as never;

test("resume cache: second listing reads nothing, results match a full read", () => {
	const root = tmp(), cwd = "/work", cache = join(tmp(), "c.json");
	const s = SessionStore.create(root, cwd);
	s.setName("named");
	s.appendMessage(msg("user", "first q"));
	s.appendMessage(msg("assistant", "a"));
	const dirName = cwdDirName(cwd);
	const a = listSessions(root, cwd, { dirName, cacheFile: cache });
	assert.ok(existsSync(cache));
	const b = listSessions(root, cwd, { dirName, cacheFile: cache });
	const full = listSessions(root, cwd, { dirName, cacheFile: false });
	const view = (l: typeof a) => l.map((x) => [x.id, x.name, x.firstMessage, x.messages]);
	assert.deepEqual(view(a), view(full));
	assert.deepEqual(view(b), view(full));
	assert.equal(b[0].messages, 2);
});

test("resume cache: appended messages are counted from the cached offset", () => {
	const root = tmp(), cwd = "/work", cache = join(tmp(), "c.json");
	const s = SessionStore.create(root, cwd);
	s.appendMessage(msg("user", "q1"));
	const dirName = cwdDirName(cwd);
	assert.equal(listSessions(root, cwd, { dirName, cacheFile: cache })[0].messages, 1);
	const sizeBefore = loadSessionCache(cache).get(s.path)!.size;
	s.appendMessage(msg("assistant", "a1"));
	s.setName("renamed later");
	const l = listSessions(root, cwd, { dirName, cacheFile: cache })[0];
	assert.equal(l.messages, 2);
	assert.equal(l.name, "renamed later");
	assert.equal(l.firstMessage, "q1");
	assert.ok(loadSessionCache(cache).get(s.path)!.size > sizeBefore);
});

test("resume cache: a half-written last line is read next time, not lost", () => {
	const root = tmp(), cwd = "/work", cache = new Map();
	const s = SessionStore.create(root, cwd);
	s.appendMessage(msg("user", "q1"));
	const line = JSON.stringify({ type: "message", id: "x1", parentId: null, timestamp: "t", message: { role: "assistant", content: [{ type: "text", text: "a1" }] } });
	appendFileSync(s.path, line.slice(0, 20)); // writer is mid-line
	assert.equal(sessionInfo(s.path, cache)!.messages, 1);
	appendFileSync(s.path, `${line.slice(20)}\n`);
	assert.equal(sessionInfo(s.path, cache)!.messages, 2);
});

test("resume cache: a shrunk or rewritten file is re-read from the start", () => {
	const root = tmp(), cwd = "/work", cache = new Map();
	const s = SessionStore.create(root, cwd);
	s.appendMessage(msg("user", "q1"));
	s.appendMessage(msg("assistant", "a1"));
	s.appendMessage(msg("user", "q2"));
	assert.equal(sessionInfo(s.path, cache)!.messages, 3);
	const lines = readFileSync(s.path, "utf8").trim().split("\n");
	writeFileSync(s.path, `${lines.slice(0, 2).join("\n")}\n`); // header + first message
	assert.equal(sessionInfo(s.path, cache)!.messages, 1);
});

test("resume cache: deleted files drop out of the cache", () => {
	const root = tmp(), cwd = "/work", cache = join(tmp(), "c.json");
	const a = SessionStore.create(root, cwd);
	a.appendMessage(msg("user", "qa"));
	const b = SessionStore.create(root, cwd);
	b.appendMessage(msg("user", "qb"));
	const dirName = cwdDirName(cwd);
	assert.equal(listSessions(root, cwd, { dirName, cacheFile: cache }).length, 2);
	unlinkSync(b.path);
	assert.equal(listSessions(root, cwd, { dirName, cacheFile: cache }).length, 1);
	assert.deepEqual([...loadSessionCache(cache).keys()], [a.path]);
});

test("quit hint: id under the sessions root, path elsewhere, nothing for no-session", () => {
	const root = tmp();
	const s = SessionStore.create(root, "/work");
	s.appendMessage(msg("user", "q"));
	assert.equal(resumeHint({ session: s } as never, root), `tim-agent --session ${s.id}`);
	const otherRoot = tmp();
	// Outside the root: the path, shell-quoted when needed (Windows paths have \\), like pi.
	const q = (v: string) => (/[^a-zA-Z0-9_\-./~:@]/.test(v) ? `'${v}'` : v);
	assert.equal(resumeHint({ session: s } as never, otherRoot), `tim-agent --session ${q(s.path)}`);
	const empty = SessionStore.create(root, "/work");
	empty.appendModelChange("p", "m");
	assert.equal(resumeHint({ session: empty } as never, root), undefined, "no messages yet: no hint");
	const eph = SessionStore.create(root, "/work", { ephemeral: true });
	assert.equal(resumeHint({ session: eph } as never, root), undefined);
	// Outside the root the full path is used, quoted as needed, on every OS.
	const spaced = { session: { path: s.path, id: s.id } } as never;
	assert.equal(resumeHint(spaced, join(tmp(), "nowhere with space")), `tim-agent --session ${q(s.path)}`);
});
