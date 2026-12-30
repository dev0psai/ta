// Startup check for a newer ta release.
//
// Order: the public API over https (GH_TOKEN / GITHUB_TOKEN when set, else
// anonymous: no login needed), then `gh api` (a private fork, or GitHub's
// anonymous limit of 60 requests an hour reached). Any failure is silent.
// The answer (also a failed lookup) is cached for 1 hour in
// ~/.cache/ta/update.json, shared by all tabs on the host, so 30 tabs
// cost at most one GitHub call an hour. TA_UPDATE_CHECK=0 turns it off.
//
// The TUI checks at start and then hourly while running; it announces each new
// version once per process (one transcript line) and keeps a small "↑ x.y.z"
// marker in the footer, so a long-running tab learns about it without spam.

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadUserSettings } from "./user-settings.ts";
import { parseJson } from "./jsonfile.ts";

export const REPO = "dev0psai/ta";
export const TTL_MS = 3600_000;
const TIMEOUT_MS = 5000;

/** -1 / 0 / 1 for dotted numeric versions ("v" prefix and pre-release suffix ignored). */
export function compareVersions(a: string, b: string): number {
	const p = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
	const x = p(a);
	const y = p(b);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d) return d > 0 ? 1 : -1;
	}
	return 0;
}

/**
 * The package ta currently runs from (the one file all tabs share), or undefined when not
 * an npm install. `/update` installs into every prefix, but a tab started from another prefix
 * keeps running ITS copy; the notice then names it instead of claiming an update is pending.
 */
export function runningPackage(runningDir: string): { version: string; dir: string } | undefined {
	try {
		return { version: (parseJson(readFileSync(join(runningDir, "package.json"), "utf8")) as { version: string }).version, dir: runningDir };
	} catch {
		return undefined;
	}
}

function cacheFile(env: NodeJS.ProcessEnv): string {
	const base = env.XDG_CACHE_HOME || join(homedir(), ".cache");
	return join(base, "ta", "update.json");
}

function viaGh(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			"gh",
			["api", `repos/${REPO}/releases?per_page=1`, "-q", ".[0].tag_name"],
			{ timeout: TIMEOUT_MS, env: { ...env, GH_PROMPT_DISABLED: "1" }, windowsHide: true },
			(err, out) => resolve(err ? undefined : out.trim() || undefined),
		);
	});
}

async function viaHttps(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const token = env.GH_TOKEN || env.GITHUB_TOKEN;
	try {
		const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=1`, {
			headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!r.ok) return undefined;
		const j = (await r.json()) as Array<{ tag_name?: string }>;
		return j[0]?.tag_name;
	} catch {
		return undefined;
	}
}

export type Fetcher = (env: NodeJS.ProcessEnv) => Promise<string | undefined>;

/** Latest release tag (e.g. "v0.7.9"), from cache or GitHub; undefined when unknown. */
export async function latestRelease(env: NodeJS.ProcessEnv = process.env, fetchers: Fetcher[] = [viaHttps, viaGh], now = Date.now(), force = false): Promise<string | undefined> {
	const file = cacheFile(env);
	if (!force) try {
		const c = parseJson(readFileSync(file, "utf8")) as { checked: number; latest?: string; repo?: string };
		// An answer about another repo (the releases moved) does not count.
		if (now - c.checked < TTL_MS && c.repo === REPO) return c.latest;
	} catch {}
	let latest: string | undefined;
	for (const f of fetchers) {
		latest = await f(env);
		if (latest) break;
	}
	// Failures are cached too, so hosts without gh/token do not retry on every start.
	try {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, JSON.stringify({ checked: now, latest, repo: REPO }));
	} catch {}
	return latest;
}

export type Update = { version: string; notice: string; runningOldCopy?: boolean };

/** The newer release, with a one-line notice, or undefined. Never throws. */
export async function checkUpdate(current: string, env: NodeJS.ProcessEnv = process.env, fetchers?: Fetcher[], now?: number, force = false, o?: { runningDir?: string }): Promise<Update | undefined> {
	if ((env.TA_UPDATE_CHECK === "0" || env.PI_OFFLINE === "1" || env.PI_SKIP_VERSION_CHECK === "1" || (env.TA_UPDATE_CHECK === undefined && loadUserSettings(env).updateCheck === false)) && !force) return undefined;
	try {
		const latest = await latestRelease(env, fetchers, now, force);
		if (!latest || compareVersions(latest, current) <= 0) return undefined;
		const v = latest.replace(/^v/, "");
		// Another install on this machine may already have it (there can be two, e.g. one from
		// Homebrew and one from ~/.local/node): then this tab is on the old copy of a new release,
		// and what it needs is a restart, not an update.
		const mine = o?.runningDir ? runningPackage(o.runningDir) : undefined;
		if (mine && compareVersions(v, mine.version) <= 0) return { version: v, notice: `ta ${v} is installed, this tab runs it from ${mine.dir} (started before the update): restart it to run ${v}`, runningOldCopy: true };
		return { version: v, notice: `ta ${v} is available (running ${current}): /update installs it and reopens this session (shell: ta update)` };
	} catch {
		return undefined;
	}
}

/**
 * Periodic check for a running process: calls onNew once per newer version
 * (start, then every intervalMs). Returns a stop function. The timer never
 * keeps the process alive.
 */
export function watchUpdates(current: string, onNew: (u: Update) => void, o: { env?: NodeJS.ProcessEnv; intervalMs?: number; fetchers?: Fetcher[]; runningDir?: string } = {}): () => void {
	const env = o.env ?? process.env;
	if (env.TA_UPDATE_CHECK === "0" || env.PI_OFFLINE === "1" || env.PI_SKIP_VERSION_CHECK === "1" || (env.TA_UPDATE_CHECK === undefined && loadUserSettings(env).updateCheck === false)) return () => {};
	let announced = "";
	// The version running from this very process; only a NEWER release counts. A tab that has
	// already been updated (/update reopens the session on the new build) or a machine where
	// another tab installed the release must not keep showing "↑ x.y.z", so the comparison is
	// current-vs-latest every tick, not "a version I have not announced yet".
	const tick = async () => {
		const u = await checkUpdate(current, env, o.fetchers, undefined, false, { runningDir: o.runningDir });
		const key = u ? (u.runningOldCopy ? `old:${u.version}` : `new:${u.version}`) : "";
		if (key !== announced) {
			announced = key;
			if (u) onNew(u);
		}
	};
	void tick();
	const t = setInterval(() => void tick(), o.intervalMs ?? TTL_MS);
	t.unref?.();
	return () => clearInterval(t);
}
