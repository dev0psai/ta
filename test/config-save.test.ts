// Saving a config file must not lose what is already in it: a file that does not parse is left
// alone, other tabs never see half a file, permissions and symlinks stay.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileCredentialStore } from "../src/auth.ts";
import { lockBusy, readJsonObject, writeJsonFile } from "../src/jsonfile.ts";
import { logout } from "../src/mcp-oauth.ts";
import { pluginSpecs, savePluginSpecs } from "../src/pi-ext.ts";
import { loadUserSettings, saveApiKey, saveUserSettings, setTrusted } from "../src/user-settings.ts";

const fresh = () => mkdtempSync(join(tmpdir(), "ta-save-"));
const TYPO = '{"theme":"dark" "trustedProjects":["/a"]}';

test("a file with a typo is never overwritten: settings, trust, plugins, keys, sign-ins", async () => {
	const dir = fresh();
	const env = { TA_CONFIG_DIR: dir } as NodeJS.ProcessEnv;
	for (const f of ["settings.json", "plugins.json", "auth.json", "mcp-auth.json"]) writeFileSync(join(dir, f), TYPO);
	assert.throws(() => saveUserSettings({ theme: "light" }, env), /settings\.json.*NOT overwritten/);
	assert.throws(() => setTrusted("/b", true, env), /NOT overwritten/);
	assert.throws(() => savePluginSpecs(["x.ts"], env), /plugins\.json.*NOT overwritten/);
	assert.throws(() => pluginSpecs(env, true), /NOT overwritten/);
	assert.throws(() => saveApiKey("k", env), /NOT overwritten/);
	assert.throws(() => logout("s", "http://x", env), /NOT overwritten/);
	await assert.rejects(new FileCredentialStore(join(dir, "auth.json")).modify("groq", async () => ({ type: "api_key", key: "k" })), /NOT overwritten/);
	for (const f of ["settings.json", "plugins.json", "auth.json", "mcp-auth.json"]) assert.equal(readFileSync(join(dir, f), "utf8"), TYPO, f);
	// Reading stays lenient: ta still starts.
	assert.deepEqual(loadUserSettings(env), {});
	assert.ok(pluginSpecs(env).length >= 0);
});

test("missing and empty files are fresh ones; other keys are kept", () => {
	const dir = fresh();
	const env = { TA_CONFIG_DIR: dir } as NodeJS.ProcessEnv;
	saveUserSettings({ theme: "dark" }, env);
	saveUserSettings({ defaultModel: "main" }, env);
	assert.deepEqual(loadUserSettings(env), { theme: "dark", defaultModel: "main" });
	writeFileSync(join(dir, "plugins.json"), "");
	savePluginSpecs(["a.ts"], env);
	assert.deepEqual(readJsonObject(join(dir, "plugins.json")), { plugins: ["a.ts"] });
	assert.deepEqual(readdirSync(dir).sort(), ["plugins.json", "settings.json"], "no temp files left");
});

test("permissions and symlinks survive a save", { skip: process.platform === "win32" }, () => {
	const dir = fresh();
	const real = join(dir, "real.json");
	const link = join(dir, "link.json");
	writeFileSync(real, "{}");
	chmodSync(real, 0o600);
	symlinkSync(real, link);
	writeJsonFile(link, { a: 1 });
	assert.ok(lstatSync(link).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { a: 1 });
	assert.equal(statSync(real).mode & 0o777, 0o600);
	writeJsonFile(join(dir, "key.json"), {}, 0o600);
	assert.equal(statSync(join(dir, "key.json")).mode & 0o777, 0o600);
});

test("a lock that is just being removed (Windows: EPERM) is tried again, a folder without write access is not for long", () => {
	const e = (code: string) => Object.assign(new Error(code), { code });
	assert.equal(lockBusy(e("ELOCKED"), 5000, "linux"), true);
	assert.equal(lockBusy(e("EPERM"), 100, "win32"), true);
	assert.equal(lockBusy(e("EPERM"), 3000, "win32"), false);
	assert.equal(lockBusy(e("EPERM"), 100, "linux"), false);
	assert.equal(lockBusy(e("ENOSPC"), 100, "win32"), false);
});

test("tabs saving at the same time: nothing wiped, every tab keeps its change", { timeout: 120_000 }, async () => {
	const dir = fresh();
	const base = { theme: "light", defaultModel: "main", trustedProjects: Array.from({ length: 200 }, (_, i) => `/projects/p${i}`) };
	writeFileSync(join(dir, "settings.json"), JSON.stringify(base));
	const mod = new URL("../src/user-settings.ts", import.meta.url).href;
	const code = (k: string) => `const { saveUserSettings } = await import(${JSON.stringify(mod)}); for (let i = 0; i < 100; i++) saveUserSettings({ ${k}: i }, { TA_CONFIG_DIR: ${JSON.stringify(dir)} });`;
	const codes = await Promise.all(["k0", "k1", "k2", "k3"].map((k) => new Promise((res) => spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code(k)], { stdio: ["ignore", "ignore", "inherit"] }).on("exit", res))));
	assert.deepEqual(codes, [0, 0, 0, 0]);
	const now = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	for (const [k, v] of Object.entries(base)) assert.deepEqual(now[k], v, k);
	for (const k of ["k0", "k1", "k2", "k3"]) assert.equal(now[k], 99, `${k}: the tab's last save`);
	assert.deepEqual(readdirSync(dir), ["settings.json"], "no temp or lock files left");
});
