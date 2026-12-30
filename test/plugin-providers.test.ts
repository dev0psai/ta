// Extension providers: packages register a provider with its own transport and sign-in
// (pi.registerProvider with streamSimple/oauth: kiro, gemini-app) or a ready pi-ai Provider
// object (cursor). ta used to drop the transport and refuse the api, so those plugins failed
// to load and a session on kiro/auto quietly ran on the home provider instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiExtensionHost } from "../src/pi-ext.ts";
import { providerFromExtension, Runtime } from "../src/run.ts";
import { buildRegistry } from "../src/model.ts";
import { FileCredentialStore } from "../src/auth.ts";

const plugin = (body: string) => {
	const dir = mkdtempSync(join(tmpdir(), "ta-pp-"));
	const f = join(dir, "prov.mjs");
	writeFileSync(f, body);
	return { dir, f };
};

const host = () =>
	new PiExtensionHost({
		cwd: "/tmp",
		mode: "print",
		isIdle: () => true,
		session: { getSessionId: () => "s", getSessionFile: () => undefined, getEntries: () => [] },
		ui: { notify: () => {} },
		log: () => {},
	} as never);

/** A data folder with an OAuth credential that never expires, as `kat auth login` would store it. */
function agentDirWithOAuth(id: string, access: string) {
	const dir = mkdtempSync(join(tmpdir(), "ta-pp-agent-"));
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ [id]: { type: "oauth", access, refresh: "r", expires: Date.now() + 3_600_000 } }), { mode: 0o600 });
	return dir;
}

test("plugin provider: its own api, oauth credential and streamSimple are used", async () => {
	const { f } = plugin(`
export default function (pi) {
  pi.registerProvider("kiro-like", {
    api: "kiro-like-api",
    baseUrl: "https://unused.invalid",
    models: [{ id: "auto", name: "auto", contextWindow: 200000, maxTokens: 8000, reasoning: true }],
    oauth: {
      name: "Kiro-like",
      login: async () => ({ access: "never", refresh: "r", expires: Date.now() + 3_600_000 }),
      refreshToken: async (c) => c,
      getApiKey: (c) => c.access,
    },
    streamSimple: (model, _context, options) => {
      const assistant = {
        role: "assistant",
        content: [{ type: "text", text: "from " + model.api + " " + options.apiKey }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 1 },
        stopReason: "stop", timestamp: Date.now(),
      };
      return {
        [Symbol.asyncIterator]: async function* () { yield { type: "done", message: assistant }; },
        result: async () => assistant,
      };
    },
  });
}`);
	const h = host();
	await h.load([f]);
	assert.equal(h.loaded.length, 1);
	const spec = providerFromExtension(h.earlyProviders[0]);
	assert.equal(spec.id, "kiro-like");
	assert.equal(spec.spec.api, "kiro-like-api");
	assert.ok(spec.spec.plugin, "the transport is kept with the provider");

	const agentDir = agentDirWithOAuth("kiro-like", "tok-123");
	// A home provider as on a real setup; the session must still go to kiro-like.
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k", models: [{ id: "main" }] } } }));
	const rt = new Runtime({ cwd: "/tmp", model: "kiro-like/auto", yes: true, noSession: true, plugins: h, env: { ...process.env, TA_AGENT_DIR: agentDir, TA_HINDSIGHT: "0", TA_PLUGINS: "" }, log: () => {} });
	assert.equal(rt.modelId, "kiro-like/auto", "the session runs on the provider that was asked for");
	assert.equal(rt.agent.state.model.api, "kiro-like-api");
	const answer = await rt.prompt("hi");
	assert.equal(answer, "from kiro-like-api tok-123", "the plugin's streamSimple is called with the stored OAuth token");
});

test("plugin provider: a ready pi-ai Provider object is used as it is", async () => {
	const { f } = plugin(`
import { createProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  const native = createProvider({
    id: "cursor-like",
    name: "Cursor-like",
    baseUrl: "https://unused.invalid",
    auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "k" }, source: "test" }) } },
    models: [{ id: "auto", name: "auto", api: "cursor-like-api", provider: "cursor-like", baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 8000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    api: {
      stream: () => { throw new Error("unused"); },
      streamSimple: (model, _context, options) => {
        const assistant = {
          role: "assistant",
          content: [{ type: "text", text: "native " + options.apiKey }],
          api: model.api, provider: model.provider, model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 1 },
          stopReason: "stop", timestamp: Date.now(),
        };
        return { [Symbol.asyncIterator]: async function* () { yield { type: "done", message: assistant }; }, result: async () => assistant };
      },
    },
  });
  pi.registerProvider(native);
}`);
	const h = host();
	await h.load([f]);
	assert.equal(h.loaded.length, 1);
	const spec = providerFromExtension(h.earlyProviders[0]);
	assert.equal(spec.id, "cursor-like");
	assert.deepEqual(spec.spec.models.map((m) => m.id), ["auto"]);
	const agentDir = mkdtempSync(join(tmpdir(), "ta-pp-agent2-"));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k", models: [{ id: "main" }] } } }));
	const rt = new Runtime({ cwd: "/tmp", model: "cursor-like/auto", yes: true, noSession: true, plugins: h, env: { ...process.env, TA_AGENT_DIR: agentDir, TA_HINDSIGHT: "0", TA_PLUGINS: "" }, log: () => {} });
	assert.equal(rt.agent.state.model.api, "cursor-like-api");
	assert.equal(await rt.prompt("hi"), "native k");
});

test("plugin provider: an own api without streamSimple is refused, not silently routed", () => {
	assert.throws(() => providerFromExtension({ id: "x", baseUrl: "https://unused.invalid", api: "x-api", models: [] }), /not supported by ta/);
	assert.throws(() => providerFromExtension({ id: "y", baseUrl: "https://unused.invalid", streamSimple: () => {}, models: [] }), /"api" is required/);
});

test("plugin providers reach a registry built for any model, not just the session's", async () => {
	const spec = providerFromExtension({ id: "p2", api: "p2-api", baseUrl: "https://unused.invalid", models: [{ id: "auto" }], streamSimple: () => { throw new Error("unused"); } });
	const models = buildRegistry({ providers: { p2: spec.spec }, skipped: [] }, () => "", [], new FileCredentialStore(join(mkdtempSync(join(tmpdir(), "ta-pp-auth-")), "auth.json")));
	assert.equal(models.getModel("p2", "auto")?.api, "p2-api");
});

test("pi-coding-agent values that packages import are available", async () => {
	const { DynamicBorder, getAgentDir, parseArgs, convertToLlm } = await import("../src/pi-compat.ts");
	assert.deepEqual(new DynamicBorder((s) => s).render(3), ["───"]);
	assert.equal(typeof getAgentDir(), "string");
	assert.equal(parseArgs(["--approve"]).projectTrustOverride, true);
	const converted = convertToLlm([{ role: "bashExecution", command: "ls", output: "a", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 }]);
	assert.equal(converted[0]?.role, "user");
});

test("the alias hook resolves a package that only allows `import` (pi-ai)", async () => {
	// require.resolve fails on @earendil-works/pi-ai (its exports have an "import" condition
	// only): every provider package importing it failed to load before the import.meta.resolve
	// fallback.
	const { f } = plugin(`
import { createProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  pi.registerCommand("pi-ai-probe", { description: String(typeof createProvider), handler: async () => {} });
}`);
	const h = host();
	await h.load([f]);
	assert.deepEqual(h.loaded, [f]);
	assert.equal(h.commands.has("pi-ai-probe"), true);
});

test("before_provider_headers hands the provider the same headers object pi would", async () => {
	// pi-cursor-sdk keys its per-request state on the object's identity, and pi mutates the
	// request's own headers in place.
	const dir = mkdtempSync(join(tmpdir(), "ta-hobj-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k", models: [{ id: "m" }] } } }));
	const seen: Array<Record<string, unknown>> = [];
	const h = host();
	await h.load([
		(() => {
			const f = join(dir, "h.mjs");
			writeFileSync(f, `export default function (pi) { pi.on("before_provider_headers", (e) => { e.headers["x-a"] = "1"; globalThis.__hdrObject = e.headers; }); }`);
			return f;
		})(),
	]);
	// The transform pi-ai applies is ta's own: the object the handler saw is the object returned.
	const rt = new Runtime({ cwd: "/tmp", model: "m", yes: true, noSession: true, plugins: h, env: { ...process.env, TA_AGENT_DIR: dir, TA_HINDSIGHT: "0", TA_PLUGINS: "" }, log: () => {} });
	const opts = (rt as unknown as { providerHooks: () => { transformHeaders?: (h: Record<string, string | null>) => Promise<Record<string, string | null>> } }).providerHooks();
	assert.ok(opts.transformHeaders, "transformHeaders, not a headers copy");
	const out = await opts.transformHeaders!({});
	assert.equal(out["x-a"], "1");
	assert.equal(out, (globalThis as unknown as { __hdrObject: unknown }).__hdrObject, "same object");
	seen.push(out);
});

test("the alias hook resolves typebox subpaths (pi-cursor-sdk: typebox/value)", async () => {
	const { f } = plugin(`
import { Value } from "typebox/value";
import { Type } from "@sinclair/typebox";
export default function (pi) {
  pi.registerCommand("tb-probe", { description: String(Value.Check(Type.String(), "x")), handler: async () => {} });
}`);
	const h = host();
	await h.load([f]);
	assert.deepEqual(h.loaded, [f]);
	assert.equal(h.commands.get("tb-probe")?.description, "true");
});

test("plugin provider with only a sign-in (oauth + a bundled api) streams through ta's own transport", async () => {
	// kimi-coder: OAuth device flow, plain openai-completions. ta crashed at startup with
	// 'at least one of "api", "images", or "classifiers" is required'.
	const { createServer } = await import("node:http");
	let auth = "";
	const server = createServer((req, res) => {
		auth = String(req.headers.authorization ?? "");
		req.on("data", () => {});
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "k", choices: [{ index: 0, delta: { role: "assistant", content: "kimi" }, finish_reason: null }] });
			chunk({ id: "x", object: "chat.completion.chunk", created: 0, model: "k", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	try {
		const port = (server.address() as { port: number }).port;
		const { f } = plugin(`
export default function (pi) {
  pi.registerProvider("kimi-like", {
    baseUrl: "http://127.0.0.1:${port}/v1",
    apiKey: "$KIMI_LIKE_KEY",
    api: "openai-completions",
    models: [{ id: "k", name: "k", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000, compat: { supportsDeveloperRole: false, supportsStore: false } }],
    oauth: { name: "Kimi-like", login: async () => ({}), refreshToken: async (c) => c, getApiKey: (c) => c.access },
  });
}`);
		const h = host();
		await h.load([f]);
		const agentDir = agentDirWithOAuth("kimi-like", "oauth-tok");
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k", models: [{ id: "main" }] } } }));
		const rt = new Runtime({ cwd: "/tmp", model: "kimi-like/k", yes: true, noSession: true, plugins: h, env: { ...process.env, TA_AGENT_DIR: agentDir, TA_HINDSIGHT: "0", TA_PLUGINS: "" }, log: () => {} });
		assert.equal(await rt.prompt("hi"), "kimi");
		assert.equal(auth, "Bearer oauth-tok", "the stored OAuth token is the request's key");
	} finally {
		server.close();
	}
});
