// Running ta tabs, recorded so old Homebrew kegs are not deleted under them. A tab started from
// /opt/homebrew/opt/ta/libexec resolves the symlink at start, but its command line keeps the opt
// path, so ps alone cannot tell which keg it loads; lazy imports (pi-ai api modules, plugins) go
// to disk later and would fail with "Cannot find module" once the keg is gone (0.9.6 bug).
import { mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseJson } from "./jsonfile.ts";

export interface Instance {
	pid: number;
	version: string;
	/** The package directory the tab runs from (real path: the keg, not the opt symlink). */
	dir: string;
	started: number;
}

function dirFor(env: NodeJS.ProcessEnv = process.env): string {
	const base = env.XDG_CACHE_HOME || join(homedir(), ".cache");
	return join(base, "ta", "running");
}

/** Record this process (a tab) and where it runs from; drops records of dead tabs. Never throws. */
export function registerInstance(o: { version: string; dir: string; env?: NodeJS.ProcessEnv; pid?: number }): void {
	const env = o.env ?? process.env;
	try {
		let dir = o.dir;
		try {
			dir = realpathSync(dir);
		} catch {}
		const d = dirFor(env);
		mkdirSync(d, { recursive: true });
		const inst: Instance = { pid: o.pid ?? process.pid, version: o.version, dir, started: Date.now() };
		writeFileSync(join(d, `${inst.pid}.json`), JSON.stringify(inst));
		sweepDead(d);
	} catch {}
}

/**
 * Remove records whose process is gone: a killed tab cannot remove its own, and only the Homebrew
 * cleanup read them otherwise, so they piled up on Windows and npm installs. Goes by the pid in the
 * file name, not the content: another tab may be writing its record right now.
 */
function sweepDead(d: string): void {
	for (const n of readdirSync(d)) {
		const m = /^(\d+)\.json$/.exec(n);
		if (!m || alive(Number(m[1]))) continue;
		try {
			unlinkSync(join(d, n));
		} catch {}
	}
}

/** Remove this process's record (on quit). Never throws. */
export function unregisterInstance(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): void {
	try {
		unlinkSync(join(dirFor(env), `${pid}.json`));
	} catch {}
}

function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as { code?: string }).code === "EPERM";
	}
}

/** Package directories of tabs that are still running; records of dead processes are removed. */
export function liveInstanceDirs(env: NodeJS.ProcessEnv = process.env): string[] {
	const out: string[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(dirFor(env));
	} catch {
		return out;
	}
	for (const n of names) {
		if (!n.endsWith(".json")) continue;
		const p = join(dirFor(env), n);
		try {
			const inst = parseJson(readFileSync(p, "utf8")) as Instance;
			if (alive(Number(inst.pid))) {
				if (typeof inst.dir === "string" && inst.dir) out.push(inst.dir);
			} else unlinkSync(p);
		} catch {
			try {
				unlinkSync(p);
			} catch {}
		}
	}
	return out;
}
