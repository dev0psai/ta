// Session format frozen (ROADMAP-1.0): v3 files written by pi 1.10 and by ta 0.8.83 / 0.9.0 /
// 0.9.23 (test/fixtures/sessions, recorded against a fake model: one bash tool call, a thinking
// level, a name) read identically, and resume into a working run.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Runtime } from "../src/run.ts";
import { SessionStore } from "../src/session.ts";

const FIX = fileURLToPath(new URL("./fixtures/sessions/", import.meta.url));
const ERAS = ["pi-1.10", "ta-0.8.83", "ta-0.9.0", "ta-0.9.23"];

/** role + plain text of each context message: what the model would see. */
function shape(store: SessionStore): string[] {
	return store.contextMessages().map((m) => {
		const r = (m as { role: string }).role;
		const c = (m as { content?: unknown }).content;
		const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b: { type: string; text?: string; name?: string }) => (b.type === "text" ? b.text : b.type === "toolCall" ? `toolCall:${b.name}` : b.type)).join("|") : "";
		// ta's bash tool appends "[exit N]" to its output: tool content, not the file format.
		return `${r}:${r === "system" ? "(system)" : String(text).replace(/\n*\[exit 0\]$/, "").trimEnd()}`;
	});
}

test("every era's session file reads into the same conversation", () => {
	const shapes = ERAS.map((e) => ({ e, s: shape(SessionStore.open(join(FIX, `${e}.jsonl`))) }));
	const want = ["system:(system)", "user:please run echo era-check", "assistant:toolCall:bash", "toolResult:era-check", "assistant:it printed era-check"];
	for (const { e, s } of shapes) assert.deepEqual(s, want, `${e} reads differently`);
	for (const e of ERAS) {
		const st = SessionStore.open(join(FIX, `${e}.jsonl`));
		assert.equal(st.header.version, 3, `${e}: v3 header`);
		assert.equal(st.settings().modelId, "fake", `${e}: model from model_change`);
		assert.ok(st.settings().thinkingLevel, `${e}: thinking level`);
		if (e !== "pi-1.10") assert.match(st.settings().name ?? "", /^era /, `${e}: session_info name`);
	}
});

test("every entry type (compaction, branch_summary, context_edit, custom, custom_message, label) reads", () => {
	const st = SessionStore.open(join(FIX, "ta-0.9-all-entry-types.jsonl"));
	const s = shape(st);
	assert.match(s.join("\n"), /The user asked to run echo; it printed era-check\./, "compaction summary in context");
	assert.match(s.join("\n"), /A branch that tried something else\./, "branch summary in context");
	assert.match(s.join("\n"), /an extension note the model sees/, "custom_message in context");
	assert.ok(s.at(-2)?.startsWith("user:after compaction") || s.some((x) => x.startsWith("user:after compaction")), "message after compaction");
	assert.equal(st.labels().get(st.getEntries().find((e) => e.type === "message" && (e as { message: { role: string } }).message.role === "user")!.id), "start");
	assert.equal(st.lastCompaction()?.summary, "The user asked to run echo; it printed era-check.");
});

test("each era's file resumes and the next turn works (current build)", async () => {
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			const c = (o: unknown) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", ...(o as object) })}\n\n`);
			c({ choices: [{ index: 0, delta: { role: "assistant", content: "resumed fine" }, finish_reason: null }] });
			c({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		for (const e of [...ERAS, "ta-0.9-all-entry-types"]) {
			const dir = mkdtempSync(join(tmpdir(), "ta-era-"));
			writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "fake", reasoning: true }] } } }));
			const { cwdDirName } = await import("../src/session.ts");
			const sessions = join(dir, "sessions", cwdDirName("/work/project"));
			mkdirSync(sessions, { recursive: true });
			const src = readFileSync(join(FIX, `${e}.jsonl`), "utf8");
			const id = JSON.parse(src.split("\n")[0]!).id as string;
			// File name as every writer makes it: <timestamp>_<id>.jsonl
			const file = join(sessions, `2026-12-31T07-50-49-693Z_${id}.jsonl`);
			copyFileSync(join(FIX, `${e}.jsonl`), file);
			const before = readFileSync(file, "utf8");
			const rt = await Runtime.create({ cwd: "/work/project", session: id, noMcp: true, yes: true, env: { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1", TA_FORCE: "1" } as NodeJS.ProcessEnv, log: () => {} });
			assert.equal(rt.session.id, id, `${e}: resumed the same session`);
			assert.equal(await rt.prompt("continue"), "resumed fine", `${e}: next turn`);
			const after = readFileSync(file, "utf8");
			assert.ok(after.startsWith(before), `${e}: old entries kept byte for byte, new ones appended`);
		}
	} finally {
		server.close();
	}
});
