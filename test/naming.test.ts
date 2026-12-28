import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cacheDir, defaultConfigDir, mapEnv, migrateConfigDir } from "../src/naming.ts";

test("TA_* variables are read as TIM_AGENT_* (TA_ wins); TIM_AGENT_* alone still works", () => {
	const env: NodeJS.ProcessEnv = { TA_MODEL: "main", TIM_AGENT_MODEL: "old", TIM_AGENT_THEME: "pi", OTHER: "x" };
	assert.deepEqual(mapEnv(env), ["TA_MODEL"]);
	assert.equal(env.TIM_AGENT_MODEL, "main", "TA_ wins");
	assert.equal(env.TIM_AGENT_THEME, "pi", "old name alone unchanged");
	assert.equal(env.OTHER, "x");
});

test("config folder: ~/.config/ta, created once from ~/.config/tim-agent (a copy; the old one stays)", () => {
	const home = mkdtempSync(join(tmpdir(), "ta-home-"));
	const old = join(home, ".config", "tim-agent");
	mkdirSync(join(old, "packages"), { recursive: true });
	writeFileSync(join(old, "settings.json"), '{"theme":"pi"}');
	writeFileSync(join(old, "auth.json"), '{"litellm":"k"}');
	assert.equal(defaultConfigDir(home), old, "before the migration the old folder is the config");
	const dir = migrateConfigDir(home);
	assert.equal(dir, join(home, ".config", "ta"));
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), '{"theme":"pi"}');
	assert.ok(existsSync(join(dir, "auth.json")) && existsSync(join(dir, "packages")));
	assert.ok(existsSync(join(old, "settings.json")), "old folder kept");
	assert.equal(defaultConfigDir(home), dir);
	// Second start: nothing copied over the new folder.
	writeFileSync(join(dir, "settings.json"), '{"theme":"tim"}');
	migrateConfigDir(home);
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), '{"theme":"tim"}');
	// A fresh machine: ~/.config/ta is created.
	const fresh = mkdtempSync(join(tmpdir(), "ta-fresh-"));
	assert.equal(migrateConfigDir(fresh), join(fresh, ".config", "ta"));
	assert.ok(existsSync(join(fresh, ".config", "ta")));
	assert.equal(cacheDir({ XDG_CACHE_HOME: "/c" } as never), join("/c", "ta"));
});
