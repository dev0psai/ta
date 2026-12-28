import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { buildRegistry, thinkingUnexpressed, toModel } from "../src/model.ts";

/** The real request body pi-ai sends for a model at a thinking level (local fake server). */
async function payloadFor(compat: Record<string, unknown>, level: string | undefined): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> = {};
	const srv = createServer((req, res) => {
		let b = "";
		req.on("data", (d) => (b += d));
		req.on("end", () => {
			body = JSON.parse(b);
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
		});
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
	const port = (srv.address() as { port: number }).port;
	try {
		const p = { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", compat, models: [{ id: "m", reasoning: true }] };
		const reg = buildRegistry({ providers: { self: p as never }, skipped: [] }, () => "k");
		const model = toModel(p as never, { id: "m", reasoning: true } as never, "self");
		const s = reg.streamSimple(model as never, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { reasoning: level } as never);
		for await (const _ of s as AsyncIterable<unknown>) {
		}
	} finally {
		srv.close();
	}
	return body;
}

const thinkingFields = (b: Record<string, unknown>) => Object.keys(b).filter((k) => /reasoning|thinking|chat_template_kwargs/.test(k));

test("self-hosted reasoning model with supportsReasoningEffort:false and no thinkingFormat: no level is sent (the bug), and ta flags it", async () => {
	const compat = { supportsReasoningEffort: false };
	assert.deepEqual(thinkingFields(await payloadFor(compat, undefined)), [], "off: nothing sent");
	assert.deepEqual(thinkingFields(await payloadFor(compat, "high")), [], "high: nothing sent either");
	assert.match(thinkingUnexpressed({ api: "openai-completions", reasoning: true, compat }) ?? "", /thinkingFormat/);
});

test("thinkingFormat qwen sends enable_thinking for off and high; ta does not flag it", async () => {
	const compat = { supportsReasoningEffort: false, thinkingFormat: "qwen" };
	assert.equal((await payloadFor(compat, undefined)).enable_thinking, false);
	assert.equal((await payloadFor(compat, "high")).enable_thinking, true);
	assert.equal(thinkingUnexpressed({ api: "openai-completions", reasoning: true, compat }), undefined);
});

test("not flagged: reasoning_effort allowed, non-reasoning models, other APIs", () => {
	assert.equal(thinkingUnexpressed({ api: "openai-completions", reasoning: true, compat: {} }), undefined);
	assert.equal(thinkingUnexpressed({ api: "openai-completions", reasoning: false, compat: { supportsReasoningEffort: false } }), undefined);
	assert.equal(thinkingUnexpressed({ api: "anthropic-messages", reasoning: true, compat: { supportsReasoningEffort: false } }), undefined);
	assert.match(thinkingUnexpressed({ api: "openai-completions", reasoning: true, compat: { supportsReasoningEffort: false, thinkingFormat: "openai" } }) ?? "", /not|thinkingFormat/);
});
