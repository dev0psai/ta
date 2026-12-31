// pi's MCP tool exposure and tool_search: codemode / deferred / direct / hidden, toolExposure
// patterns, auto-enabling codemode or tool_search, the mcp_servers and codemode prompt sections.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { declarableSchema, mcpToolExposure } from "../src/mcp.ts";
import { Runtime } from "../src/run.ts";

const SERVER = (name: string) => `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const tools = [
  { name: "add-two", description: "adds two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
  { name: "weather_lookup", description: "looks up the weather for a city", inputSchema: { type: "object", properties: { city: { type: "string" } } } },
  { name: "issue_create", description: "creates a tracker issue", inputSchema: { type: "object", properties: { title: { type: "string" } } } },
];
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "${name}", version: "1" }, instructions: "Demo server for tests.\\nMore." } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "called " + m.params.name }] } });
});`;

async function fakeModel() {
	const seen: Array<Record<string, unknown>> = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const body = raw ? JSON.parse(raw) : {};
			seen.push(body);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const c = (o: unknown) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", ...(o as object) })}\n\n`);
			c({ choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
			c({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => server.close() };
}

async function setup(mcp: object, top: object = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ta-mcpx-"));
	const cwd = join(dir, "proj");
	mkdirSync(cwd);
	const srv = join(dir, "srv.mjs");
	writeFileSync(srv, SERVER("demo"));
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ ...top, mcpServers: { demo: { command: process.execPath, args: [srv], ...(mcp as object) } } }));
	const model = await fakeModel();
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: model.url, api: "openai-completions", apiKey: "x", models: [{ id: "fake", reasoning: false }] } } }));
	const env = { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1" } as NodeJS.ProcessEnv;
	const rt = await Runtime.create({ cwd, noSession: true, env, log: () => {} });
	await (rt as unknown as { mcp: { connectAll(): Promise<void> } }).mcp.connectAll();
	return { rt, model, dir, cwd, env };
}
const names = (rt: Runtime) => rt.agent.state.tools.map((t) => t.name).filter((n) => !n.startsWith("web_")).sort();
const promptOf = (body: Record<string, unknown>) => (body.messages as Array<{ role: string; content?: unknown }>).filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

test("mcpToolExposure: server default, exact name, first matching pattern; codemode-deferred alias", () => {
	assert.equal(mcpToolExposure({}, "x"), "codemode", "pi's default: reachable from codemode scripts only");
	assert.equal(mcpToolExposure({ exposure: "direct" }, "x"), "direct");
	assert.equal(mcpToolExposure({ exposure: "deferred", toolExposure: { x: "hidden", "x*": "direct" } }, "x"), "hidden", "exact name wins");
	assert.equal(mcpToolExposure({ toolExposure: { "a*": "deferred", "*b": "direct" } }, "ab"), "deferred", "first pattern wins");
	assert.equal(mcpToolExposure({ toolExposure: { "*": "direct" } }, "zzz"), "direct");
	assert.ok(declarableSchema({ properties: { "ok_1.a-b": {} } }) && !declarableSchema({ properties: { "$bad": {} } }));
});

test("codemode exposure (default): tools not declared, codemode auto-enabled, prompt lists the server and script tools", { timeout: 30_000 }, async () => {
	const { rt, model } = await setup({});
	try {
		assert.deepEqual(names(rt), ["bash", "codemode", "edit", "read", "write"], "MCP tools are not declared; codemode is on");
		await rt.prompt("hi");
		const p = promptOf(model.seen.at(-1)!);
		assert.match(p, /MCP servers whose tools are not declared to you\. Call the tools of `codemode` servers from codemode scripts\./);
		assert.match(p, /- mcp__demo \(codemode\): Demo server for tests\./);
		assert.match(p, /Namespaces of tools scripts can call[^\n]*\n- mcp__demo: Demo server for tests\./, "codemode section lists the namespace");
		assert.doesNotMatch(p, /mcp__demo__weather_lookup/, "inlineBudget 0 (default): no declarations");
		assert.ok((model.seen.at(-1)!.tools as Array<{ function: { name: string } }>).every((t) => !t.function.name.startsWith("mcp__")), "not declared to the model");
	} finally {
		model.close();
		await rt.close();
	}
});

test("codemode.inlineBudget adds script declarations to the codemode section", { timeout: 30_000 }, async () => {
	const { rt, model, dir } = await setup({});
	try {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ codemode: { inlineBudget: 4000 } }));
		await rt.prompt("hi");
		assert.match(promptOf(model.seen.at(-1)!), /declare const tools: \{ mcp__demo__weather_lookup\(args: \{ city\?: string; \}\)/);
	} finally {
		model.close();
		await rt.close();
	}
});

test("deferred exposure: tool_search auto-enabled, loads matches for the next call, survives a rebuild of the runtime", { timeout: 30_000 }, async () => {
	const { rt, model, dir, cwd, env } = await setup({ exposure: "deferred" });
	try {
		assert.deepEqual(names(rt), ["bash", "edit", "read", "tool_search", "write"]);
		await rt.prompt("hi");
		assert.match(promptOf(model.seen.at(-1)!), /- mcp__demo \(tool_search\): Demo server for tests\./);
		assert.doesNotMatch(promptOf(model.seen.at(-1)!), /weather_lookup/, "deferred tools are not listed in the codemode section");
		const ts = rt.agent.state.tools.find((t) => t.name === "tool_search")!;
		const r = (await ts.execute("t", { query: "weather for a city", limit: 1 } as never, undefined as never, undefined as never)) as { content: Array<{ text: string }>; details: { loaded: string[] } };
		assert.deepEqual(r.details.loaded, ["mcp__demo__weather_lookup"]);
		assert.match(r.content[0].text, /Loaded 1 tool\. They are available from your next call:\n- mcp__demo__weather_lookup: looks up the weather for a city/);
		assert.ok(names(rt).includes("mcp__demo__weather_lookup"), "declared from now on");
		assert.equal((await ts.execute("t", { query: "adds numbers" } as never, undefined as never, undefined as never) as { details: { loaded: string[] } }).details.loaded.length, 1);
		assert.equal((await ts.execute("t", { query: "zzzz nothing" } as never, undefined as never, undefined as never) as { content: Array<{ text: string }> }).content[0].text, "No matching tools found.");
		// The loaded tool really works.
		const call = rt.agent.state.tools.find((t) => t.name === "mcp__demo__weather_lookup")!;
		const out = (await call.execute("t", { city: "Lisbon" } as never, undefined as never, undefined as never)) as { content: Array<{ text: string }> };
		assert.equal(out.content[0].text, "called weather_lookup");
	} finally {
		model.close();
		await rt.close();
	}
});

test("direct, hidden and per-tool exposure; autoEnableCodemode false", { timeout: 30_000 }, async () => {
	const a = await setup({ exposure: "direct", toolExposure: { issue_create: "hidden", weather_lookup: "codemode" } });
	try {
		assert.deepEqual(names(a.rt), ["bash", "codemode", "edit", "mcp__demo__add_two", "read", "write"], "direct tool declared; hidden dropped; codemode tool via scripts");
	} finally {
		a.model.close();
		await a.rt.close();
	}
	const b = await setup({ exposure: "codemode" }, { autoEnableCodemode: false });
	try {
		assert.ok(!names(b.rt).includes("codemode"), "autoEnableCodemode: false leaves codemode off");
		assert.ok(names(b.rt).includes("tool_search") === false);
	} finally {
		b.model.close();
		await b.rt.close();
	}
});

test("--tools does not drop tools that tool_search loaded", { timeout: 30_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-mcpx-t-"));
	const cwd = join(dir, "proj");
	mkdirSync(cwd);
	writeFileSync(join(dir, "srv.mjs"), SERVER("demo"));
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [join(dir, "srv.mjs")], exposure: "deferred" } } }));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "m" }] } } }));
	const rt = await Runtime.create({ cwd, noSession: true, tools: "read,tool_search", env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1" } as NodeJS.ProcessEnv, log: () => {} });
	try {
		await (rt as unknown as { mcp: { connectAll(): Promise<void> } }).mcp.connectAll();
		assert.deepEqual(names(rt), ["read", "tool_search"]);
		const ts = rt.agent.state.tools.find((t) => t.name === "tool_search")!;
		await ts.execute("t", { query: "weather" } as never, undefined as never, undefined as never);
		assert.deepEqual(names(rt), ["mcp__demo__weather_lookup", "read", "tool_search"]);
	} finally {
		await rt.close();
	}
});

test("a tool loaded during a run is callable in the same run", { timeout: 30_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-mcpx-run-"));
	const cwd = join(dir, "proj");
	mkdirSync(cwd);
	writeFileSync(join(dir, "srv.mjs"), SERVER("demo"));
	writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [join(dir, "srv.mjs")], exposure: "deferred" } } }));
	// Model: 1) call tool_search, 2) call the loaded tool, 3) answer with its result.
	let step = 0;
	const declared: string[][] = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const body = JSON.parse(raw);
			declared.push((body.tools ?? []).map((t: { function: { name: string } }) => t.function.name));
			res.writeHead(200, { "content-type": "text/event-stream" });
			const c = (o: unknown) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", ...(o as object) })}\n\n`);
			const call = (name: string, args: object) => {
				c({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `c${step}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] });
				c({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
			};
			step++;
			if (step === 1) call("tool_search", { query: "weather" });
			else if (step === 2) call("mcp__demo__weather_lookup", { city: "Lisbon" });
			else {
				const last = body.messages.at(-1);
				c({ choices: [{ index: 0, delta: { role: "assistant", content: `got: ${typeof last.content === "string" ? last.content : JSON.stringify(last.content)}` }, finish_reason: null }] });
				c({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "fake", reasoning: false }] } } }));
	const rt = await Runtime.create({ cwd, noSession: true, tools: "read,tool_search", env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1" } as NodeJS.ProcessEnv, log: () => {} });
	try {
		await (rt as unknown as { mcp: { connectAll(): Promise<void> } }).mcp.connectAll();
		const answer = await rt.prompt("weather in Lisbon?");
		assert.match(answer, /got: .*called weather_lookup/);
		assert.ok(!declared[0]!.includes("mcp__demo__weather_lookup"), "not declared before the search");
		assert.ok(declared[1]!.includes("mcp__demo__weather_lookup"), "declared on the next request of the same run");
	} finally {
		server.close();
		await rt.close();
	}
});
