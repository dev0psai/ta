// Names: the program is "ta" (it was "tim-agent"). Old names keep working.
//
// Environment: TA_* is the documented prefix. The code reads TIM_AGENT_*; at start every TA_X is
// copied to TIM_AGENT_X (TA_ wins when both are set), so both prefixes work everywhere, and child
// processes / relaunches inherit both. Config: ~/.config/ta, filled once from ~/.config/tim-agent
// (the old folder is left in place for older ta versions and for tsm, which reads its theme there).

import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const NAME = "ta";
const NEW = "TA_";
const OLD = "TIM_AGENT_";

/** TA_X -> TIM_AGENT_X for every TA_ variable (in place). Returns the names it mapped. */
export function mapEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const mapped: string[] = [];
	for (const [k, v] of Object.entries(env)) {
		if (!k.startsWith(NEW) || v === undefined) continue;
		env[OLD + k.slice(NEW.length)] = v;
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
