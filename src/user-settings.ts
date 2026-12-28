// tim-agent's own settings: ~/.config/tim-agent/settings.json (TIM_AGENT_SETTINGS
// overrides the path). Written by /settings, /scoped-models and /trust; the
// LiteLLM key from /login goes to auth.json next to it (mode 600).
// Environment variables still win over the file.

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfigDir } from "./naming.ts";

export interface UserSettings {
	theme?: string; // "tim" | "pi" | a pi theme name
	defaultModel?: string;
	defaultThinking?: string;
	updateCheck?: boolean;
	/** Models Ctrl+P cycles through (empty/absent: all). */
	scopedModels?: string[];
	/** Folders whose project resources (.pi/prompts, .pi/mcp.json) load. */
	trustedProjects?: string[];
	/** MCP servers turned off in tim-agent (pi's mcp.json stays untouched). */
	mcpDisabled?: string[];
	/** pi's steeringMode / followUpMode: deliver queued messages one at a time (default) or all together. */
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	/** pi's modelThinkingLevels: default thinking per model alias, e.g. { "qwen-fast": "off" }. */
	modelThinkingLevels?: Record<string, string>;
	/** OSC 9;4 progress in the terminal tab while working (pi's terminal.showTerminalProgress). */
	terminalProgress?: boolean;
	/** Ask for a summary of the branch you leave in /tree (pi's branchSummary); default true. */
	branchSummary?: boolean;
	/** Screen mode (pi's tuiMode): "regular" (terminal scrollback) or "fullscreen" (own scrollable view). */
	tuiMode?: "regular" | "fullscreen";
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.TIM_AGENT_CONFIG_DIR || defaultConfigDir();
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.TIM_AGENT_SETTINGS || join(configDir(env), "settings.json");
}

export function loadUserSettings(env: NodeJS.ProcessEnv = process.env): UserSettings {
	try {
		return JSON.parse(readFileSync(settingsPath(env), "utf8")) as UserSettings;
	} catch {
		return {};
	}
}

export function saveUserSettings(patch: Partial<UserSettings>, env: NodeJS.ProcessEnv = process.env): UserSettings {
	const next = { ...loadUserSettings(env), ...patch };
	for (const k of Object.keys(next) as Array<keyof UserSettings>) if (next[k] === undefined) delete next[k];
	const p = settingsPath(env);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, `${JSON.stringify(next, null, 2)}\n`);
	// tsm (and ta versions before the rename) read ~/.config/tim-agent/settings.json: keep it in
	// step while that folder exists, so a theme picked here still reaches them.
	if (!env.TIM_AGENT_SETTINGS && !env.TIM_AGENT_CONFIG_DIR) {
		const legacy = join(homedir(), ".config", "tim-agent", "settings.json");
		if (legacy !== p && existsSync(dirname(legacy))) {
			try {
				writeFileSync(legacy, `${JSON.stringify(next, null, 2)}\n`);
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
		const k = (JSON.parse(readFileSync(authPath(env), "utf8")) as { litellm?: { apiKey?: string } }).litellm?.apiKey;
		return k || undefined;
	} catch {
		return undefined;
	}
}

export function saveApiKey(key: string, env: NodeJS.ProcessEnv = process.env): string {
	const p = authPath(env);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, `${JSON.stringify({ litellm: { apiKey: key } }, null, 2)}\n`, { mode: 0o600 });
	chmodSync(p, 0o600);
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
	// -a / -na for this run (pi --approve / --no-approve).
	if (env.TIM_AGENT_TRUST === "1") return true;
	if (env.TIM_AGENT_TRUST === "0") return false;
	if ((loadUserSettings(env).trustedProjects ?? []).includes(cwd)) return true;
	// pi's own trust decisions (<agent dir>/trust.json: { "<folder>": true|false }).
	try {
		const dir = env.TIM_AGENT_PI_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		const t = JSON.parse(readFileSync(join(dir, "trust.json"), "utf8")) as Record<string, unknown>;
		if (typeof t[cwd] === "boolean") return t[cwd] === true;
	} catch {
		/* no trust.json */
	}
	// pi's defaultProjectTrust (agent-dir settings only): "always" trusts undecided folders.
	return defaultProjectTrust(env) === "always";
}

/** pi's defaultProjectTrust: ask (default) | always | never, from the agent dir's settings.json. */
export function defaultProjectTrust(env: NodeJS.ProcessEnv = process.env): "ask" | "always" | "never" {
	try {
		const dir = env.TIM_AGENT_PI_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		const v = (JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { defaultProjectTrust?: string }).defaultProjectTrust;
		return v === "always" || v === "never" ? v : "ask";
	} catch {
		return "ask";
	}
}

/** True when the folder's trust was decided (tim-agent list, pi's trust.json, -a/-na). */
export function trustDecided(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.TIM_AGENT_TRUST === "1" || env.TIM_AGENT_TRUST === "0") return true;
	if ((loadUserSettings(env).trustedProjects ?? []).includes(cwd)) return true;
	try {
		const dir = env.TIM_AGENT_PI_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		return typeof (JSON.parse(readFileSync(join(dir, "trust.json"), "utf8")) as Record<string, unknown>)[cwd] === "boolean";
	} catch {
		return false;
	}
}

export function setTrusted(cwd: string, on: boolean, env: NodeJS.ProcessEnv = process.env): void {
	const cur = new Set(loadUserSettings(env).trustedProjects ?? []);
	if (on) cur.add(cwd);
	else cur.delete(cwd);
	saveUserSettings({ trustedProjects: [...cur].sort() }, env);
}
