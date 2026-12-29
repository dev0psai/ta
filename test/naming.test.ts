import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cacheDir, defaultConfigDir, mapEnv, migrateConfigDir } from "../src/naming.ts";

test("old TIM_AGENT_* names are read as TA_* (TA_ wins) and still exported for children", () => {
	const env: NodeJS.ProcessEnv = { TA_MODEL: "main", TIM_AGENT_MODEL: "old", TIM_AGENT_THEME: "pi", OTHER: "x" };
	assert.deepEqual(mapEnv(env), ["TA_MODEL", "TA_THEME"]);
	assert.equal(env.TA_MODEL, "main", "TA_ wins");
	assert.equal(env.TA_THEME, "pi", "old name alone is read as TA_*");
	assert.equal(env.TIM_AGENT_MODEL, "main", "children see the old name of TA_*");
	assert.equal(env.OTHER, "x");
	// PI_* spelling of a few names (TA_AGENT_DIR <- PI_CODING_AGENT_DIR).
	const env2: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: "/pi/agent" };
	mapEnv(env2);
	assert.equal(env2.TA_AGENT_DIR, "/pi/agent");
	assert.equal(env2.PI_CODING_AGENT_DIR, "/pi/agent", "still exported under the old name");
});

test("data folder: an explicit ta name beats an inherited PI_CODING_AGENT_DIR", () => {
	// A ta shell exports PI_CODING_AGENT_DIR to its children (tsm, tests); a caller that sets
	// TIM_AGENT_PI_DIR / TA_AGENT_DIR still gets its own folder.
	for (const [k, v] of [["TIM_AGENT_PI_DIR", "/own"], ["TIM_AGENT_AGENT_DIR", "/own"], ["TA_PI_DIR", "/own"], ["TA_AGENT_DIR", "/own"]] as const) {
		const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: "/inherited", [k]: v };
		mapEnv(env);
		assert.equal(env.TA_AGENT_DIR, "/own", k);
	}
	// Only the inherited pi name: shared folder as before.
	const only: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: "/inherited" };
	mapEnv(only);
	assert.equal(only.TA_AGENT_DIR, "/inherited");
	// TA_AGENT_DIR wins over every other spelling.
	const both: NodeJS.ProcessEnv = { TA_AGENT_DIR: "/a", TIM_AGENT_PI_DIR: "/b", PI_CODING_AGENT_DIR: "/c" };
	mapEnv(both);
	assert.equal(both.TA_AGENT_DIR, "/a");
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
