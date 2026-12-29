import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiExtensionHost } from "../src/pi-ext.ts";

// The alias hook resolves ta's own packages with require.resolve, which runs through the same
// hook. It must not re-enter itself: that used to cost thousands of nested calls (~20 MB RSS,
// ~200 ms) per tab. Count the hook's work for one TypeScript plugin that imports aliased names.
test("plugin alias hook resolves each package once (no re-entry)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-hook-"));
	const f = join(dir, "p.ts");
	writeFileSync(
		f,
		`import { Type } from "@sinclair/typebox";
import { Text } from "@mariozechner/pi-tui";
export default function (pi: any) { pi.registerCommand("hook-probe", { description: String(typeof Type) + typeof Text, handler: async () => {} }); }`,
	);
	const { registerHooks } = await import("node:module");
	let calls = 0;
	// Registered first, so it runs after ta's hook in the chain: it counts every lookup that ta's
	// hook passes on or makes itself.
	registerHooks({
		resolve(s, c, next) {
			if (s.startsWith("@earendil-works/") || s === "typebox") calls++;
			return next(s, c);
		},
	});
	const host = new PiExtensionHost({ log: () => {}, cwd: dir, env: process.env } as never);
	await host.load([f]);
	assert.equal(host.loaded.length, 1);
	assert.ok(host.commands.has("hook-probe"));
	assert.ok(calls < 50, `alias lookups: ${calls} (re-entry makes this thousands)`);
});
