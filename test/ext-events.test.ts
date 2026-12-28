import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PiExtensionHost } from "../src/pi-ext.ts";

test("ui_prompt_start/end wrap nested dialogs once; handlersOf keeps load order", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-ev-"));
	const f = join(dir, "e.ts");
	writeFileSync(f, `export default (pi) => { globalThis.__ev = []; pi.on("ui_prompt_start", (e) => globalThis.__ev.push("start:" + e.kind)); pi.on("ui_prompt_end", () => globalThis.__ev.push("end")); pi.on("tool_result", () => ({ isError: true })); pi.on("tool_result", () => ({ details: 1 })); };`);
	const host = new PiExtensionHost({ cwd: dir, mode: "print", isIdle: () => true, session: {} as never, ui: { notify: () => {}, select: async () => "a" } });
	await host.load([f]);
	await host.prompting("select", "outer", () => host.prompting("confirm", "inner", async () => 1));
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual((globalThis as { __ev?: string[] }).__ev, ["start:select", "end"]);
	assert.equal(host.handlersOf("tool_result").length, 2);
});
