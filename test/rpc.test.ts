// --mode rpc end to end: the child ta, a fake model, commands on stdin, records on stdout.
// Every command pi 1.10 documents (docs/rpc-commands.md) is sent at least once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RPC_COMMANDS } from "../src/rpc.ts";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("rpc: pi's commands all work (end to end)", { timeout: 60_000 }, async () => {
	// Fake model: "run echo" -> a bash tool call, then the tool result echoed; else a short answer.
	let calls = 0;
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const body = raw ? JSON.parse(raw) : {};
			const last = body.messages?.at(-1);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const c = (o: unknown) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", ...(o as object) })}\n\n`);
			if (last?.role === "user" && String(JSON.stringify(last.content)).includes("run echo")) {
				c({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo rpc-check" }) } }] }, finish_reason: null }] });
				c({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
			} else {
				c({ choices: [{ index: 0, delta: { role: "assistant", content: last?.role === "tool" ? "it printed rpc-check" : "ok" }, finish_reason: null }] });
				c({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } });
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

	const dir = mkdtempSync(join(tmpdir(), "ta-rpc-"));
	const work = join(dir, "work");
	mkdirSync(work);
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: url, api: "openai-completions", apiKey: "x", models: [{ id: "fake", reasoning: true }, { id: "fake2", reasoning: true }] } } }));

	const child = spawn(process.execPath, [CLI, "--mode", "rpc"], {
		cwd: work,
		env: { HOME: process.env.HOME, PATH: process.env.PATH, TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1", TA_SKIP_VERSION_CHECK: "1", TA_UPDATE_CHECK: "0" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let err = "";
	child.stderr.on("data", (d) => (err += d));
	const recs: Array<Record<string, unknown>> = [];
	const waiters: Array<() => void> = [];
	child.stdout.on("data", (d) => {
		for (const l of d.toString().split("\n")) if (l.trim()) {
			recs.push(JSON.parse(l));
			waiters.splice(0).forEach((w) => w());
		}
	});
	const waitFor = async (f: (r: Record<string, unknown>) => boolean, ms = 20_000) => {
		const t0 = Date.now();
		for (;;) {
			const hit = recs.find(f);
			if (hit) return hit;
			if (Date.now() - t0 > ms) throw new Error(`timeout waiting for record; got:\n${recs.slice(-6).map((r) => JSON.stringify(r).slice(0, 160)).join("\n")}\nstderr: ${err.slice(-400)}`);
			await new Promise<void>((r) => waiters.push(r));
		}
	};
	let n = 0;
	const cmd = async (type: string, extra: Record<string, unknown> = {}) => {
		const id = `r${++n}`;
		child.stdin.write(`${JSON.stringify({ id, type, ...extra })}\n`);
		const r = await waitFor((x) => x.type === "response" && x.id === id);
		assert.equal(r.success, true, `${type}: ${String(r.error)}`);
		return r.data as Record<string, unknown>;
	};
	// agent_settled after the most recent prompt (each prompt settles once).
	let seenSettled = 0;
	const settled = async () => {
		const want = ++seenSettled;
		await waitFor(() => recs.filter((x) => x.type === "agent_settled").length >= want);
	};

	try {
		// State.
		const st = await cmd("get_state");
		assert.equal(st.isStreaming, false);
		assert.equal(typeof st.sessionFile, "string");
		assert.equal(st.autoCompactionEnabled, true);
		const models = (await cmd("get_available_models")).models as Array<{ id: string }>;
		assert.ok(models.some((m) => m.id === "fake2"));
		// Run with a tool call.
		await cmd("prompt", { message: "please run echo rpc-check" });
		await waitFor((x) => x.type === "tool_execution_end");
		await settled();
		assert.equal(await cmd("get_last_assistant_text").then((d) => d.text), "it printed rpc-check");
		const entries0 = (await cmd("get_entries")).entries as Array<{ id: string }>;
		assert.ok(entries0.length >= 4, "user, assistant, tool result, assistant entries");
		const st2 = await cmd("get_state");
		assert.equal(st2.isStreaming, false);
		// Model, thinking, queue modes.
		await cmd("set_model", { provider: "litellm", modelId: "fake2" });
		assert.equal((await cmd("get_state")).model && ((await cmd("get_state")).model as { id: string }).id, "fake2");
		// A set_model without a model id is refused and changes nothing.
		child.stdin.write(`${JSON.stringify({ id: "bad", type: "set_model", provider: "litellm" })}\n`);
		const bad = await waitFor((x) => x.type === "response" && x.id === "bad");
		assert.equal(bad.success, false);
		assert.equal(((await cmd("get_state")).model as { id: string }).id, "fake2");
		await cmd("cycle_model");
		await cmd("get_available_thinking_levels");
		await cmd("set_thinking_level", { level: "low" });
		await cmd("cycle_thinking_level");
		await cmd("set_steering_mode", { mode: "all" });
		await cmd("set_follow_up_mode", { mode: "one-at-a-time" });
		// Session identity.
		await cmd("set_session_name", { name: "rpc test" });
		await cmd("get_session_stats");
		// A second turn.
		await cmd("prompt", { message: "second turn" });
		await settled();
		await cmd("prompt", { message: "third turn" });
		await cmd("steer", { message: "steered" });
		await cmd("follow_up", { message: "followed up" });
		await cmd("clear_queue");
		await cmd("abort");
		await settled();
		// The run may have finished before abort: let any queued follow-up settle too.
		await new Promise((r) => setTimeout(r, 300));
		seenSettled = recs.filter((x) => x.type === "agent_settled").length;
		// Entries cursor.
		const e1 = (await cmd("get_entries", { since: entries0.at(-1)!.id })).entries as unknown[];
		assert.ok(e1.length >= 1, "entries after the cursor");
		// Tree, fork list, bash.
		const tree = (await cmd("get_tree")).tree as unknown[];
		assert.ok(tree.length >= 1 && typeof (tree[0] as { children: unknown[] }).children === "object");
		const forks = (await cmd("get_fork_messages")).messages as Array<{ entryId: string; text: string }>;
		assert.ok(forks.length >= 2 && forks.some((f) => f.text.includes("second turn")));
		assert.match(String((await cmd("bash", { command: "echo hi-from-bash" })).output), /hi-from-bash/);
		// Compaction and retry switches.
		await cmd("set_auto_compaction", { enabled: false });
		assert.equal((await cmd("get_state")).autoCompactionEnabled, false);
		await cmd("set_auto_compaction", { enabled: true });
		await cmd("set_auto_retry", { enabled: false });
		await cmd("set_auto_retry", { enabled: true });
		await cmd("abort_retry");
		await cmd("abort_bash");
		await cmd("get_commands");
		const html = join(dir, "s.html");
		await cmd("export_html", { outputPath: html });
		// Clone, fork, switch back.
		const first = String(st.sessionFile);
		await cmd("clone");
		const cloned = String((await cmd("get_state")).sessionFile);
		assert.notEqual(cloned, first);
		await cmd("fork", { entryId: forks.at(-1)!.entryId });
		const forked = String((await cmd("get_state")).sessionFile);
		assert.notEqual(forked, cloned);
		await cmd("switch_session", { sessionPath: first });
		assert.equal((await cmd("get_state")).sessionFile, first);
		// New session, then a last prompt in it.
		await cmd("new_session");
		assert.notEqual((await cmd("get_state")).sessionFile, first);
		await cmd("prompt", { message: "in the new session" });
		await settled();
		const msgs = (await cmd("get_messages")).messages as unknown[];
		assert.equal(msgs.filter((m) => (m as { role: string }).role === "user").length, 1, "the new session has only its own prompt");
		assert.deepEqual([...RPC_COMMANDS].sort(), [...new Set(RPC_COMMANDS)].sort());
	} finally {
		child.stdin.end();
		await new Promise<void>((r) => {
			const t = setTimeout(() => {
				child.kill();
				r();
			}, 5000);
			child.on("exit", () => (clearTimeout(t), r()));
		});
		server.close();
	}
});
