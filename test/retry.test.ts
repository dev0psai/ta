// Transient provider/transport failures are retried like pi's auto-retry:
// the failed reply is omitted (context_edit) and the run continues.
// Seen live: haproxy had every LiteLLM backend DOWN for a moment and the
// request died with "Connection error.: write ECONNRESET", ending the turn.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/run.ts";

let server: Server;
// What the next requests do: "drop" destroys the socket, "500" returns an
// error, "400" a non-retryable error, "ok" a normal answer.
let plan: Array<"drop" | "500" | "400" | "ok"> = [];
let calls = 0;

before(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			calls++;
			const step = plan.shift() ?? "ok";
			if (step === "drop") return req.socket.destroy();
			if (step === "500" || step === "400") {
				res.writeHead(Number(step), { "content-type": "application/json" });
				return res.end(JSON.stringify({ error: { message: step === "500" ? "internal server error" : "bad request: unknown field", type: "x" } }));
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-retry-"));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 100_000, maxTokens: 1000, reasoning: false }] } } }),
	);
	process.env.TIM_AGENT_PI_DIR = dir;
	process.env.TIM_AGENT_HINDSIGHT = "0";
	process.env.TIM_AGENT_PLUGINS = "";
});

after(() => server.close());

function make(retries: Array<{ attempt: number }>) {
	const work = mkdtempSync(join(tmpdir(), "ta-retry-work-"));
	return new Runtime({ cwd: work, model: "small", yes: true, env: process.env, onRetry: (e) => retries.push(e) });
}
const entries = (p: string) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("retry: a dropped connection is retried and the turn succeeds", async () => {
	plan = ["drop", "ok"];
	calls = 0;
	const retries: Array<{ attempt: number }> = [];
	const rt = make(retries);
	const answer = await rt.prompt("ping");
	assert.equal(answer, "pong");
	assert.equal(calls, 2);
	assert.equal(retries.length, 1);
	// The failed reply is on disk but omitted from context, as pi does.
	const es = entries(rt.session.path);
	const failed = es.find((e) => e.type === "message" && e.message.stopReason === "error");
	assert.ok(failed, "failed reply persisted");
	assert.ok(es.some((e) => e.type === "context_edit" && e.targetId === failed.id && e.replacement === null));
	assert.ok(!rt.agent.state.messages.some((m) => (m as { stopReason?: string }).stopReason === "error"));
});

test("retry: a 500 is retried", async () => {
	plan = ["500", "ok"];
	calls = 0;
	const retries: Array<{ attempt: number }> = [];
	assert.equal(await make(retries).prompt("ping"), "pong");
	assert.equal(retries.length, 1);
});

test("retry: a non-retryable 400 is not retried", async () => {
	plan = ["400", "ok"];
	calls = 0;
	const retries: Array<{ attempt: number }> = [];
	await make(retries).prompt("ping");
	assert.equal(calls, 1);
	assert.equal(retries.length, 0);
	plan = [];
});

test("retry: gives up after TIM_AGENT_RETRIES attempts", async () => {
	process.env.TIM_AGENT_RETRIES = "1";
	try {
		plan = ["drop", "drop", "ok"];
		calls = 0;
		const retries: Array<{ attempt: number }> = [];
		const rt = make(retries);
		await rt.prompt("ping");
		assert.equal(calls, 2);
		assert.equal(retries.length, 1);
		assert.equal((rt.agent.state.messages.at(-1) as { stopReason?: string }).stopReason, "error");
	} finally {
		delete process.env.TIM_AGENT_RETRIES;
		plan = [];
	}
});

test("retry: Esc during the backoff stops without another request", async () => {
	plan = ["drop", "ok"];
	calls = 0;
	const retries: Array<{ attempt: number }> = [];
	const rt = make(retries);
	const p = rt.prompt("ping");
	while (!retries.length) await new Promise((r) => setTimeout(r, 20));
	const t = Date.now();
	rt.abort();
	await p;
	assert.ok(Date.now() - t < 500, "abort ends the wait at once");
	assert.equal(calls, 1);
	plan = [];
});
