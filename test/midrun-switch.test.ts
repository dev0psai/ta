// A model or thinking-level switch made while a response is streaming reaches the next request
// of the same run (like pi): the user's Ctrl+P / Shift+Tab / /model / /thinking, or a plugin at
// turn_end / tool_result (refusal-fallback).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiExtensionHost } from "../src/pi-ext.ts";
import { Runtime } from "../src/run.ts";

let server: Server;
let requests: Array<{ model: string; effort?: string }> = [];
let n = 0;

before(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const body = JSON.parse(raw) as { model: string; reasoning_effort?: string; messages: unknown[] };
			requests.push({ model: body.model, effort: body.reasoning_effort });
			n++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			if (n === 1) {
				// First request: call the tool, so the run continues with a second request.
				chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } }] }, finish_reason: null }] });
				chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
				chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
			} else {
				chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] });
				chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
				chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
after(() => server.close());

test("a model + thinking switch made mid-run (plugin at tool_result) reaches the next request", async () => {
	const port = (server.address() as AddressInfo).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-midrun-"));
	const compat = { supportsDeveloperRole: false, supportsReasoningEffort: true };
	const model = (id: string) => ({ id, contextWindow: 100_000, maxTokens: 1000, reasoning: true });
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", compat, models: [model("small"), model("other")] } } }),
	);
	const work = mkdtempSync(join(tmpdir(), "ta-midrun-work-"));
	const env = { ...process.env, TA_AGENT_DIR: dir, TA_HINDSIGHT: "0", TA_PLUGINS: "" };
	const host = new PiExtensionHost({
		cwd: work,
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	const f = join(dir, "sw.mjs");
	writeFileSync(
		f,
		`export default function (pi) {
			let once = false;
			pi.on("tool_result", async () => {
				if (once) return;
				once = true;
				await pi.setModel({ provider: "litellm", id: "other" });
				pi.setThinkingLevel("high");
			});
		}`,
	);
	await host.load([f]);
	assert.equal(host.loaded.length, 1);
	const rt = new Runtime({ cwd: work, model: "small", thinking: "low", yes: true, env, plugins: host, log: () => {} });
	// What Runtime.create does for a session (the host's runtime view of this Runtime).
	Object.assign(host.rt, {
		setModel: async (m: { provider?: string; id: string }) => {
			rt.setModel(m.provider ? `${m.provider}/${m.id}` : m.id);
			return true;
		},
		setThinkingLevel: (level: string) => rt.setThinking(level),
		getThinkingLevel: () => String(rt.agent.state.thinkingLevel),
	});
	requests = [];
	n = 0;
	assert.equal(await rt.prompt("run it"), "done");
	assert.equal(requests.length, 2, JSON.stringify(requests));
	assert.equal(requests[0].model, "small");
	assert.equal(requests[0].effort, "low");
	assert.equal(requests[1].model, "other", "second request uses the model switched mid-run");
	assert.equal(requests[1].effort, "high", "second request uses the thinking level switched mid-run");
});
