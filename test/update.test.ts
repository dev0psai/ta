import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkUpdate, compareVersions, TTL_MS, watchUpdates } from "../src/update.ts";

const env = () => ({ XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), "ta-upd-")) }) as NodeJS.ProcessEnv;

test("compareVersions: numeric, v prefix, pre-release ignored", () => {
	assert.equal(compareVersions("v0.7.10", "0.7.9"), 1);
	assert.equal(compareVersions("0.7.8", "v0.7.8"), 0);
	assert.equal(compareVersions("0.7.8", "0.8.0"), -1);
	assert.equal(compareVersions("1.0.0-rc1", "1.0.0"), 0);
});

test("notice only when newer; off with TA_UPDATE_CHECK=0", async () => {
	const f = async () => "v0.7.9";
	const u = await checkUpdate("0.7.8", env(), [f]);
	assert.equal(u?.version, "0.7.9");
	assert.match(u!.notice, /0\.7\.9 is available \(running 0\.7\.8\).*\/update/);
	assert.equal(await checkUpdate("0.7.9", env(), [f]), undefined);
	assert.equal(await checkUpdate("0.8.0", env(), [f]), undefined);
	assert.equal(await checkUpdate("0.7.8", { ...env(), TA_UPDATE_CHECK: "0" }, [f]), undefined);
});

test("falls through fetchers; caches results and failures for an hour", async () => {
	const e = env();
	let calls = 0;
	const fail = async () => (calls++, undefined);
	const ok = async () => (calls++, "v0.9.0");
	const t0 = 1_000_000;
	assert.equal((await checkUpdate("0.7.8", e, [fail, ok], t0))?.version, "0.9.0");
	assert.equal(calls, 2);
	assert.equal((await checkUpdate("0.7.8", e, [fail, ok], t0 + 60_000))?.version, "0.9.0");
	assert.equal(calls, 2, "cached: no new lookup");
	const e2 = env();
	assert.equal(await checkUpdate("0.7.8", e2, [fail], t0), undefined);
	assert.equal(await checkUpdate("0.7.8", e2, [ok], t0 + 1000), undefined, "failure cached too");
	assert.equal((await checkUpdate("0.7.8", e2, [ok], t0 + TTL_MS + 1))?.version, "0.9.0", "rechecks after an hour");
	assert.deepEqual(JSON.parse(readFileSync(join(e2.XDG_CACHE_HOME!, "ta", "update.json"), "utf8")).latest, "v0.9.0");
});

test("watchUpdates announces each new version once, not every tick", async () => {
	let latest = "v0.7.9";
	const seen: string[] = [];
	const e = env();
	// A new cache dir per lookup, so every tick really fetches.
	let n = 0;
	const dyn = new Proxy(e, { get: (t, k) => (k === "XDG_CACHE_HOME" ? `${t.XDG_CACHE_HOME}/${n++}` : (t as Record<string | symbol, unknown>)[k]) }) as NodeJS.ProcessEnv;
	const stop = watchUpdates("0.7.8", (u) => seen.push(u.version), { env: dyn, intervalMs: 20, fetchers: [async () => latest] });
	await new Promise((r) => setTimeout(r, 90));
	latest = "v0.8.0";
	await new Promise((r) => setTimeout(r, 90));
	stop();
	assert.deepEqual(seen, ["0.7.9", "0.8.0"]);
});

test("force (/version) skips the cache and ignores TA_UPDATE_CHECK=0", async () => {
	const e = { ...env(), TA_UPDATE_CHECK: "0" };
	assert.equal(await checkUpdate("0.7.8", e, [async () => "v0.7.9"]), undefined);
	assert.equal((await checkUpdate("0.7.8", e, [async () => "v0.7.9"], undefined, true))?.version, "0.7.9");
	assert.equal((await checkUpdate("0.7.8", e, [async () => "v0.8.0"], undefined, true))?.version, "0.8.0", "not served from cache");
});

test("/update restarts on a newer installed version without asking GitHub", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../src/tui.ts", import.meta.url), "utf8");
	const block = src.slice(src.indexOf('case "update": {'), src.indexOf('case "version": {'));
	const local = block.indexOf("compareVersions(mine.version, version) > 0");
	assert.ok(local > 0, "compares the installed package with the running version");
	assert.ok(!block.slice(0, block.indexOf("selfUpdate(")).includes("latestRelease("), "no GitHub lookup before the local check");
});

test("tsm relaunch request (OSC 7577 relaunch=): argv, env, MAC as tsm checks it; version gate", async () => {
	const { createHash } = await import("node:crypto");
	const { relaunchSequence, tsmCanRelaunch } = await import("../src/terminal.ts");
	const seq = relaunchSequence("tok123", ["C:\\node.exe", "C:\\ta\\dist\\cli.js", "--session", "abc"], { TA_UPDATED_FROM: "0.9.28" });
	const m = /^\x1b\]7577;(.*)\x1b\\$/.exec(seq);
	assert.ok(m, "OSC 7577 framing");
	const data = m![1]!;
	const i = data.lastIndexOf(":mac=");
	const body = data.slice(0, i);
	assert.equal(data.slice(i + 5), createHash("sha256").update(`${body}:tok123`).digest("hex"), "tsm's MAC check passes");
	const kv = Object.fromEntries(body.split(":").map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
	assert.deepEqual(kv.relaunch!.split(",").map((x) => Buffer.from(x, "base64").toString("utf8")), ["C:\\node.exe", "C:\\ta\\dist\\cli.js", "--session", "abc"]);
	assert.deepEqual(JSON.parse(Buffer.from(kv.env!, "base64").toString("utf8")), { TA_UPDATED_FROM: "0.9.28" });
	assert.ok(!seq.includes("tok123"), "the token itself is never sent");
	assert.equal(tsmCanRelaunch({ TERM_PROGRAM: "tsm", TERM_PROGRAM_VERSION: "0.5.81" }), true);
	assert.equal(tsmCanRelaunch({ TERM_PROGRAM: "tsm", TERM_PROGRAM_VERSION: "0.5.80" }), false);
	assert.equal(tsmCanRelaunch({ TERM_PROGRAM: "tsm", TERM_PROGRAM_VERSION: "0.6.0" }), true);
	assert.equal(tsmCanRelaunch({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.0" }), false);
	assert.equal(tsmCanRelaunch({}), false);
});

test("kegVanished: a Cannot-find-module for this install's own (deleted) files", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { kegVanished } = await import("../src/tui.ts");
	const keg = join(mkdtempSync(join(tmpdir(), "ta-keg-")), "Cellar", "ta", "0.9.27", "libexec", "node_modules", "ta");
	mkdirSync(keg, { recursive: true });
	writeFileSync(join(keg, "package.json"), "{}");
	const msg = `Cannot find module '${keg}/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js' imported from ${keg}/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js`;
	assert.equal(kegVanished(msg, keg), false, "install still there: a different problem");
	rmSync(keg, { recursive: true, force: true });
	assert.equal(kegVanished(msg, keg), true);
	assert.equal(kegVanished("Cannot find module 'left-pad' imported from /Users/x/.pi/agent/extensions/foo.ts", keg), false, "a plugin's missing dependency is not a vanished keg");
	assert.equal(kegVanished("400 bad request", keg), false);
});
