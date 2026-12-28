// Risky-command prompt: off by default (as pi), opt-in with TIM_AGENT_CONFIRM=1.
// A scripted server asks for `sudo -n true`; we check whether it ran, was
// refused (headless), or went to the confirm dialog (interactive).

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/run.ts";

let server: Server;
let calls = 0;
const CMD = "sudo -n true 2>/dev/null; echo ran-it";

before(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			calls++;
			const hasResult = JSON.parse(raw).messages.some((m: { role: string }) => m.role === "tool");
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (delta: unknown, finish: string | null = null) =>
				res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			if (!hasResult) {
				chunk({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: CMD }) } }] });
				chunk({}, "tool_calls");
			} else {
				chunk({ role: "assistant", content: "done" });
				chunk({}, "stop");
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const dir = mkdtempSync(join(tmpdir(), "ta-confirm-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "t", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 100000, maxTokens: 1000 }] } } }));
	Object.assign(process.env, { TIM_AGENT_PI_DIR: dir, TIM_AGENT_HINDSIGHT: "0", TIM_AGENT_PLUGINS: "" });
});
after(() => server.close());

async function run(env: NodeJS.ProcessEnv, opts: { confirm?: (q: string) => Promise<boolean>; yes?: boolean } = {}) {
	const rt = new Runtime({ cwd: mkdtempSync(join(tmpdir(), "w-")), model: "small", env, ...opts });
	await rt.prompt("go");
	const result = rt.agent.state.messages.find((m) => m.role === "toolResult") as { content: Array<{ text?: string }> };
	return result.content.map((c) => c.text ?? "").join("");
}

test("confirm: off by default, a risky command runs with no prompt (as pi)", async () => {
	const asked: string[] = [];
	const out = await run({ ...process.env, TIM_AGENT_CONFIRM: "" }, { confirm: async (q) => (asked.push(q), false) });
	assert.match(out, /ran-it/);
	assert.equal(asked.length, 0, "no Yes/No dialog");
	// Headless without --yes runs it too.
	assert.match(await run({ ...process.env, TIM_AGENT_CONFIRM: "" }), /ran-it/);
});

test("confirm: TIM_AGENT_CONFIRM=1 asks interactively, refuses headless unless --yes", async () => {
	const env = { ...process.env, TIM_AGENT_CONFIRM: "1" };
	const asked: string[] = [];
	assert.match(await run(env, { confirm: async (q) => (asked.push(q), false) }), /declined/);
	assert.match(asked[0], /runs as root/);
	assert.match(await run(env), /Refused \(runs as root\)/);
	assert.match(await run(env, { yes: true }), /ran-it/);
});
