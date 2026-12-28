// Session lock: a reused pid (another program now owns it) is not a holder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { lockHolderAlive, lockSession } from "../src/session.ts";

test("lock held by a pid that is now another program (pid reuse) is stale", async () => {
	const d = mkdtempSync(join(tmpdir(), "ta-lock-"));
	const f = join(d, "s.jsonl");
	writeFileSync(f, "");
	// A live process that is not an agent: `sleep` (Unix) / ping (Windows).
	const other = process.platform === "win32" ? spawn("ping", ["-n", "30", "127.0.0.1"]) : spawn("sleep", ["30"]);
	await new Promise((r) => setTimeout(r, 300));
	writeFileSync(`${f}.lock`, String(other.pid));
	assert.equal(lockHolderAlive(other.pid!, `${f}.lock`), false, "a live non-agent pid does not hold the session");
	assert.equal(lockSession(f), undefined, "the session opens (the stale lock is taken over)");
	other.kill();
	rmSync(d, { recursive: true, force: true });
});

test("lock held by a live agent process that started before the lock still holds", async () => {
	const d = mkdtempSync(join(tmpdir(), "ta-lock2-"));
	const f = join(d, "s.jsonl");
	writeFileSync(f, "");
	// A node process whose command line names tim-agent (like a real ta).
	const agent = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)", "tim-agent"], { stdio: "ignore" });
	await new Promise((r) => setTimeout(r, 400));
	writeFileSync(`${f}.lock`, String(agent.pid));
	assert.equal(lockHolderAlive(agent.pid!, `${f}.lock`), true, "a real holder is respected");
	assert.equal(lockSession(f), agent.pid, "refused while it runs");
	// Lock older than the process: a pid that came back as a new agent.
	utimesSync(`${f}.lock`, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
	assert.equal(lockHolderAlive(agent.pid!, `${f}.lock`), false, "started long after the lock: reused pid");
	agent.kill();
	rmSync(d, { recursive: true, force: true });
});
