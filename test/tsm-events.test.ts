// TsmEvents: the structured-event channel to tsm (phone app), against a fake tsm socket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TsmEvents, phoneRecord } from "../src/tsm-events.ts";

const posix = process.platform !== "win32";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeTsm(sock: string, token: string) {
	const got: Array<Record<string, unknown>> = [];
	let conn: Socket | undefined;
	let attaches = 0;
	const server = createServer((c) => {
		let buf = "";
		c.on("data", (d) => {
			buf += d.toString();
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const m = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
				buf = buf.slice(nl + 1);
				if (m.method === "tsm.agent.attach") {
					attaches++;
					if (m.params.token !== token) c.write(`${JSON.stringify({ id: m.id, error: { message: "bad token" } })}\n`);
					else {
						conn = c;
						c.write(`${JSON.stringify({ id: m.id, result: { type: "agent_attached" } })}\n`);
					}
				} else got.push(m);
			}
		});
	});
	return {
		got,
		server,
		attaches: () => attaches,
		send: (o: unknown) => conn?.write(`${JSON.stringify(o)}\n`),
		drop: () => conn?.destroy(),
		listen: () => new Promise<void>((r) => server.listen(sock, r)),
	};
}

test("TsmEvents: off without tsm env", () => {
	assert.equal(new TsmEvents({}).enabled, false);
	assert.equal(new TsmEvents({ TSM: "/x", TSM_PANE: "p1", OSC7577_TOKEN: "t", TA_TSM_EVENTS: "0" }).enabled, false);
});

test("TsmEvents: hello + events in order, commands answered, reconnect resends hello", { skip: !posix }, async () => {
	const sock = join(mkdtempSync(join(tmpdir(), "ta-tsmev-")), "s.sock");
	const f = fakeTsm(sock, "tok");
	await f.listen();
	const ev = new TsmEvents({ TSM: sock, TSM_PANE: "p1", OSC7577_TOKEN: "tok" });
	const cmds: string[] = [];
	ev.onCommand = async (c) => {
		if (c.type === "abort") throw new Error("nothing running");
		cmds.push(`${c.type}:${c.message}`);
	};
	ev.session({ sessionId: "s1", sessionPath: "/x/s1.jsonl", cwd: "/w" });
	ev.event({ type: "agent_start" } as never);
	// per-token thinking is dropped, text deltas pass
	ev.event({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } } as never);
	ev.event({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "hi" } } as never);
	ev.event({ type: "agent_end", messages: [{ role: "assistant", content: "x".repeat(100000) }] } as never);
	for (let i = 0; i < 40 && f.got.length < 4; i++) await sleep(50);
	assert.deepEqual(f.got.map((m) => (m.type === "event" ? (m.event as { type: string }).type : m.type)), ["hello", "agent_start", "message_update", "agent_end"]);
	assert.equal(JSON.stringify(f.got[3]).length < 200, true, "agent_end does not resend the run's messages");

	f.send({ type: "command", id: "7", command: { type: "prompt", message: "hello" } });
	f.send({ type: "command", id: "8", command: { type: "abort" } });
	for (let i = 0; i < 40 && f.got.filter((m) => m.type === "command_result").length < 2; i++) await sleep(50);
	assert.deepEqual(cmds, ["prompt:hello"]);
	const res = f.got.filter((m) => m.type === "command_result");
	assert.deepEqual(res.map((r) => [r.id, r.ok]), [["7", true], ["8", false]]);
	assert.equal(res[1]!.error, "nothing running");

	// tsm restarts (connection drops): events are queued and hello resent on reconnect.
	f.got.length = 0;
	f.drop();
	await sleep(50);
	ev.event({ type: "turn_start" } as never);
	for (let i = 0; i < 60 && f.got.length < 2; i++) await sleep(50);
	assert.deepEqual(f.got.map((m) => (m.type === "event" ? (m.event as { type: string }).type : m.type)), ["hello", "turn_start"]);
	assert.equal(f.attaches(), 2);
	ev.close();
	f.server.close();
});

test("TsmEvents: a wrong token stops trying (no reconnect loop)", { skip: !posix }, async () => {
	const sock = join(mkdtempSync(join(tmpdir(), "ta-tsmev-")), "s.sock");
	const f = fakeTsm(sock, "right");
	await f.listen();
	const ev = new TsmEvents({ TSM: sock, TSM_PANE: "p1", OSC7577_TOKEN: "wrong" });
	await sleep(1500);
	assert.equal(f.attaches(), 1);
	ev.close();
	f.server.close();
});

test("phoneRecord: big tool output trimmed, image data left out", () => {
	const r = phoneRecord({ type: "tool_execution_end", toolCallId: "1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "y".repeat(50000) }, { type: "image", data: "A".repeat(10000), mimeType: "image/png" }] } } as never)!;
	const s = JSON.stringify(r);
	assert.ok(s.length < 20000, `${s.length}`);
	assert.match(s, /more characters/);
	assert.match(s, /"omitted":10000/);
});

test("TsmEvents: a command's answer comes back as command_result.result", { skip: !posix }, async () => {
	const sock = join(mkdtempSync(join(tmpdir(), "ta-tsmev-r-")), "s.sock");
	const f = fakeTsm(sock, "tok");
	await f.listen();
	const ev = new TsmEvents({ TSM: sock, TSM_PANE: "p1", OSC7577_TOKEN: "tok" });
	ev.onCommand = async (c) => (c.type === "get_state" ? { model: "main", running: false } : c.type === "set_name" ? undefined : Promise.reject(new Error("nope")));
	for (let i = 0; i < 50 && f.attaches() === 0; i++) await sleep(20);
	await sleep(50);
	f.send({ type: "command", id: "a", command: { type: "get_state" } });
	f.send({ type: "command", id: "b", command: { type: "set_name", name: "x" } });
	f.send({ type: "command", id: "c", command: { type: "other" } });
	for (let i = 0; i < 50 && f.got.filter((m) => m.type === "command_result").length < 3; i++) await sleep(20);
	const res = Object.fromEntries(f.got.filter((m) => m.type === "command_result").map((m) => [m.id, m]));
	assert.deepEqual(res.a, { type: "command_result", id: "a", ok: true, result: { model: "main", running: false } });
	assert.deepEqual(res.b, { type: "command_result", id: "b", ok: true });
	assert.deepEqual(res.c, { type: "command_result", id: "c", ok: false, error: "nope" });
	ev.close();
	f.server.close();
});
