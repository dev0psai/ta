// before_provider_headers: extensions add (or, with null, remove) HTTP headers on every provider
// request. ta passes them through pi-ai's `headers` option to the real request.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiExtensionHost } from "../src/pi-ext.ts";
import { Runtime } from "../src/run.ts";

let server: Server;
let lastHeaders: IncomingHttpHeaders = {};

before(async () => {
	server = createServer((req, res) => {
		lastHeaders = req.headers;
		req.on("data", () => {});
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
after(() => server.close());

test("before_provider_headers: a plugin's header reaches the HTTP request", async () => {
	const port = (server.address() as AddressInfo).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-hdr-"));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 100_000, maxTokens: 1000, reasoning: false }] } } }),
	);
	const work = mkdtempSync(join(tmpdir(), "ta-hdr-work-"));
	const env = { ...process.env, TA_AGENT_DIR: dir, TA_HINDSIGHT: "0", TA_PLUGINS: "" };
	const host = new PiExtensionHost({
		cwd: work,
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	await host.load(
		[(() => {
			const f = join(dir, "hdr.mjs");
			writeFileSync(
				f,
				`export default function (pi) {
					pi.on("before_provider_headers", (e) => {
						e.headers["x-ta-trace"] = "abc123";
						e.headers["x-remove-me"] = null;
					});
				}`,
			);
			return f;
		})()],
	);
	assert.equal(host.loaded.length, 1);
	const rt = new Runtime({ cwd: work, model: "small", yes: true, env, plugins: host, log: () => {} });
	host.attach?.(rt);
	const answer = await rt.prompt("ping");
	assert.equal(answer, "pong");
	assert.equal(lastHeaders["x-ta-trace"], "abc123", `headers: ${JSON.stringify(lastHeaders)}`);
	assert.equal(lastHeaders["x-remove-me"], undefined);
});

test("provider_stream_event: raw provider chunks reach a plugin, before normalization", async () => {
	const port = (server.address() as AddressInfo).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-psе-"));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 100_000, maxTokens: 1000, reasoning: false }] } } }),
	);
	const work = mkdtempSync(join(tmpdir(), "ta-pse-work-"));
	const env = { ...process.env, TA_AGENT_DIR: dir, TA_HINDSIGHT: "0", TA_PLUGINS: "" };
	const host = new PiExtensionHost({
		cwd: work,
		mode: "tui",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
	} as never);
	const seen: Array<{ provider: string; api: string; model: string; data: unknown }> = [];
	Object.assign(globalThis as object, { __streamEvents: seen });
	const f = join(dir, "sev.mjs");
	writeFileSync(
		f,
		`export default function (pi) {
			pi.on("provider_stream_event", (e) => {
				globalThis.__streamEvents.push({ provider: e.provider, api: e.api, model: e.model, data: e.data });
			});
		}`,
	);
	await host.load([f]);
	assert.equal(host.loaded.length, 1);
	const rt = new Runtime({ cwd: work, model: "small", yes: true, env, plugins: host, log: () => {} });
	assert.equal(await rt.prompt("ping"), "pong");
	assert.ok(seen.length > 0, "the plugin saw raw provider stream events");
	assert.equal(seen[0].provider, "litellm");
	assert.equal(seen[0].model, "small");
	assert.ok(typeof seen[0].api === "string");
});
