// First run on a clean machine: a models.json with one provider (not litellm), no inherited
// settings, and a prompt. This is what a new user does after adding a provider.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeProvider, loadCatalog, refOf, setHomeProvider } from "../src/config.ts";
import { isStrangeError } from "../src/bugreport.ts";
import { Runtime } from "../src/run.ts";

let server: Server;
let calls = 0;
before(async () => {
	server = createServer((req, res) => {
		req.on("data", () => {});
		req.on("end", () => {
			calls++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
after(() => server.close());

function cleanHome(provider: Record<string, unknown>, name = "mine") {
	const root = mkdtempSync(join(tmpdir(), "ta-firstuse-"));
	const agent = join(root, "agent");
	const cfg = join(root, "cfg");
	mkdirSync(agent, { recursive: true });
	mkdirSync(cfg, { recursive: true });
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { [name]: provider } }));
	return { agent, cfg, env: { TA_AGENT_DIR: agent, TA_CONFIG_DIR: cfg } as NodeJS.ProcessEnv };
}

test("first run: one non-litellm provider is enough; it becomes the home provider", async () => {
	const port = (server.address() as AddressInfo).port;
	const { agent, env } = cleanHome({
		baseUrl: `http://127.0.0.1:${port}/v1`,
		api: "openai-completions",
		apiKey: "test",
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
		models: [{ id: "chat", contextWindow: 100_000, maxTokens: 1000 }],
	});
	try {
		const cat = loadCatalog(join(agent, "models.json"), env);
		assert.deepEqual(Object.keys(cat.providers), ["mine"]);
		assert.equal(homeProvider(), "mine", "no litellm: the only provider is home");
		assert.equal(refOf("mine", "chat"), "chat", "its models are typed without a prefix");
		calls = 0;
		const rt = new Runtime({ cwd: agent, model: "chat", yes: true, env, log: () => {} });
		assert.equal(await rt.prompt("say ok"), "ok");
		assert.equal(calls, 1);
	} finally {
		setHomeProvider(undefined);
	}
});

test("first run: a broken or empty models.json explains what to do (and is not called a bug)", () => {
	const bad = mkdtempSync(join(tmpdir(), "ta-bad-"));
	mkdirSync(join(bad, "agent"), { recursive: true });
	const p = join(bad, "agent", "models.json");
	const messages: string[] = [];
	writeFileSync(p, "{}");
	try {
		loadCatalog(p, { TA_AGENT_DIR: join(bad, "agent") } as NodeJS.ProcessEnv);
	} catch (e) {
		messages.push((e as Error).message);
	}
	writeFileSync(p, '{"providers":{bad}}');
	try {
		loadCatalog(p, { TA_AGENT_DIR: join(bad, "agent") } as NodeJS.ProcessEnv);
	} catch (e) {
		messages.push((e as Error).message);
	}
	writeFileSync(p, '{"providers":{"x":{"api":"openai-completions","models":[{"id":"a"}]}}}');
	try {
		loadCatalog(p, { TA_AGENT_DIR: join(bad, "agent") } as NodeJS.ProcessEnv);
	} catch (e) {
		messages.push((e as Error).message);
	}
	const all = messages.join("\n");
	assert.match(all, /no providers defined/);
	assert.match(all, /invalid JSON/);
	assert.match(all, /no usable provider \(x: no baseUrl\)/);
	assert.ok(!/provider "litellm" not found/.test(all), `unhelpful first-run error: ${all}`);
	for (const m of messages) assert.equal(isStrangeError(m), false, `config error called a ta bug: ${m}`);
});

test("first run (TUI): opens without a model, refuses prompts, onboards once a provider appears", async () => {
	const port = (server.address() as AddressInfo).port;
	const root = mkdtempSync(join(tmpdir(), "ta-onboard-"));
	const agent = join(root, "agent");
	const cfg = join(root, "cfg");
	mkdirSync(agent, { recursive: true });
	mkdirSync(cfg, { recursive: true });
	const env = { TA_AGENT_DIR: agent, TA_CONFIG_DIR: cfg } as NodeJS.ProcessEnv;
	const rt = await Runtime.create({ cwd: root, noSession: true, noMcp: true, mode: "tui", env, allowUnconfigured: true, log: () => {} });
	try {
		assert.equal(rt.unconfigured, true);
		assert.match(rt.modelId, /^ta-none\//);
		await assert.rejects(rt.prompt("hi"), /no model configured: run \/login/);
		// A provider file appears (the user pastes one in, or signs in via /login).
		writeFileSync(
			join(agent, "models.json"),
			JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "chat", contextWindow: 5000, maxTokens: 200 }] } } }),
		);
		rt.reloadProvider();
		assert.equal(rt.unconfigured, false, "a single new provider is enough");
		assert.equal(rt.modelId, "chat", "its first model becomes current (and it is the home provider)");
		calls = 0;
		assert.equal(await rt.prompt("say ok"), "ok");
		assert.equal(calls, 1);
		assert.ok(!rt.session.getEntries().some((e) => JSON.stringify(e).includes("ta-none")), "the placeholder never reaches the session");
	} finally {
		setHomeProvider(undefined);
	}
});

test("headless without a model keeps the clear error (no onboarding state)", async () => {
	const root = mkdtempSync(join(tmpdir(), "ta-onboard-hl-"));
	const agent = join(root, "agent");
	mkdirSync(agent, { recursive: true });
	await assert.rejects(
		Runtime.create({ cwd: root, noSession: true, noMcp: true, mode: "print", env: { TA_AGENT_DIR: agent, TA_CONFIG_DIR: join(root, "cfg") } as NodeJS.ProcessEnv, log: () => {} }),
		/no model available: add a provider to .*models\.json/,
	);
});

test("onboarding with a models.json provider starts on its first listed model (the user's order)", async () => {
	const root = mkdtempSync(join(tmpdir(), "ta-pick-"));
	const agent = join(root, "agent");
	mkdirSync(agent, { recursive: true });
	const env = { TA_AGENT_DIR: agent, TA_CONFIG_DIR: join(root, "cfg") } as NodeJS.ProcessEnv;
	const rt = await Runtime.create({ cwd: root, noSession: true, noMcp: true, mode: "tui", env, allowUnconfigured: true, log: () => {} });
	try {
		writeFileSync(
			join(agent, "models.json"),
			JSON.stringify({ providers: { google: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: [{ id: "deep-research-max-preview-04-2026" }, { id: "gemini-2.5-flash" }, { id: "gemini-4-hydrogen" }, { id: "gemini-flash-latest" }, { id: "text-embedding-1" }] } } }),
		);
		rt.reloadProvider();
		assert.equal(rt.unconfigured, false);
		assert.equal(rt.modelId, "deep-research-max-preview-04-2026", "first listed: the user ordered the file");
		// A "main" alias wins over list order.
		writeFileSync(
			join(agent, "models.json"),
			JSON.stringify({ providers: { google: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: [{ id: "deep-research-max-preview-04-2026" }, { id: "gemini-2.5-flash" }, { id: "main" }] } } }),
		);
		const rt2 = await Runtime.create({ cwd: root, noSession: true, noMcp: true, mode: "tui", env, allowUnconfigured: true, log: () => {} });
		assert.equal(rt2.modelId, "main", "main alias first");
	} finally {
		setHomeProvider(undefined);
	}
});

test("ta auth login <provider> --key-stdin signs in from a pipe (no TTY, key never an argument)", async () => {
	const { execFileSync } = await import("node:child_process");
	const root = mkdtempSync(join(tmpdir(), "ta-keystdin-"));
	const agent = join(root, "agent");
	mkdirSync(agent, { recursive: true });
	const cli = (await import("node:url")).fileURLToPath(new URL("../src/cli.ts", import.meta.url)); // not .pathname: "/D:/…" on Windows
	const out = execFileSync(process.execPath, [cli, "auth", "login", "google", "--key-stdin"], {
		input: "test-key-value-123\n",
		env: { ...process.env, TA_AGENT_DIR: agent, TA_CONFIG_DIR: join(root, "cfg") },
		encoding: "utf8",
	});
	assert.match(out, /Google: signed in/);
	const auth = JSON.parse((await import("node:fs")).readFileSync(join(agent, "auth.json"), "utf8")) as Record<string, { type: string; key: string }>;
	assert.deepEqual(auth.google, { type: "api_key", key: "test-key-value-123" });
	if (process.platform !== "win32") assert.equal((await import("node:fs")).statSync(join(agent, "auth.json")).mode & 0o777, 0o600);
	assert.ok(!out.includes("test-key-value-123"), "the key is not printed");
});

test("default model of a signed-in provider: its known default (pi's table), else the ranking", async () => {
	const { defaultModelFor } = await import("../src/run.ts");
	assert.equal(defaultModelFor("google", ["deep-research-max-preview-04-2026", "gemini-2.5-flash", "gemini-4-argon", "gemini-flash-latest"]), "gemini-4-argon");
	assert.equal(defaultModelFor("openrouter", ["~anthropic/claude-fable-latest", "openrouter/auto", "moonshotai/kimi-k2.7-code", "openai/gpt-chat-latest"]), "moonshotai/kimi-k2.7-code");
	// The known default is gone from the catalog: fall back to the ranking (no router meta-aliases).
	assert.equal(defaultModelFor("openrouter", ["~anthropic/claude-fable-latest", "openrouter/auto", "mistralai/mistral-small-2603"]), "mistralai/mistral-small-2603");
	assert.equal(defaultModelFor("someone-new", ["x-preview", "x-2", "x-3"]), "x-3");
});

test("models.json providers start on main, else the first model listed (user's order)", async () => {
	const { defaultModelFor } = await import("../src/run.ts");
	assert.equal(defaultModelFor("litellm", ["gemini-2.5-flash", "main", "glm-5.4"], true), "main");
	assert.equal(defaultModelFor("bifrost", ["main", "glm-5.4"], true), "main");
	assert.equal(defaultModelFor("nanogpt", ["deepseek/deepseek-v4.1-flash-1017", "z-ai/glm-5.3"], true), "deepseek/deepseek-v4.1-flash-1017");
	// Signed-in (pi-ai catalog): known default / ranking, not catalog order.
	assert.equal(defaultModelFor("google", ["deep-research-max-preview-04-2026", "gemini-4-argon"], false), "gemini-4-argon");
});

test("models.json apiKey: pi's $NAME / ${NAME} syntax, bare NAME, $$ escape; unset names fail clearly", async () => {
	const { expandConfigValue, resolveProviderKey } = await import("../src/config.ts");
	const env = { OR_KEY: "sk-or-1", PART: "abc" } as NodeJS.ProcessEnv;
	assert.equal(expandConfigValue("$OR_KEY", env), "sk-or-1");
	assert.equal(expandConfigValue("${OR_KEY}", env), "sk-or-1");
	assert.equal(expandConfigValue("OR_KEY", env), "sk-or-1");
	assert.equal(expandConfigValue("pre-${PART}-post", env), "pre-abc-post");
	assert.equal(expandConfigValue("lit$$eral", env), "lit$eral");
	assert.equal(expandConfigValue("sk-literal", env), "sk-literal");
	assert.throws(() => expandConfigValue("$TA_TEST_SURELY_UNSET_9", env), /TA_TEST_SURELY_UNSET_9.*not set/);
	assert.equal(resolveProviderKey({ baseUrl: "x", models: [], apiKey: "${OR_KEY}" }, env), "sk-or-1");
});
