import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeCodemodeTool, readStore } from "../src/codemode.ts";
import { makeTools } from "../src/tools.ts";

const dir = mkdtempSync(join(tmpdir(), "ta-cm-"));
writeFileSync(join(dir, "f.txt"), "hello\n");
const entries: any[] = [];
const cm = makeCodemodeTool({ tools: () => makeTools(dir), branch: () => entries, appendEntry: (t, d) => entries.push({ type: "custom", customType: t, data: d }) });
const run = async (code: string) => {
	const r = (await cm.execute("x", { code }, undefined, () => {})) as any;
	return { err: !!r.isError, text: r.content.map((c: any) => c.text ?? "").join("") };
};

test("codemode: parallel tool calls, bash structured result, store/load", async () => {
	const a = await run(`const [b, f] = await Promise.all([tools.bash({command: "echo hi; exit 3"}), tools.read({path: "f.txt"})]); store("k", 7); return [b.exit_code, b.output.trim(), f.trim()]`);
	assert.equal(a.err, false);
	assert.match(a.text, /^Script completed\n/);
	assert.match(a.text, /\[3,"hi","hello"\]/);
	assert.deepEqual(readStore(entries), { k: 7 });
	const b = await run(`return load("k")`);
	assert.match(b.text, /\n7$/);
});

test("codemode: failures keep the call summary; timeouts end the script", async () => {
	const a = await run(`await tools.read({path: "missing.txt"})`);
	assert.equal(a.err, true);
	assert.match(a.text, /Script error:[\s\S]*read \(error\)/);
	const t = await run(`// @options: {"timeout_ms": 300}\nwhile (true) {}`);
	assert.match(t.text, /timed out/);
});
