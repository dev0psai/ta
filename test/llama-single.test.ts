// llama.cpp: a router (`llama serve`, models with a status) and a single `llama-server` (no status
// field) both work as the llama.cpp provider. 0.9.16 crashed on the second: "reading 'value'".
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { llamaModels, llamaProvider } from "../src/llama.ts";

let server: Server;
let body = "";
before(async () => {
	server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(body);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
after(() => server.close());

test("a single llama-server (no status) lists its model as loaded", async () => {
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	body = JSON.stringify({ models: [{ name: "qwen4", model: "qwen4" }], object: "list", data: [{ id: "qwen4", object: "model", owned_by: "llamacpp" }] });
	assert.deepEqual(await llamaModels({ url }), [{ id: "qwen4", status: { value: "loaded" } }]);
	const p = await llamaProvider({ LLAMA_BASE_URL: url } as NodeJS.ProcessEnv);
	assert.equal(p?.models[0].id, "qwen4");
	assert.equal(p?.models[0].name, "qwen4", "loaded: no status suffix");
});

test("a router keeps each model's status (loaded / sleeping)", async () => {
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	body = JSON.stringify({ data: [{ id: "a", status: { value: "loaded" } }, { id: "b", status: { value: "sleeping" } }] });
	const ms = await llamaModels({ url });
	assert.deepEqual(ms.map((m) => `${m.id}:${m.status.value}`), ["a:loaded", "b:sleeping"]);
	const p = await llamaProvider({ LLAMA_BASE_URL: url } as NodeJS.ProcessEnv);
	assert.equal(p?.models[1].name, "b (sleeping)");
});
