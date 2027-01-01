// Running tabs record where they run from, so an update in one tab does not delete the keg another
// tab still loads lazily from (0.9.6: "Cannot find module …/pi-ai/dist/api/openai-completions.js").
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveInstanceDirs, registerInstance, unregisterInstance } from "../src/instances.ts";
import { cleanupKegs } from "../src/selfupdate.ts";

function tempEnv(): NodeJS.ProcessEnv {
	return { XDG_CACHE_HOME: realpathSync(mkdtempSync(join(tmpdir(), "ta-cache-"))) } as NodeJS.ProcessEnv;
}

test("instances: a live pid is listed, a dead one is dropped and its record removed", () => {
	const env = tempEnv();
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ta-pkg-")));
	registerInstance({ version: "0.9.9", dir, env, pid: process.pid });
	registerInstance({ version: "0.9.9", dir: "/gone", env, pid: 999_999_999 });
	assert.deepEqual(liveInstanceDirs(env), [dir]);
	unregisterInstance(env);
	assert.deepEqual(liveInstanceDirs(env), []);
});

test("instances: a starting tab drops records of dead tabs and leaves live ones alone", () => {
	const env = tempEnv();
	const d = join(env.XDG_CACHE_HOME as string, "ta", "running");
	mkdirSync(d, { recursive: true });
	writeFileSync(join(d, "999999999.json"), JSON.stringify({ pid: 999_999_999, version: "0.9.9", dir: "/gone", started: 0 }));
	// The parent process is alive; its record is half written.
	writeFileSync(join(d, `${process.ppid}.json`), "");
	writeFileSync(join(d, "notes.txt"), "not a record");
	registerInstance({ version: "0.10.1", dir: "/x", env, pid: process.pid });
	assert.deepEqual(readdirSync(d).sort(), [`${process.pid}.json`, `${process.ppid}.json`, "notes.txt"].sort());
});

test("cleanupKegs keeps a keg a live tab runs from (opt symlink hides it from ps)", () => {
	if (process.platform === "win32") return;
	const env = tempEnv();
	const prev = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME;
	try {
		const pre = realpathSync(mkdtempSync(join(tmpdir(), "kegs-")));
		const cellar = join(pre, "Cellar", "ta");
		for (const v of ["0.9.8", "0.9.9"]) mkdirSync(join(cellar, v, "libexec"), { recursive: true });
		mkdirSync(join(pre, "opt"));
		symlinkSync(join("..", "Cellar", "ta", "0.9.9"), join(pre, "opt", "ta"));
		// A tab on 0.9.8; ps shows only the opt path, so the ps text does not name the keg.
		registerInstance({ version: "0.9.8", dir: join(cellar, "0.9.8", "libexec", "node_modules", "ta"), env, pid: process.pid });
		assert.deepEqual(cleanupKegs(pre, "/bin/zsh"), [], "0.9.8 has a live tab: kept");
		unregisterInstance(env);
		assert.deepEqual(cleanupKegs(pre, "/bin/zsh"), ["0.9.8"], "no live tab: removed");
	} finally {
		if (prev === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = prev;
	}
});
