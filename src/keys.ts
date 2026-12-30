// keybindings.json (<data folder>/keybindings.json): named actions mapped
// to keys. App actions use the standard ids and defaults; the editor and
// list actions (tui.*) go to pi-tui's own keybindings manager, so an override
// there changes the editor too. /reload re-reads the file.
//
// Ctrl+Q stays the voice key (a voice extension registers it), so ta's
// follow-up default is Alt+Enter on every platform.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getKeybindings, matchesKey, TUI_KEYBINDINGS, KeybindingsManager, setKeybindings } from "@earendil-works/pi-tui";
import { agentDir } from "./config.ts";
import { parseJson } from "./jsonfile.ts";

const win = process.platform === "win32";
const mac = process.platform === "darwin";

/** App actions ta implements, with their default keys. */
export const APP_KEYS: Record<string, { keys: string[]; description: string }> = {
	"app.interrupt": { keys: ["escape"], description: "Cancel or abort" },
	"app.clear": { keys: ["ctrl+c"], description: "Clear editor (twice: quit)" },
	"app.exit": { keys: ["ctrl+d"], description: "Exit when editor is empty" },
	"app.thinking.cycle": { keys: ["shift+tab"], description: "Cycle thinking level" },
	"app.model.cycleForward": { keys: ["ctrl+p"], description: "Cycle to next model" },
	"app.model.cycleBackward": { keys: win ? ["alt+p"] : ["shift+ctrl+p", "alt+p"], description: "Cycle to previous model" },
	"app.model.select": { keys: ["ctrl+l"], description: "Open model selector" },
	"app.tools.expand": { keys: ["ctrl+o"], description: "Toggle tool output" },
	"app.thinking.toggle": { keys: ["ctrl+t"], description: "Toggle thinking blocks" },
	"app.editor.external": { keys: ["ctrl+g"], description: "Open external editor" },
	"app.message.followUp": { keys: ["alt+enter"], description: "Queue follow-up message" },
	"app.message.dequeue": { keys: win ? ["alt+q"] : ["alt+up"], description: "Restore queued messages" },
	"app.clipboard.pasteImage": { keys: win ? ["alt+v", "ctrl+v"] : ["ctrl+v"], description: "Paste an image (or text) from the clipboard" },
	"app.session.new": { keys: [], description: "Start a new session" },
	"app.session.tree": { keys: [], description: "Open session tree" },
	"app.session.fork": { keys: [], description: "Fork current session" },
	"app.session.resume": { keys: [], description: "Resume a session" },
	"app.tree.editLabel": { keys: ["shift+l"], description: "Edit tree label" },
	"app.tree.filter.default": { keys: ["ctrl+d"], description: "Tree filter: default view" },
	"app.tree.filter.userOnly": { keys: ["ctrl+u"], description: "Tree filter: user messages" },
	"app.tree.filter.labeledOnly": { keys: ["ctrl+l"], description: "Tree filter: labelled" },
	"app.tree.filter.all": { keys: ["ctrl+a"], description: "Tree filter: all entries" },
	"app.tree.foldOrUp": { keys: mac ? ["alt+left", "ctrl+left"] : ["ctrl+left", "alt+left"], description: "Fold tree branch or move up" },
	"app.tree.unfoldOrDown": { keys: mac ? ["alt+right", "ctrl+right"] : ["ctrl+right", "alt+right"], description: "Unfold tree branch or move down" },
};

export type AppAction = keyof typeof APP_KEYS;

let app: Record<string, string[]> = {};
let warnings: string[] = [];

export function keybindingsPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), "keybindings.json");
}

const asKeys = (v: unknown): string[] | undefined => (typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

/** Read keybindings.json and apply it (app actions here, tui.* to pi-tui). Returns warnings for the UI. */
export function loadKeybindings(env: NodeJS.ProcessEnv = process.env): string[] {
	warnings = [];
	let user: Record<string, unknown> = {};
	const file = keybindingsPath(env);
	if (existsSync(file)) {
		try {
			user = parseJson(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
		} catch (e) {
			warnings.push(`${file}: ${(e as Error).message}`);
		}
	}
	app = {};
	for (const [id, d] of Object.entries(APP_KEYS)) app[id] = d.keys;
	const tuiUser: Record<string, string[]> = {};
	for (const [id, v] of Object.entries(user)) {
		if (id === "$schema") continue;
		const keys = asKeys(v);
		if (!keys) {
			warnings.push(`keybindings.json: ${id} must be a key or a list of keys`);
			continue;
		}
		if (id in APP_KEYS) app[id] = keys;
		else if (id in TUI_KEYBINDINGS) tuiUser[id] = keys;
		else if (!id.startsWith("app.")) warnings.push(`keybindings.json: unknown action ${id}`);
		// app.* that ta lacks (e.g. app.suspend) are ignored quietly: the file may be shared.
	}
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS as never, tuiUser as never));
	return warnings;
}

/** Keys bound to an action (user's or defaults), e.g. ["ctrl+p"]. */
export function keysFor(action: string): string[] {
	if (!Object.keys(app).length) loadKeybindings();
	return app[action] ?? [];
}

/** Does this input match the action's keys (user's or default)? */
export function isAction(data: string, action: AppAction): boolean {
	if (!Object.keys(app).length) loadKeybindings();
	return (app[action] ?? []).some((k) => matchesKey(data, k as never));
}

/** Keys of an action, for help text ("ctrl+p" -> "Ctrl+P"). */
export function keyText(action: AppAction): string {
	if (!Object.keys(app).length) loadKeybindings();
	const pretty = (k: string) => k.split("+").map((p) => (p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join("+");
	return (app[action] ?? []).map(pretty).join(" / ") || "unbound";
}

/** Current pi-tui manager (tests). */
export function tuiKeys(): KeybindingsManager {
	return getKeybindings();
}
