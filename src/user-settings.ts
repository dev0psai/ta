// ta's own settings: ~/.config/ta/settings.json (TA_SETTINGS
// overrides the path). Written by /settings, /scoped-models and /trust; the
// LiteLLM key from /login goes to auth.json next to it (mode 600).
// Environment variables still win over the file.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { dataDir, defaultConfigDir } from "./naming.ts";
import { parseJson, readJsonObject, updateJsonFile, writeJsonFile } from "./jsonfile.ts";

export interface UserSettings {
	/** Provider whose models are shown and typed without a prefix ("main"); default "litellm". */
	homeProvider?: string;
	theme?: string; // "ta" (default) | "dark" | "light" | a theme file name ("tim" and "pi": older values, still read)
	defaultModel?: string;
	defaultThinking?: string;
	updateCheck?: boolean;
	/** Models Ctrl+P cycles through (empty/absent: all). */
	scopedModels?: string[];
	/** Folders whose project resources (.ta/ or .pi/ prompts, mcp.json) load. */
	trustedProjects?: string[];
	/** MCP servers turned off in ta (mcp.json itself stays untouched). */
	mcpDisabled?: string[];
	/** steeringMode / followUpMode: deliver queued messages one at a time (default) or all together. */
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	/** modelThinkingLevels: default thinking per model alias, e.g. { "qwen-fast": "off" }. */
	modelThinkingLevels?: Record<string, string>;
	/** OSC 9;4 progress in the terminal tab while working (terminal.showTerminalProgress). */
	terminalProgress?: boolean;
	/** Ask for a summary of the branch you leave in /tree (branchSummary); default true. */
	branchSummary?: boolean;
	/** Screen mode (tuiMode): "regular" (terminal scrollback) or "fullscreen" (own scrollable view). */
	tuiMode?: "regular" | "fullscreen";
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.TA_CONFIG_DIR || defaultConfigDir();
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.TA_SETTINGS || join(configDir(env), "settings.json");
}

export function loadUserSettings(env: NodeJS.ProcessEnv = process.env): UserSettings {
	try {
		return parseJson(readFileSync(settingsPath(env), "utf8")) as UserSettings;
	} catch {
		return {};
	}
}

export function saveUserSettings(patch: Partial<UserSettings>, env: NodeJS.ProcessEnv = process.env): UserSettings {
	const p = settingsPath(env);
	// Locked, and throws on a file it cannot read rather than saving only this change over it.
	const next = updateJsonFile<UserSettings>(p, (cur) => {
		const n = { ...cur, ...patch };
		for (const k of Object.keys(n) as Array<keyof UserSettings>) if (n[k] === undefined) delete n[k];
		return n;
	});
	// tsm (and ta versions before the rename) read ~/.config/tim-agent/settings.json: keep it in
	// step while that folder exists, so a theme picked here still reaches them.
	if (!env.TA_SETTINGS && !env.TA_CONFIG_DIR) {
		const legacy = join(homedir(), ".config", "tim-agent", "settings.json");
		if (legacy !== p && existsSync(dirname(legacy))) {
			try {
				writeJsonFile(legacy, next);
			} catch {}
		}
	}
	return next;
}

// ---- /login, /logout ------------------------------------------------------

export function authPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(configDir(env), "auth.json");
}

/** API key saved by /login, if any. */
export function savedApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
	try {
		const k = (parseJson(readFileSync(authPath(env), "utf8")) as { litellm?: { apiKey?: string } }).litellm?.apiKey;
		return k || undefined;
	} catch {
		return undefined;
	}
}

export function saveApiKey(key: string, env: NodeJS.ProcessEnv = process.env): string {
	const p = authPath(env);
	// Keep anything else in the file; refuse to replace one that does not parse.
	updateJsonFile<Record<string, unknown>>(p, (cur) => ({ ...cur, litellm: { ...((cur.litellm as object | undefined) ?? {}), apiKey: key } }), 0o600);
	return p;
}

export function removeApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
	const p = authPath(env);
	if (!existsSync(p)) return false;
	rmSync(p);
	return true;
}

// ---- /trust ------------------------------------------------------------------

export function isTrusted(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
	// -a / -na for this run (--approve / --no-approve).
	if (env.TA_TRUST === "1") return true;
	if (env.TA_TRUST === "0") return false;
	if ((loadUserSettings(env).trustedProjects ?? []).includes(cwd)) return true;
	// Trust decisions in the data folder (trust.json: { "<folder>": true|false }).
	try {
		const dir = dataDir(env);
		const t = parseJson(readFileSync(join(dir, "trust.json"), "utf8")) as Record<string, unknown>;
		if (typeof t[cwd] === "boolean") return t[cwd] === true;
	} catch {
		/* no trust.json */
	}
	// defaultProjectTrust (data-folder settings only): "always" trusts undecided folders.
	return defaultProjectTrust(env) === "always";
}

/** defaultProjectTrust: ask (default) | always | never, from the data folder's settings.json. */
export function defaultProjectTrust(env: NodeJS.ProcessEnv = process.env): "ask" | "always" | "never" {
	try {
		const dir = dataDir(env);
		const v = (parseJson(readFileSync(join(dir, "settings.json"), "utf8")) as { defaultProjectTrust?: string }).defaultProjectTrust;
		return v === "always" || v === "never" ? v : "ask";
	} catch {
		return "ask";
	}
}

/** True when the folder's trust was decided (ta's list, the data folder's trust.json, -a/-na). */
export function trustDecided(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.TA_TRUST === "1" || env.TA_TRUST === "0") return true;
	if ((loadUserSettings(env).trustedProjects ?? []).includes(cwd)) return true;
	try {
		const dir = dataDir(env);
		return typeof (parseJson(readFileSync(join(dir, "trust.json"), "utf8")) as Record<string, unknown>)[cwd] === "boolean";
	} catch {
		return false;
	}
}

export function setTrusted(cwd: string, on: boolean, env: NodeJS.ProcessEnv = process.env): void {
	updateJsonFile<UserSettings>(settingsPath(env), (s) => {
		const cur = new Set(s.trustedProjects ?? []);
		if (on) cur.add(cwd);
		else cur.delete(cwd);
		return { ...s, trustedProjects: [...cur].sort() };
	});
}
