// Names: the program is "ta" (it was "tim-agent"). Old names keep working.
//
// Environment: TA_* is the prefix the code reads. At start the old names are copied to it
// (TIM_AGENT_X -> TA_X, TA_AGENT_DIR <- PI_CODING_AGENT_DIR; TA_ wins when both are set), and the
// old names are still exported for children that read them (scripts written before the rename,
// the tsm server that launched an older ta). Config: ~/.config/ta, filled once from
// ~/.config/tim-agent (the old folder is left in place for older ta versions and for tsm, which
// reads its theme there).

import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const NAME = "ta";
const NEW = "TA_";
const OLD = "TIM_AGENT_";

/**
 * Variables with a name older than TA_*: TA_<new> -> the name older scripts read. Copied out to
 * children (the dictation scripts read them); a child's value is read back in when TA_<new> is unset.
 */
export const LEGACY_NAMES: Record<string, string> = {
	TA_AGENT_DIR: "PI_CODING_AGENT_DIR",
	TA_OFFLINE: "PI_OFFLINE",
	TA_SKIP_VERSION_CHECK: "PI_SKIP_VERSION_CHECK",
	TA_CACHE_RETENTION: "PI_CACHE_RETENTION",
	TA_CLEAR_ON_SHRINK: "PI_CLEAR_ON_SHRINK",
	TA_HARDWARE_CURSOR: "PI_HARDWARE_CURSOR",
	TA_HYPERLINKS: "PI_HYPERLINKS",
	TA_IMAGE_PROTOCOL: "PI_IMAGE_PROTOCOL",
	TA_TRUE_COLOR: "PI_TRUE_COLOR",
};

/**
 * Old names -> TA_* (in place, TA_ wins); then every TA_X is also exported under its old name
 * (TIM_AGENT_X, or LEGACY_NAMES), for child processes. Returns the TA_ names that were set.
 */
export function mapEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const mapped: string[] = [];
	const legacy = Object.fromEntries(Object.entries(LEGACY_NAMES).map(([ta, old]) => [old, ta]));
	// The data folder has several older names. The ta-specific ones win over the generic pi folder
	// name: an inherited PI_CODING_AGENT_DIR must not hide an explicit TIM_AGENT_PI_DIR.
	if (!env.TA_AGENT_DIR) {
		const dir = env.TIM_AGENT_AGENT_DIR || env.TIM_AGENT_PI_DIR || env.TA_PI_DIR || env.PI_CODING_AGENT_DIR;
		if (dir) env.TA_AGENT_DIR = dir;
	}
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		// A child's old variable is read as TA_* when that is not set (the data folder is done above).
		if (k.startsWith(OLD) && k.length > OLD.length) {
			const ta = NEW + k.slice(OLD.length);
			if (env[ta] === undefined && !ta.startsWith("TA_CURRENT_") && ta !== "TA_AGENT_DIR" && ta !== "TA_PI_DIR") env[ta] = v;
			continue;
		}
		if (legacy[k] && env[legacy[k]] === undefined) env[legacy[k]] = v;
	}
	for (const [k, v] of Object.entries(env)) {
		// TA_CURRENT_*: information for scripts (set by a parent ta for its commands), not settings.
		if (!k.startsWith(NEW) || k.startsWith("TA_CURRENT_") || v === undefined) continue;
		env[LEGACY_NAMES[k] ?? OLD + k.slice(NEW.length)] = v;
		mapped.push(k);
	}
	return mapped;
}

/**
 * The config folder: TA_CONFIG_DIR / TIM_AGENT_CONFIG_DIR (after mapEnv, the same), else ~/.config/ta.
 * On the first start with the new name, ~/.config/ta is created from ~/.config/tim-agent (a copy:
 * the old folder stays). Returns the folder; never throws.
 */
export function migrateConfigDir(home = homedir()): string {
	const dir = join(home, ".config", "ta");
	const old = join(home, ".config", "tim-agent");
	try {
		if (!existsSync(dir) && existsSync(old)) cpSync(old, dir, { recursive: true, preserveTimestamps: true });
		else if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	} catch {}
	return dir;
}

/** The default config folder (no env override): ~/.config/ta, or the old one when only that exists. */
export function defaultConfigDir(home = homedir()): string {
	const dir = join(home, ".config", "ta");
	const old = join(home, ".config", "tim-agent");
	return existsSync(dir) || !existsSync(old) ? dir : old;
}

/** The cache folder: ~/.cache/ta (XDG_CACHE_HOME respected). Cache content is not migrated. */
export function cacheDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	return join(env.XDG_CACHE_HOME || join(home, ".cache"), "ta");
}

/** Names of things in the old config folder (tests). */
export function listOld(home = homedir()): string[] {
	try {
		return readdirSync(join(home, ".config", "tim-agent"));
	} catch {
		return [];
	}
}

/**
 * ta's data folder (models.json, settings.json, sessions/, skills/, extensions/, themes/, prompts/,
 * mcp.json, auth.json, keybindings.json). In order:
 *   1. TA_AGENT_DIR (or the older PI_CODING_AGENT_DIR, and --agent-dir; TIM_AGENT_PI_DIR and
 *      TIM_AGENT_AGENT_DIR become TA_AGENT_DIR at start, see mapEnv),
 *   2. ~/.pi/agent when it exists: a machine set up before ta had its own folder keeps it, and
 *      stays shared with other tools that use the same format,
 *   3. ~/.config/ta/agent (a new machine).
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	const set = env.TA_AGENT_DIR || env.PI_CODING_AGENT_DIR;
	if (set) return set;
	const legacy = join(home, ".pi", "agent");
	return existsSync(legacy) ? legacy : join(home, ".config", "ta", "agent");
}

/** A project's config folders, preferred first: <dir>/.ta, then the older <dir>/.pi. */
export const PROJECT_DIRS = [".ta", ".pi"];

/** The project's config folder that exists (".ta" wins), else ".ta" for new files. */
export function projectDir(dir: string): string {
	for (const d of PROJECT_DIRS) if (existsSync(join(dir, d))) return join(dir, d);
	return join(dir, PROJECT_DIRS[0]);
}

/** Every existing project config folder of <dir>, preferred first (both are read). */
export function projectDirs(dir: string): string[] {
	return PROJECT_DIRS.map((d) => join(dir, d)).filter((p) => existsSync(p));
}
