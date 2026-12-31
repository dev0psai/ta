// A prompt that starts with a file path (dragged into the terminal) is a prompt, not "/command",
// and an image path in it is attached like @file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandAttachments, leadingPath } from "../src/attach.ts";

// 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// Unix only: a Windows path never starts with "/" (no clash with slash commands), and "\\" is its
// separator, not an escape.
const unix = process.platform !== "win32";

test("leadingPath: an existing file at the start is a path; commands and missing paths are not", { skip: !unix }, () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-path-"));
	const img = join(dir, "photo_2026-12-30_21-12-00.jpg");
	writeFileSync(img, PNG);
	const spaced = join(dir, "My Photo.png");
	writeFileSync(spaced, PNG);
	assert.equal(leadingPath(`${img} what is on this photo?`, dir), img);
	assert.equal(leadingPath(`${spaced.replace(/ /g, "\\ ")} describe it`, dir), spaced, "backslash-escaped spaces (macOS drag and drop)");
	assert.equal(leadingPath(`'${spaced}' describe it`, dir), spaced, "quoted path");
	assert.equal(leadingPath(`${dir} list it`, dir), dir, "a folder counts too");
	assert.equal(leadingPath("/model main", dir), undefined, "a command stays a command");
	assert.equal(leadingPath("/nonexistent/file.jpg hi", dir), undefined);
});

test("expandAttachments: a bare image path is attached as an image", { skip: !unix }, () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-path-"));
	const img = join(dir, "My Photo.png");
	writeFileSync(img, PNG);
	const r = expandAttachments(`${img.replace(/ /g, "\\ ")} what is this?`, dir);
	assert.equal(r.images.length, 1);
	assert.equal(r.images[0].mimeType, "image/png");
	assert.deepEqual(r.files, [img]);
	const none = expandAttachments("/model main", dir);
	assert.equal(none.images.length, 0);
});

test("a text-only model gets no image (and says so) instead of the model hunting for the file", async () => {
	const { createServer } = await import("node:http");
	const { Runtime } = await import("../src/run.ts");
	let seen: unknown;
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			seen = JSON.parse(raw);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "I cannot see images" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-noimg-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "text-only", input: ["text"], contextWindow: 9000, maxTokens: 100, reasoning: false }] } } }));
	const notices: string[] = [];
	try {
		const rt = new Runtime({ cwd: dir, model: "text-only", yes: true, env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "" } as NodeJS.ProcessEnv, onNotice: (m) => notices.push(m), log: () => {} });
		await rt.prompt("what color?", [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]);
		const sent = JSON.stringify(seen);
		assert.ok(!sent.includes("image_url"), "no image part sent to a text-only model");
		assert.match(sent, /cannot see images/);
		assert.match(notices.join("\n"), /does not take images/);
	} finally {
		server.close();
	}
});

test("thinking off on a model that cannot turn it off sends its lowest level instead", async () => {
	const { createServer } = await import("node:http");
	const { Runtime } = await import("../src/run.ts");
	let seen: Record<string, unknown> = {};
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			seen = JSON.parse(raw);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-mustthink-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "must-think", reasoning: true, thinkingLevelMap: { off: null, minimal: null }, contextWindow: 9000, maxTokens: 100 }] } } }));
	const old = process.stderr.write;
	try {
		process.stderr.write = (() => true) as never;
		const rt = new Runtime({ cwd: dir, model: "must-think", thinking: "off", yes: true, env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "" } as NodeJS.ProcessEnv, log: () => {} });
		assert.deepEqual(rt.thinkingLevels().slice(0, 1), ["low"]);
		await rt.prompt("hi");
		assert.equal(seen.reasoning_effort, "low");
	} finally {
		process.stderr.write = old;
		server.close();
	}
});

test("a picture without text: the message is just the image (no empty text block)", async () => {
	const { createServer } = await import("node:http");
	const { Runtime } = await import("../src/run.ts");
	let seen: { messages?: Array<{ role: string; content: unknown }> } = {};
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			seen = JSON.parse(raw);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "a red square" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const dir = mkdtempSync(join(tmpdir(), "ta-imgonly-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "vision", input: ["text", "image"], reasoning: false }] } } }));
	try {
		const rt = new Runtime({ cwd: dir, model: "vision", yes: true, env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "" } as NodeJS.ProcessEnv, log: () => {} });
		assert.equal(await rt.prompt("", [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]), "a red square");
		const user = seen.messages!.filter((m) => m.role === "user").at(-1)!;
		assert.ok(Array.isArray(user.content));
		assert.deepEqual((user.content as Array<{ type: string }>).map((c) => c.type), ["image_url"]);
	} finally {
		server.close();
	}
});
