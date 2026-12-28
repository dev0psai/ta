import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrReporter } from "../src/herdr.ts";

test("herdr reporter: ordered socket calls with session path and resume argv", { skip: process.platform === "win32" }, async () => {
	const sock = join(mkdtempSync(join(tmpdir(), "ta-h-")), "h.sock");
	const got: Array<{ method: string; params: Record<string, unknown> }> = [];
	const srv = createServer((c) => {
		let buf = "";
		c.on("data", (d) => {
			buf += d;
			if (buf.endsWith("\n")) {
				got.push(JSON.parse(buf));
				c.end('{"result":{"type":"ok"}}\n');
			}
		});
	});
	await new Promise<void>((r) => srv.listen(sock, r));
	const h = new HerdrReporter({ HERDR_ENV: "1", HERDR_SOCKET_PATH: sock, HERDR_PANE_ID: "w9:p1" });
	assert.equal(h.enabled, true);
	void h.session("/s/2026-12-11T00-00-00-000Z_x.jsonl".replace("2026-12-11T00-00-00-000Z_", ""), ["ta", "--session", "abc"]);
	void h.state("working");
	void h.state("working"); // deduped
	void h.state("blocked", "Allow: runs as root?");
	void h.state("idle");
	void h.release();
	await h.flush();
	srv.close();
	assert.deepEqual(got.map((g) => g.method), ["pane.report_agent_session", "pane.report_metadata", "pane.report_agent", "pane.report_agent", "pane.report_agent", "pane.release_agent"]);
	assert.deepEqual(got[1].params.tokens, { session: "x", session_file: "x.jsonl" });
	assert.deepEqual(got.slice(2, 5).map((g) => g.params.state), ["working", "blocked", "idle"]);
	assert.deepEqual(got[2].params.resume_argv, ["ta", "--session", "abc"]);
	assert.equal(got[2].params.agent_session_path, "/s/x.jsonl");
	assert.equal(got[3].params.message, "Allow: runs as root?");
	const seqs = got.map((g) => g.params.seq as number);
	assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, "increasing seq");
	assert.ok(got.every((g) => g.params.pane_id === "w9:p1" && g.params.agent === "tim-agent"));
});

test("herdr reporter: off outside herdr", () => {
	assert.equal(new HerdrReporter({}).enabled, false);
	assert.equal(new HerdrReporter({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/x", HERDR_PANE_ID: "p", TIM_AGENT_HERDR: "0" }).enabled, false);
});

test("activity line: tool + command/path, relative to cwd, short", async () => {
	const { activityOf } = await import("../src/run.ts");
	assert.equal(activityOf("bash", { command: "npm test -- --grep foo\nsecond line" }, "/p"), "bash npm test -- --grep foo");
	assert.equal(activityOf("edit", { path: "/p/src/x.ts" }, "/p"), "edit src/x.ts");
	assert.equal(activityOf("read", { path: "/Users/someone/notes.md" }, "/p"), "read ~/notes.md");
	assert.equal(activityOf("web_search", { query: "node 24 release" }), "web_search node 24 release");
	assert.equal(activityOf("todo", {}), "todo");
	assert.ok(activityOf("bash", { command: "x".repeat(200) }).length <= 66);
});
