// Pane ownership and single-writer rules under herdr:
// - a session pi has open in a herdr pane is refused (pi takes no lock file),
// - bash tool commands do not inherit HERDR_PANE_ID, so a program started by a
//   tool call cannot report into (and relabel) the agent's own pane.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piSessionsInHerdr } from "../src/herdr.ts";
import { Runtime } from "../src/run.ts";
import { makeTools, toolEnv } from "../src/tools.ts";

const posix = process.platform !== "win32";
let server: Server;
let sock = "";
let piPaths: string[] = [];

before(async () => {
	sock = join(mkdtempSync(join(tmpdir(), "ta-herdr-")), "h.sock");
	server = createServer((c) => {
		c.on("data", () => {
			const agents = piPaths.map((p, i) => ({ agent: "pi", pane_id: `w1:p${i + 1}`, agent_session: { value: p } }));
			c.write(`${JSON.stringify({ id: "x", result: { type: "agent_list", agents: [...agents, { agent: "tim-agent", pane_id: "w1:p9" }] } })}\n`);
		});
	});
	if (posix) await new Promise<void>((r) => server.listen(sock, r));
});
after(() => server.close());

function agentDir() {
	const dir = mkdtempSync(join(tmpdir(), "ta-pane-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "small", contextWindow: 10000 }] } } }));
	const sdir = join(dir, "sessions", "proj");
	mkdirSync(sdir, { recursive: true });
	const id = "01a2aaaa-1111-7222-8333-444455556666";
	const file = join(sdir, `2026-12-17T00-00-00-000Z_${id}.jsonl`);
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-17T00:00:00.000Z", cwd: dir })}\n`);
	return { dir, id, file };
}

test("herdr: lists the session files pi panes have open", { skip: !posix }, async () => {
	piPaths = ["/a/one.jsonl", "/b/two.jsonl"];
	const got = await piSessionsInHerdr({ HERDR_SOCKET_PATH: sock });
	assert.deepEqual(got, [
		{ path: "/a/one.jsonl", pane: "w1:p1" },
		{ path: "/b/two.jsonl", pane: "w1:p2" },
	]);
	assert.deepEqual(await piSessionsInHerdr({}), [], "no herdr: nothing");
	assert.deepEqual(await piSessionsInHerdr({ HERDR_SOCKET_PATH: join(tmpdir(), "no-such.sock") }, 300), [], "herdr down: nothing");
});

test("resume: a session open in another agent is refused; TIM_AGENT_FORCE overrides", { skip: !posix }, async () => {
	const { dir, id, file } = agentDir();
	const env = { ...process.env, TIM_AGENT_PI_DIR: dir, TIM_AGENT_HINDSIGHT: "0", TIM_AGENT_PLUGINS: "", HERDR_SOCKET_PATH: sock, HERDR_ENV: "", TIM_AGENT_FORCE: "" };
	piPaths = [file];
	await assert.rejects(Runtime.create({ cwd: dir, session: id.slice(0, 8), env }), /open in another agent \(herdr pane w1:p1\)/);
	piPaths = ["/elsewhere.jsonl"];
	const rt = await Runtime.create({ cwd: dir, session: id.slice(0, 8), env });
	assert.equal(rt.session.id, id);
	process.removeAllListeners("exit");
	writeFileSync(`${file}.lock`, "");
	piPaths = [file];
	const forced = await Runtime.create({ cwd: dir, session: id.slice(0, 8), env: { ...env, TIM_AGENT_FORCE: "1" } });
	assert.equal(forced.session.id, id);
});

test("tools: bash commands do not get the pane id (kept as HERDR_TOOL_PANE_ID)", { skip: !posix }, async () => {
	assert.deepEqual(toolEnv({ A: "1" }), { A: "1" });
	const e = toolEnv({ HERDR_PANE_ID: "w6V:p2", HERDR_ENV: "1" });
	assert.equal(e.HERDR_PANE_ID, undefined);
	assert.equal(e.HERDR_TOOL_PANE_ID, "w6V:p2");
	assert.equal(e.HERDR_ENV, "1");
	const saved = process.env.HERDR_PANE_ID;
	process.env.HERDR_PANE_ID = "w6V:p2";
	try {
		const bash = makeTools(process.cwd()).find((t) => t.name === "bash")!;
		const r: any = await bash.execute("x", { command: 'echo "pane=[${HERDR_PANE_ID:-none}] tool=[$HERDR_TOOL_PANE_ID]"' });
		assert.match(r.content[0].text, /pane=\[none\] tool=\[w6V:p2\]/);
	} finally {
		if (saved === undefined) delete process.env.HERDR_PANE_ID;
		else process.env.HERDR_PANE_ID = saved;
	}
});

test("the pane token is removed from the environment for children but kept for ta's own relaunch (/update)", async () => {
	const { TerminalReporter } = await import("../src/terminal.ts");
	const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: "tok-123", TSM: "/tmp/s.sock", TSM_PANE: "p7" };
	const out = { isTTY: false, write() { return true; } } as unknown as NodeJS.WriteStream;
	new TerminalReporter(out, env, "print");
	assert.equal(env.OSC7577_TOKEN, undefined, "children do not inherit it");
	assert.equal(TerminalReporter.paneToken(), "tok-123", "the relaunch can pass it on");
	// A second reporter in the same process (/new, /resume) keeps it.
	new TerminalReporter(out, env, "print");
	assert.equal(TerminalReporter.paneToken(), "tok-123");
});
