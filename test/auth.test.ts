import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileCredentialStore, loginChoices, logoutProvider, readAuth } from "../src/auth.ts";
import { signedInBuiltins } from "../src/run.ts";

const dir = mkdtempSync(join(tmpdir(), "ta-auth-"));
const env = { ...process.env, PI_CODING_AGENT_DIR: dir };

test("auth.json store: one refresh under concurrent callers, other entries kept, mode 600", async () => {
	const f = join(dir, "auth.json");
	writeFileSync(f, JSON.stringify({ x: { type: "oauth", access: "old", refresh: "r", expires: 1 }, keep: { type: "api_key", key: "k" } }));
	const st = new FileCredentialStore(f);
	let calls = 0;
	const refresh = () =>
		st.modify("x", async (cur) => {
			if (cur?.type === "oauth" && Date.now() < cur.expires) return undefined;
			calls++;
			await new Promise((r) => setTimeout(r, 50));
			return { type: "oauth", access: `new${calls}`, refresh: "r2", expires: Date.now() + 3600e3 };
		});
	await Promise.all([refresh(), refresh(), refresh(), refresh()]);
	assert.equal(calls, 1);
	const d = JSON.parse(readFileSync(f, "utf8"));
	assert.equal(d.x.access, "new1");
	assert.equal(d.keep.key, "k");
	if (process.platform !== "win32") assert.equal(statSync(f).mode & 0o777, 0o600);
});

test("signed-in pi-ai providers join the catalog; logout removes them", async () => {
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: 1 } }));
	const b = await signedInBuiltins(env);
	assert.deepEqual(b.map((x) => x.id), ["openai-codex"]);
	assert.ok(b[0].models.length > 0);
	assert.ok((await loginChoices(env)).find((c) => c.id === "openai-codex")?.signedIn);
	assert.equal(await logoutProvider("openai-codex", env), true);
	assert.deepEqual(readAuth(env), {});
	assert.deepEqual(await signedInBuiltins(env), []);
});
