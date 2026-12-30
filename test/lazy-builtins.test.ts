// signedInBuiltins loads only the pi-ai providers auth.json names (not all ~40). Guards the lazy
// loader against pi-ai naming: every id in builtinProviders() must be found by builtinProviderById.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinProviderById, builtinProviderList } from "../src/auth.ts";
import { signedInBuiltins } from "../src/run.ts";

test("every built-in provider id resolves through the lazy loader (same id, same models)", async () => {
	const all = await builtinProviderList();
	assert.ok(all.length > 20, `built-in providers: ${all.length}`);
	for (const p of all) {
		const one = await builtinProviderById(p.id);
		assert.ok(one, `no lazy provider for ${p.id}`);
		assert.equal(one.id, p.id);
		assert.equal(one.getModels().length, p.getModels().length, `${p.id} model count`);
	}
});

test("an auth.json key that is not a built-in provider loads nothing and fails quietly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-lazy-"));
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ "openrouter-oauth": { type: "oauth", access: "x" } }));
	const t = performance.now();
	const out = await signedInBuiltins({ TA_AGENT_DIR: dir } as NodeJS.ProcessEnv);
	assert.deepEqual(out, []);
	assert.ok(performance.now() - t < 500, "no full provider catalog loaded");
});

test("a signed-in provider is added to the catalog without the full list", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-lazy-"));
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "x" } }));
	const out = await signedInBuiltins({ TA_AGENT_DIR: dir } as NodeJS.ProcessEnv);
	assert.deepEqual(out.map((p) => p.id), ["anthropic"]);
	assert.ok(out[0].models.length > 0);
});
