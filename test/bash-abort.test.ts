// bash tool must stop promptly on Esc (abort) and timeout, even when the
// command leaves children holding stdout (pipelines, `cmd &`). Before the fix
// only bash was killed, "close" never fired and the TUI hung on "bash working".
import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { makeTools } from "../src/tools.ts";

const posix = process.platform !== "win32";
const bash = makeTools(process.cwd()).find((t) => t.name === "bash")!;
const tag = `ta_abort_${process.pid}`;
const within = <T>(p: Promise<T>, ms: number) =>
	Promise.race([p, new Promise<never>((_, r) => setTimeout(() => r(new Error(`hung > ${ms}ms`)), ms))]);
const cleanup = () => {
	try {
		execSync(`pkill -f ${tag}`);
	} catch {}
};

test("bash: Esc aborts a pipeline and kills its children", { skip: !posix }, async () => {
	const ac = new AbortController();
	const p = bash.execute("x", { command: `sleep 30 # ${tag}\n` }, ac.signal);
	setTimeout(() => ac.abort(), 200);
	await assert.rejects(within(p, 4000), { name: "AbortError" });
	cleanup();
});

test("bash: Esc during a command with a background child does not hang", { skip: !posix }, async () => {
	const ac = new AbortController();
	const p = bash.execute("x", { command: `(sleep 30; : ${tag}) & sleep 30 | cat` }, ac.signal);
	setTimeout(() => ac.abort(), 200);
	await assert.rejects(within(p, 4000), { name: "AbortError" });
	cleanup();
});

test("bash: timeout kills a pipeline", { skip: !posix }, async () => {
	const r: any = await within(bash.execute("x", { command: `sleep 30 | cat # ${tag}`, timeout: 1 }), 5000);
	assert.match(r.content[0].text, /killed \(timeout 1s\)/);
	assert.equal(r.isError, true);
	cleanup();
});

test("bash: a leftover background child does not block the result", { skip: !posix }, async () => {
	const r: any = await within(bash.execute("x", { command: `(sleep 30; : ${tag}) & echo started` }), 3000);
	assert.match(r.content[0].text, /started[\s\S]*\[exit 0\]/);
	cleanup();
});
