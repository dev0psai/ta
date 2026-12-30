// Colour themes, rendered with pi-tui's colour functions.
//
// Default: ta's own palette "ta" (teal/amber). Other choices: "dark", "light", or the name of a theme
// file (<data folder>/themes/<name>.json, or --theme / TA_THEME_PATHS). TA_THEME (or the "theme"
// setting) picks one. Older values keep working: "tim" is "ta" (its name before the rename), and
// "pi" means "the theme named in the data folder's settings.json" (e.g. "dark", or "dark/light" =
// by terminal background). Built-in dark/light: the installed theme files when found, else bundled.
// Colour mode (truecolor / 256) follows pi-tui's getTerminalColorMode().

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { loadUserSettings } from "./user-settings.ts";
import { backgroundAnsi, foregroundAnsi, getTerminalColorMode, parseColor } from "@earendil-works/pi-tui";
import { dataDir } from "./naming.ts";
import { parseJson } from "./jsonfile.ts";

/** pi 1.9.1 dark theme (fallback when pi is not installed on the host). */
const BUILTIN_DARK = {
	vars: {
		text: "okhsl(234 3% 89%)",
		muted: "okhsl(229 6% 67%)",
		violet: "okhsl(295 50% 67%)",
		blue: "okhsl(232 54% 67%)",
		green: "okhsl(159 59% 67%)",
		red: "okhsl(20 72% 67%)",
		yellow: "okhsl(83 88% 67%)",
		blueBg: "okhsl(233 41% 24%)",
	},
	colors: {
		accent: "violet",
		border: "okhsl(231 57% 65%)",
		borderAccent: "okhsl(295 53% 64%)",
		borderMuted: "okhsl(229 8% 53%)",
		success: "green",
		error: "red",
		warning: "yellow",
		muted: "muted",
		dim: "okhsl(229 8% 56%)",
		text: "text",
		thinkingText: "okhsl(226 7% 65%)",
		selectedBg: "blueBg",
		userMessageBg: "blueBg",
		userMessageText: "text",
		customMessageBg: "okhsl(295 42% 24%)",
		customMessageText: "muted",
		customMessageLabel: "violet",
		toolPendingBg: "okhsl(229 5% 24%)",
		toolSuccessBg: "okhsl(158 46% 25%)",
		toolErrorBg: "okhsl(19 54% 25%)",
		toolTitle: "text",
		toolOutput: "muted",
		toolDiffAdded: "green",
		toolDiffRemoved: "red",
		toolDiffContext: "muted",
		mdHeading: "yellow",
		mdLink: "blue",
		mdLinkUrl: "muted",
		mdCode: "violet",
		mdCodeBlock: "green",
		mdCodeBlockBorder: "muted",
		mdQuote: "muted",
		mdQuoteBorder: "muted",
		mdHr: "muted",
		mdListBullet: "violet",
		thinkingOff: "okhsl(229 8% 49%)",
		thinkingMinimal: "okhsl(232 20% 52%)",
		thinkingLow: "okhsl(232 45% 54%)",
		thinkingMedium: "okhsl(263 59% 56%)",
		thinkingHigh: "okhsl(295 73% 59%)",
		thinkingXhigh: "okhsl(337 81% 61%)",
		thinkingMax: "okhsl(20 99% 63%)",
	} as Record<string, string>,
};

/** ta's own palette (default). Same token names as the dark/light themes. */
export const BUILTIN_TIM = {
	vars: {
		text: "#d6dde3",
		muted: "#8d97a1",
		dim: "#66707a",
		teal: "#2fc8b4",
		amber: "#e8a33d",
		green: "#5fcf80",
		red: "#ef6f6c",
		blue: "#6aa8f0",
		line: "#3d4650",
	},
	colors: {
		accent: "teal",
		border: "teal",
		borderAccent: "amber",
		borderMuted: "line",
		success: "green",
		error: "red",
		warning: "amber",
		muted: "muted",
		dim: "dim",
		text: "text",
		thinkingText: "dim",
		selectedBg: "#163a36",
		userMessageBg: "",
		userMessageText: "text",
		customMessageBg: "",
		customMessageText: "muted",
		customMessageLabel: "amber",
		toolPendingBg: "",
		toolSuccessBg: "",
		toolErrorBg: "",
		toolTitle: "text",
		toolOutput: "muted",
		toolDiffAdded: "green",
		toolDiffRemoved: "red",
		toolDiffContext: "muted",
		mdHeading: "teal",
		mdLink: "blue",
		mdLinkUrl: "dim",
		mdCode: "amber",
		mdCodeBlock: "green",
		mdCodeBlockBorder: "dim",
		mdQuote: "muted",
		mdQuoteBorder: "dim",
		mdHr: "dim",
		mdListBullet: "teal",
		thinkingOff: "line",
		thinkingMinimal: "#35605b",
		thinkingLow: "#2a8f84",
		thinkingMedium: "teal",
		thinkingHigh: "amber",
		thinkingXhigh: "#f08a4b",
		thinkingMax: "red",
	} as Record<string, string>,
};

type ThemeJson = { name?: string; vars?: Record<string, string>; colors: Record<string, string> };

/** Background tokens (pi: slot "background"). */
const BG_TOKENS = new Set(["selectedBg", "userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg", "searchMatchBg", "scrollbarTrack", "scrollbarThumb"]);

function resolve(value: string, vars: Record<string, string>, seen = new Set<string>()): string {
	if (value === "" || value.startsWith("#") || /^ok(lch|hsl)\(/i.test(value) || /^\d+$/.test(value)) return value;
	if (seen.has(value) || !(value in vars)) return value;
	seen.add(value);
	return resolve(vars[value], vars, seen);
}

/** Installed releases' built-in theme folders in the data folder, newest first. */
function piThemeDirs(agentDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	// --theme paths first; --no-themes skips the user's themes folder (built-ins stay).
	const out = [...(env.TA_THEME_PATHS ?? "").split(delimiter).filter(Boolean)];
	if (env.TA_NO_THEMES !== "1") out.push(join(agentDir, "themes"));
	const rel = join(agentDir, "install", "releases");
	if (existsSync(rel)) {
		for (const v of readdirSync(rel).sort().reverse()) out.push(join(rel, v, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "modes", "interactive", "theme"));
	}
	return out;
}

/** Themes a user can pick (ctx.ui.getAllThemes): the built-ins, then theme files, first one of a name wins. */
export function listThemes(agentDir = dataDir(), env: NodeJS.ProcessEnv = process.env): Array<{ name: string; path: string | undefined }> {
	const out = new Map<string, string | undefined>([["ta", undefined], ["dark", undefined]]);
	for (const d of piThemeDirs(agentDir, env)) {
		let files: string[] = [];
		try {
			files = readdirSync(d).filter((f) => f.endsWith(".json"));
		} catch {
			continue;
		}
		for (const f of files) {
			const name = f.slice(0, -5);
			if (!out.has(name)) out.set(name, join(d, f));
		}
	}
	return [...out].map(([name, path]) => ({ name, path }));
}

/** Pick "dark"/"light" for the auto setting ("dark/light"): COLORFGBG, else dark. */
function autoName(setting: string, env: NodeJS.ProcessEnv): string {
	const [dark, light] = setting.split("/");
	const bg = Number((env.COLORFGBG ?? "").split(";").pop());
	const isLight = Number.isFinite(bg) && (bg === 7 || bg === 15);
	return (isLight ? light : dark) || "dark";
}

export function loadThemeJson(agentDir: string, env: NodeJS.ProcessEnv = process.env): { name: string; json: ThemeJson; source: string } {
	let name = env.TA_THEME || loadUserSettings(env).theme || "ta";
	if (name === "ta" || name === "tim") return { name: "ta", json: BUILTIN_TIM, source: "builtin" };
	if (name === "pi") {
		name = "";
		try {
			name = (parseJson(readFileSync(join(agentDir, "settings.json"), "utf8")) as { theme?: string }).theme ?? "";
		} catch {}
	}
	name = name || "dark";
	if (name.includes("/")) name = autoName(name, env);
	for (const dir of piThemeDirs(agentDir, env)) {
		// A --theme path may be the .json file itself.
		if (dir.endsWith(".json")) {
			if (basename(dir, ".json") !== name) continue;
			try {
				return { name, json: parseJson(readFileSync(dir, "utf8")) as ThemeJson, source: dir };
			} catch {
				continue;
			}
		}
		const f = join(dir, `${name}.json`);
		if (existsSync(f)) {
			try {
				return { name, json: parseJson(readFileSync(f, "utf8")) as ThemeJson, source: f };
			} catch {}
		}
	}
	return { name: "dark", json: BUILTIN_DARK, source: "builtin" };
}

/** A theme by name, as listed by listThemes: the built-ins, or a theme file in the data folder. */
export function themeByName(name: string, agentDir = dataDir(), env: NodeJS.ProcessEnv = process.env): Theme | undefined {
	if (name === "ta" || name === "tim") return new Theme(BUILTIN_TIM, "ta", "builtin");
	if (name === "dark") return new Theme(BUILTIN_DARK, "dark", "builtin");
	const hit = listThemes(agentDir, env).find((t) => t.name === name);
	if (!hit?.path) return undefined;
	try {
		return new Theme(parseJson(readFileSync(hit.path, "utf8")) as ThemeJson, name, hit.path);
	} catch {
		return undefined;
	}
}

export class Theme {
	name = "dark";
	source = "builtin";
	json: ThemeJson;
	private fgs = new Map<string, string>();
	private bgs = new Map<string, string>();

	constructor(json: ThemeJson, name = "dark", source = "builtin", mode = getTerminalColorMode()) {
		this.json = json;
		this.apply(json, name, source, mode);
	}

	/** Replace the colours in place (ctx.ui.setTheme): components keep this Theme object, so new
	 *  output uses the new colours; lines already drawn keep theirs until they are redrawn. */
	apply(json: ThemeJson, name = this.name, source = this.source, mode = getTerminalColorMode()): void {
		this.name = name;
		this.source = source;
		this.json = json;
		this.fgs.clear();
		this.bgs.clear();
		const vars = json.vars ?? {};
		// Fill tokens missing from older/custom themes with pi 1.9.1 dark values.
		const colors = { ...BUILTIN_DARK.colors, ...json.colors };
		const allVars = { ...BUILTIN_DARK.vars, ...vars };
		for (const [token, raw] of Object.entries(colors)) {
			const v = resolve(raw, allVars);
			const bg = BG_TOKENS.has(token);
			if (v === "") {
				(bg ? this.bgs : this.fgs).set(token, bg ? "\x1b[49m" : "\x1b[39m");
				continue;
			}
			try {
				const c = parseColor(v);
				(bg ? this.bgs : this.fgs).set(token, bg ? backgroundAnsi(c, mode) : foregroundAnsi(c, mode));
			} catch {
				/* unparseable value: token falls back to plain text */
			}
		}
	}

	fg(token: string, s: string): string {
		const a = this.fgs.get(token);
		return a ? `${a}${s}\x1b[39m` : s;
	}

	bg(token: string, s: string): string {
		const a = this.bgs.get(token);
		return a ? `${a}${s}\x1b[49m` : s;
	}

	bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
	italic = (s: string) => `\x1b[3m${s}\x1b[23m`;
	underline = (s: string) => `\x1b[4m${s}\x1b[24m`;
	strikethrough = (s: string) => `\x1b[9m${s}\x1b[29m`;
	dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
}

let current: Theme | undefined;

/** The theme for this process (loaded once). */
export function getTheme(agentDir = dataDir(), env: NodeJS.ProcessEnv = process.env): Theme {
	if (!current) {
		const t = loadThemeJson(agentDir, env);
		current = new Theme(t.json, t.name, t.source);
	}
	return current;
}

/** For tests. */
export function setTheme(t: Theme | undefined): void {
	current = t;
}
