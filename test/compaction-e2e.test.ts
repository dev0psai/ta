// End-to-end compaction through the real Runtime against a scripted
// OpenAI-compatible server (SSE), so CI needs no LiteLLM.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/run.ts";

type Reply =
	| { text: string; prompt?: number }
	| { tool: { name: string; args: Record<string, unknown> }; prompt?: number }
	| { status: number; error: string };

interface Req { body: { messages: Array<{ role: string; content: unknown }> }; summary: boolean; size: number }

let server: Server;
let script: Reply[] = [];
let summaryReply: Reply = { text: "## Goal\nS1" };
/** Replies for the next summary requests, before summaryReply (retry tests). */
let summaryScript: Reply[] = [];
const seen: Req[] = [];

function sse(res: import("node:http").ServerResponse, r: Reply, completion = 50) {
	if ("status" in r) {
		res.writeHead(r.status, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: r.error, type: "invalid_request_error", code: "context_length_exceeded" } }));
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	const chunk = (delta: unknown, finish: string | null = null, usage?: unknown) =>
		res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
	if ("tool" in r) {
		chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${seen.length}`, type: "function", function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] });
		chunk({}, "tool_calls");
	} else {
		chunk({ role: "assistant", content: r.text });
		chunk({}, "stop");
	}
	const prompt = r.prompt ?? 1000;
	res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })}\n\n`);
	res.end("data: [DONE]\n\n");
}

before(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const body = JSON.parse(raw);
			const sys = JSON.stringify(body.messages[0]?.content ?? "");
			const summary = sys.includes("context summarization assistant");
			seen.push({ body, summary, size: raw.length });
			if (summary) return sse(res, summaryScript.shift() ?? summaryReply);
			const next = script.shift() ?? { text: "fallback" };
			sse(res, next);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	const dir = mkdtempSync(join(tmpdir(), "ta-e2e-"));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "small", contextWindow: 10_000, maxTokens: 1000, reasoning: false }] } } }),
	);
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 2000, keepRecentTokens: 1500 } }));
	process.env.TIM_AGENT_PI_DIR = dir;
	process.env.TIM_AGENT_HINDSIGHT = "0";
});

after(() => server.close());

const events: Array<{ phase: string; tokensBefore?: number; tokensAfter?: number }> = [];
function rt(session?: string) {
	const work = mkdtempSync(join(tmpdir(), "ta-work-"));
	writeFileSync(join(work, "big.txt"), "line of filler text\n".repeat(400)); // ~8 KB = ~2k tokens
	return new Runtime({ cwd: work, model: "small", session, yes: true, env: process.env, onCompaction: (e) => events.push(e) });
}
const entries = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const reset = (s: Reply[], summary: Reply = { text: "## Goal\nS1" }) => {
	script = s;
	summaryReply = summary;
	seen.length = 0;
	events.length = 0;
};

test("mid-run: a tool loop crosses the threshold, compacts between turns, finishes", async () => {
	// Window 10k, reserve 2k: compact above 8k. Usage reports 9k after the 2nd turn.
	reset([
		{ tool: { name: "read", args: { path: "big.txt" } }, prompt: 3000 },
		{ tool: { name: "bash", args: { command: "echo hi" } }, prompt: 9000 },
		{ text: "all done", prompt: 2500 },
	]);
	const r = rt();
	const answer = await r.prompt("read big.txt then run echo");
	assert.equal(answer, "all done");
	assert.equal(events.filter((e) => e.phase === "done").length, 1, "one compaction");
	const main = seen.filter((s) => !s.summary);
	assert.equal(main.length, 3);
	// The request after compaction carries the summary and not the big file body.
	const last = JSON.stringify(main[2].body.messages);
	assert.match(last, /compacted into the following summary/);
	assert.ok(main[2].size < main[1].size, "smaller request after compaction");
	// The summary request: pi's system prompt, serialized conversation.
	const sum = seen.find((s) => s.summary)!;
	assert.match(JSON.stringify(sum.body.messages[1].content), /<conversation>/);
	// Session file has a pi-shaped compaction entry pointing at a real entry.
	const es = entries(r.session.path);
	const c = es.find((e) => e.type === "compaction");
	assert.ok(c && es.some((e) => e.id === c.firstKeptEntryId && e.type === "message"));
	assert.deepEqual(c.details.readFiles, ["big.txt"]);
	assert.equal(c.tokensBefore > 8000, true);
	assert.equal(c.systemMessage.role, "system");
	// Reload matches memory: system, summary, kept... and the final answer is kept.
	// Rules refresh off: rt() uses a fresh cwd, whose (absent) rules would differ.
	process.env.TIM_AGENT_RULES_REFRESH = "0";
	const re = rt(r.session.id);
	delete process.env.TIM_AGENT_RULES_REFRESH;
	const roles = re.agent.state.messages.map((m) => m.role);
	assert.deepEqual(roles.slice(0, 2), ["system", "user"]);
	assert.equal(re.agent.state.messages.length, r.agent.state.messages.length);
});

test("before prompt: a resumed oversized session compacts first, then answers", async () => {
	reset([{ tool: { name: "read", args: { path: "big.txt" } }, prompt: 3000 }, { text: "first", prompt: 9500 }]);
	const r = rt();
	r.compaction.enabled = false; // let the first run overrun
	await r.prompt("read it");
	assert.equal(events.length, 0);
	reset([{ text: "second", prompt: 2000 }]);
	const re = rt(r.session.id);
	assert.equal(await re.prompt("and now?"), "second");
	assert.equal(events.filter((e) => e.phase === "done").length, 1);
	const order = seen.map((s) => (s.summary ? "S" : "M")).join("");
	assert.equal(order, "SM", "summary first, then the prompt");
});

test("repeated: the second compaction updates the previous summary and keeps file lists", async () => {
	reset([
		{ tool: { name: "read", args: { path: "big.txt" } }, prompt: 3000 },
		{ tool: { name: "write", args: { path: "out.txt", content: "x" } }, prompt: 9000 },
		{ tool: { name: "write", args: { path: "out2.txt", content: "line of filler\n".repeat(200) } }, prompt: 9000 },
		{ tool: { name: "write", args: { path: "out3.txt", content: "line of filler\n".repeat(200) } }, prompt: 9000 },
		{ text: "done twice", prompt: 2000 },
	]);
	let n = 0;
	summaryReply = { text: "## Goal\nS1" };
	const r = rt();
	r.agent.subscribe(() => {
		if (events.filter((e) => e.phase === "done").length > n) {
			n++;
			summaryReply = { text: `## Goal\nS${n + 1}` };
		}
	});
	await r.prompt("work a lot");
	const sums = seen.filter((s) => s.summary);
	assert.equal(sums.length, 2);
	const second = JSON.stringify(sums[1].body.messages[1].content);
	assert.match(second, /<previous-summary>\\n## Goal\\nS1\\n<\/previous-summary>/);
	assert.match(second, /PRESERVE all existing information/);
	assert.doesNotMatch(second, /<read-files>/, "file lists are not re-summarized");
	const cs = entries(r.session.path).filter((e) => e.type === "compaction");
	assert.equal(cs.length, 2);
	assert.deepEqual(cs[1].details.modifiedFiles, ["out.txt"]);
	assert.deepEqual(cs[1].details.readFiles, ["big.txt"]);
});

test("overflow: provider rejects as too long, compact once and retry", async () => {
	reset([{ text: "warm", prompt: 3000 }, { text: "more", prompt: 3000 }]);
	const r = rt();
	await r.prompt("x ".repeat(3000));
	await r.prompt("y ".repeat(3000));
	reset([{ status: 400, error: "This model's maximum context length is 10000 tokens. However, your messages resulted in 12000 tokens." }, { text: "recovered", prompt: 2000 }]);
	assert.equal(await r.prompt("z"), "recovered");
	assert.equal(seen.map((s) => (s.summary ? "S" : "M")).join(""), "MSM");
	const es = entries(r.session.path);
	const omit = es.find((e) => e.type === "context_edit");
	assert.ok(omit && omit.replacement === null);
	assert.equal(es.find((e) => e.id === omit.targetId).message.stopReason, "error");
	// The failed attempt is gone from what a reload sends.
	const re = rt(r.session.id);
	assert.ok(!re.agent.state.messages.some((m) => (m as { stopReason?: string }).stopReason === "error"));
});

test("summarizer failure leaves the session untouched and the run goes on", async () => {
	// A non-retryable failure (a 5xx would be retried, see the next test).
	reset([{ tool: { name: "read", args: { path: "big.txt" } }, prompt: 9000 }, { text: "still fine", prompt: 9100 }], { status: 400, error: "invalid request: summary model rejected the input" });
	const r = rt();
	assert.equal(await r.prompt("go"), "still fine");
	assert.ok(events.some((e) => e.phase === "failed"));
	assert.equal(entries(r.session.path).filter((e) => e.type === "compaction").length, 0);
});

test("summarizer: a transient failure is retried and the compaction completes", async () => {
	process.env.TIM_AGENT_RETRIES = "2";
	try {
		reset([{ tool: { name: "read", args: { path: "big.txt" } }, prompt: 9000 }, { text: "done after retry", prompt: 2000 }]);
		summaryScript = [{ status: 502, error: "bad gateway: upstream connect error" }];
		const r = rt();
		assert.equal(await r.prompt("go"), "done after retry");
		assert.ok(events.some((e) => e.phase === "done"), "compacted after the retry");
		assert.equal(entries(r.session.path).filter((e) => e.type === "compaction").length, 1);
		assert.equal(seen.filter((s) => s.summary).length, 2, "summary asked twice");
	} finally {
		delete process.env.TIM_AGENT_RETRIES;
		summaryScript = [];
	}
});

test("manual: /compact with focus; nothing to compact on a short session", async () => {
	reset([{ text: "short", prompt: 100 }]);
	const r = rt();
	await r.prompt("hi");
	assert.equal(await r.maybeCompact(undefined, { force: true }), false);
	reset([{ text: "a", prompt: 1500 }, { text: "b", prompt: 3000 }], { text: "## Goal\nfocused" });
	await r.prompt("q ".repeat(3000));
	await r.prompt("w ".repeat(3000));
	assert.equal(await r.maybeCompact(undefined, { force: true, focus: "the w part" }), true);
	assert.match(JSON.stringify(seen.find((s) => s.summary)!.body), /Additional focus: the w part/);
});
