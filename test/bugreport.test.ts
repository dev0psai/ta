// /bug: report text with redaction, and the "strange error" check that suggests /bug.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bugTitle, buildBugReport, isStrangeError, redact, reportFile, transcriptTail } from "../src/bugreport.ts";

test("redact: keys, tokens, JWTs, bearer and the home path never reach the report", () => {
	const env = { HOME: "/Users/alice" } as NodeJS.ProcessEnv;
	const text = [
		"key sk-abcdefghijklmnop1234 failed",
		"token ghp_abcdefghijklmnopqrstuvwx1234",
		// A JWT, assembled here so no scanner sees a literal token in the repository.
		`jwt ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijk"].join(".")}`,
		"Authorization: Bearer abcdefghijklmnop",
		"api_key: super-secret-value",
		"url https://user:hunter2@example.com/v1",
		"file /Users/alice/.config/ta/models.json",
		"literal my-literal-secret-1234",
	].join("\n");
	const out = redact(text, env, ["my-literal-secret-1234"]);
	for (const bad of ["sk-abc", "ghp_abc", "eyJhbGci", "abcdefghijklmnop", "super-secret-value", "hunter2", "/Users/alice", "my-literal-secret-1234"]) {
		assert.ok(!out.includes(bad), `leaked ${bad}: ${out}`);
	}
	assert.ok(out.includes("~/.config/ta/models.json"));
});

test("isStrangeError: known user/environment failures are not bugs; unknown and 5xx are", () => {
	for (const m of [
		"400: {\"error\":{\"message\":\"bad request\"}}",
		"429 Too Many Requests: rate limit exceeded",
		"401 unauthorized: invalid api key",
		"This model's maximum context length is 128000 tokens",
		"fetch failed: ECONNREFUSED 127.0.0.1:4000",
		"Request timed out",
		"aborted",
		"quota exceeded for billing account",
		"model foo not found",
		'400: {"message":"No connected db."}',
		"SyntaxError: Unexpected token < in JSON at position 0", // the server answered with HTML
	]) {
		assert.equal(isStrangeError(m), false, m);
	}
	for (const m of [
		'500: {"message":"internal server error"}',
		"502 Bad Gateway",
		"Cannot find module '/opt/homebrew/Cellar/ta/0.9.6/libexec/node_modules/ta/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js' imported from .lazy.js",
		"TypeError: Cannot read properties of undefined (reading 'models')",
		"ReferenceError: foo is not defined",
		"Invalid response: no choices",
		"something odd happened",
	]) {
		assert.equal(isStrangeError(m), true, m);
	}
});

test("buildBugReport: description, environment, last error and transcript, all redacted", () => {
	const report = buildBugReport({
		version: "0.9.9",
		description: "turn fails after /update",
		lastError: "Cannot find module /Users/alice/x.js with key sk-abcdefghijklmnop1234",
		model: "main",
		provider: "litellm",
		thinking: "high",
		plugins: ["bugreport.ts", "npm/pi-hindsight/index.js"],
		transcript: transcriptTail([{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }]),
		env: { HOME: "/Users/alice", TERM: "xterm-256color" } as NodeJS.ProcessEnv,
	});
	assert.match(report, /### What happened\nturn fails after \/update/);
	assert.match(report, /ta 0\.9\.9, node v/);
	assert.match(report, /model: litellm\/main, thinking: high/);
	assert.match(report, /plugins: bugreport\.ts, npm\/pi-hindsight\/index\.js/);
	assert.match(report, /### Last error/);
	assert.match(report, /### Recent transcript/);
	assert.ok(!report.includes("sk-abcdefghijklmnop1234"));
	assert.ok(!report.includes("/Users/alice"));
	assert.equal(bugTitle("first line\nsecond", "0.9.9"), "first line");
	assert.equal(bugTitle("", "0.9.9"), "bug report from ta 0.9.9");
	assert.equal(reportFile("/w", "2026-01-01T00-00-00"), "/w/ta-bug-report-2026-01-01T00-00-00.md");
});
