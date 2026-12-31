// pi's models.json fields (docs/models-configuration.md), field by field: what ta sends.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Runtime } from "../src/run.ts";

/** A fake OpenAI-compatible server that records each request (path, headers, body). */
async function fakeServer() {
	const seen: Array<{ url: string; headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			seen.push({ url: req.url ?? "", headers: req.headers as Record<string, unknown>, body: raw ? JSON.parse(raw) : {} });
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => server.close() };
}

async function run(models: object, model: string, env: Record<string, string> = {}, thinking?: string) {
	const dir = mkdtempSync(join(tmpdir(), "ta-mcfg-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify(models));
	const rt = await Runtime.create({ cwd: dir, model, thinking, noSession: true, noMcp: true, yes: true, env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: env.TA_BUILTIN_PROVIDERS ?? "", PI_OFFLINE: "1", ...env } as NodeJS.ProcessEnv, log: () => {} });
	await rt.prompt("hi");
	return rt;
}

test("headers and apiKey resolve $NAME / ${NAME}; authHeader; model headers; samplingParams; per-model baseUrl", async () => {
	const a = await fakeServer();
	const b = await fakeServer();
	try {
		process.env.TA_TEST_HDR = "from-env";
		process.env.TA_TEST_KEY = "sk-env";
		await run(
			{
				providers: {
					p: {
						baseUrl: a.url,
						api: "openai-completions",
						apiKey: "${TA_TEST_KEY}",
						authHeader: true,
						headers: { "x-team": "$TA_TEST_HDR", "x-lit": "plain" },
						models: [
							{ id: "m1", reasoning: false, headers: { "x-model": "m1" }, samplingParams: { temperature: 0.3, top_k: 7 } },
							{ id: "m2", reasoning: false, baseUrl: b.url },
						],
					},
				},
			},
			"m1",
		);
		const r = a.seen.at(-1)!;
		assert.equal(r.headers["x-team"], "from-env");
		assert.equal(r.headers["x-lit"], "plain");
		assert.equal(r.headers["x-model"], "m1");
		assert.equal(r.headers.authorization, "Bearer sk-env");
		assert.equal(r.body.temperature, 0.3);
		assert.equal(r.body.top_k, 7);
		await run({ providers: { p: { baseUrl: a.url, api: "openai-completions", apiKey: "k", models: [{ id: "m2", reasoning: false, baseUrl: b.url }] } } }, "m2");
		assert.equal(b.seen.length, 1, "a model's own baseUrl wins over the provider's");
	} finally {
		delete process.env.TA_TEST_HDR;
		delete process.env.TA_TEST_KEY;
		a.close();
		b.close();
	}
});

test("modelOverrides change listed models' metadata; unknown ids are ignored", async () => {
	const { applyModelOverrides } = await import("../src/config.ts");
	const p = applyModelOverrides({ baseUrl: "x", models: [{ id: "a", contextWindow: 1000 }, { id: "b" }], modelOverrides: { a: { contextWindow: 5000, name: "A!" }, zzz: { name: "gone" } } } as never);
	assert.deepEqual(p.models.map((m) => [m.id, m.contextWindow, m.name]), [["a", 5000, "A!"], ["b", undefined, undefined]]);
});

test("a built-in provider: key from its environment variable (no sign-in), and a models.json entry routes it through a proxy", async () => {
	const proxy = await fakeServer();
	try {
		const rt = await run(
			{ providers: { openrouter: { baseUrl: proxy.url, headers: { "x-proxy": "yes" }, modelOverrides: { "moonshotai/kimi-k2.7-code": { name: "Kimi via proxy" } } } } },
			"openrouter/moonshotai/kimi-k2.7-code",
			{ OPENROUTER_API_KEY: "sk-or-env", TA_BUILTIN_PROVIDERS: "1" },
		);
		assert.equal(rt.modelId, "openrouter/moonshotai/kimi-k2.7-code");
		const r = proxy.seen.at(-1)!;
		assert.ok(r, "request went to the proxy baseUrl");
		assert.equal(r.headers.authorization, "Bearer sk-or-env");
		assert.equal(r.headers["x-proxy"], "yes");
		assert.equal((rt.agent.state.model as { name?: string }).name, "Kimi via proxy");
	} finally {
		proxy.close();
	}
});

test("-m with a provider that is not set up: a clear error naming it and how to add it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-mcfg-"));
	await assert.rejects(
		Runtime.create({ cwd: dir, model: "openrouter/x", noSession: true, noMcp: true, env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1" } as NodeJS.ProcessEnv, log: () => {} }),
		/provider openrouter is not configured.*OPENROUTER_API_KEY/,
	);
});
