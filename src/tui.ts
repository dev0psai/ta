// Full-screen interactive mode on pi-tui (main screen, terminal keeps scrollback).
//
// Layout: transcript (markdown answers, one dim line per tool call, notices),
// a spinner while working, the editor, and a footer with model, context use,
// queue size and the ai-quota lanes.
//
// Typing while the agent works queues the message: Enter steers (delivered
// after the current tool batch), Alt+Enter queues a follow-up (after
// the run would stop). Esc aborts the run; Ctrl+C clears the editor, twice
// quits; Ctrl+D on an empty editor quits. /model without an argument opens a
// picker. With TA_CONFIRM=1, risky commands open a y/n dialog.

import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import {
	CombinedAutocompleteProvider,
	Container,
	Editor,
	Image,
	type EditorTheme,
	Loader,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	ProcessTerminal,
	SelectList,
	type SelectListTheme,
	Spacer,
	Text,
	TruncatedText,
	isViewportTUI,
	ScrollView,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	truncateToWidth,
	VStack,
} from "@earendil-works/pi-tui";
import { isSummaryMessage } from "./compaction.ts";

/**
 * pi-tui's full-screen TUI turns mouse reporting on in beforeTerminalStart(),
 * before terminal.start() puts the console in raw / VT-input mode. On Windows,
 * ConPTY only forwards a mouse-mode DECSET to the host terminal once VT input
 * is on, so that first request is dropped: the host (Windows Terminal, tsm,
 * herdr) never sends wheel events and the transcript cannot be scrolled with
 * the mouse. Send the same request again right after start. Elsewhere it is
 * already on, so nothing changes. (Found on Windows Terminal; see microsoft/terminal#4856.)
 */
const MOUSE_ALL = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h";
const MOUSE_BUTTONS = "\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h";
export function windowsMouseResend(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
	if (platform !== "win32") return "";
	const term = (env.TERM || "").toLowerCase();
	// Same choice pi-tui makes: multiplexers get button motion only.
	const mux = env.TMUX !== undefined || env.ZELLIJ !== undefined || env.STY !== undefined || term.startsWith("tmux") || term.startsWith("screen");
	return mux ? MOUSE_BUTTONS : MOUSE_ALL;
}
class AltScreen extends TuiAltScreen {
	protected override afterTerminalStart(): void {
		super.afterTerminalStart();
		const seq = windowsMouseResend();
		if (seq) this.terminal.write(seq);
	}
}
import { agentDir, piSettings, sessionsRoot as sessionsRootOf } from "./config.ts";
import { matchPatterns } from "./args.ts";
import { availablePlugins, pluginSpecs, resolvePlugin, savePluginSpecs } from "./pi-ext.ts";
import { Runtime, type RunOptions } from "./run.ts";
import { mermaidMode, renderMermaid } from "./mermaid.ts";
import { getTheme, themeByName } from "./theme.ts";
import { checkUpdate, compareVersions, latestRelease, REPO, runningPackage, watchUpdates } from "./update.ts";
import { expandAttachments, leadingPath, imageBlock, phoneImages, type ImageBlock } from "./attach.ts";
import { ensurePngTranscoder } from "./imgconv.ts";
import { getKeybindings as getTuiKeybindings, getNativeClipboard, isKeyRelease, setCapabilityOverrides, type EditorComponent } from "@earendil-works/pi-tui";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ago, changelog, changelogSince, copyToClipboard, exportSession, hotkeysText, listSessions, sessionLabel, treeRows } from "./commands.ts";
import { cwdDirName, SessionStore, unlockSession } from "./session.ts";
import { brewOf, cleanupKegs, currentPackageDir, relaunchArgs, retireOldFormula, selfUpdate } from "./selfupdate.ts";
import { isAction, keybindingsPath, keysFor, keyText, loadKeybindings } from "./keys.ts";
import { login as mcpLogin, logout as mcpLogout } from "./mcp-oauth.ts";
import { defaultProjectTrust, isTrusted, trustDecided, loadUserSettings, removeApiKey, saveApiKey, saveUserSettings, settingsPath, setTrusted } from "./user-settings.ts";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { TsmEvents } from "./tsm-events.ts";
import { TerminalReporter, relaunchSequence, tsmCanRelaunch } from "./terminal.ts";
import { registerInstance, unregisterInstance } from "./instances.ts";
import { bugTitle, buildBugReport, isStrangeError, reportFile, transcriptTail } from "./bugreport.ts";

/** Current git branch of a directory ("detached" on a detached HEAD), null outside a repo. */
function gitBranchOf(cwd: string): string | null {
	try {
		const b = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim();
		return b || null;
	} catch {
		return null;
	}
}

// Every colour comes from the theme (theme.ts): the standard tokens for the
// same element. The short names below are roles, not literal colours.
const th = getTheme();
/** ta's own layout (default theme "ta"). Any other theme (dark, light, a theme file) gives the boxed look. */
const TIM = th.name === "ta"; // ta's own look (status lines, rails, spinner) vs boxed tool blocks
const SPINNER = TIM ? { frames: ["◐", "◓", "◑", "◒"], intervalMs: 120 } : undefined;
const dim = (s: string) => th.fg("dim", s);
const bold = th.bold;
const italic = th.italic;
const red = (s: string) => th.fg("error", s);
const green = (s: string) => th.fg("success", s);
const yellow = (s: string) => th.fg("warning", s);
const cyan = (s: string) => th.fg("accent", s);
const magenta = (s: string) => th.fg("customMessageLabel", s);
const gray = (s: string) => th.fg("muted", s);

const selectTheme: SelectListTheme = {
	selectedPrefix: (s) => th.fg("accent", s),
	selectedText: (s) => th.fg("accent", s),
	description: (s) => th.fg("muted", s),
	scrollInfo: (s) => th.fg("muted", s),
	noMatch: (s) => th.fg("muted", s),
};
const editorTheme: EditorTheme = { borderColor: (s) => th.fg("borderMuted", s), selectList: selectTheme };
const mdTheme: MarkdownTheme = {
	heading: (s) => th.fg("mdHeading", s),
	link: (s) => th.fg("mdLink", s),
	linkUrl: (s) => th.fg("mdLinkUrl", s),
	code: (s) => th.fg("mdCode", s),
	codeBlock: (s) => th.fg("mdCodeBlock", s),
	codeBlockBorder: (s) => th.fg("mdCodeBlockBorder", s),
	quote: (s) => th.fg("mdQuote", s),
	quoteBorder: (s) => th.fg("mdQuoteBorder", s),
	hr: (s) => th.fg("mdHr", s),
	listBullet: (s) => th.fg("mdListBullet", s),
	bold: th.bold,
	italic: th.italic,
	strikethrough: th.strikethrough,
	underline: th.underline,
};

/** Slash commands built into the TUI (autocomplete + dispatch). Exported for the surface test. */
export const COMMANDS = [
	{ name: "model", description: "switch model (no argument: picker)", argumentHint: "[alias]" },
	{ name: "thinking", description: "set thinking level", argumentHint: "off|low|medium|high|max" },
	{ name: "compact", description: "summarize older context now", argumentHint: "[focus]" },
	{ name: "context", description: "show context use" },
	{ name: "plugins", description: "list, enable or disable extensions", argumentHint: "[on|off <name>]" },
	{ name: "name", description: "set the session name", argumentHint: "<name>" },
	{ name: "session", description: "show session id and file" },
	{ name: "update", description: "install the latest ta and reopen this session with it", argumentHint: "[--force]" },
	{ name: "version", description: "show version, install path and whether a newer release exists" },
	{ name: "new", description: "start a new session" },
	{ name: "resume", description: "open another session (picker; 'all' = every folder)", argumentHint: "[all|id]" },
	{ name: "tree", description: "move to another point of this session (branches)" },
	{ name: "fork", description: "new session from an earlier message of this one" },
	{ name: "clone", description: "copy this session into a new one, same position" },
	{ name: "import", description: "open a session file (.jsonl)", argumentHint: "<path>" },
	{ name: "copy", description: "copy the last answer to the clipboard" },
	{ name: "export", description: "save this session as HTML (default) or .jsonl", argumentHint: "[path]" },
	{ name: "share", description: "upload this session as a secret GitHub gist (HTML)" },
	{ name: "bug", description: "open a public GitHub issue for ta (shows it and asks first)", argumentHint: "[description]" },
	{ name: "reload", description: "reload rules files, skills, templates, plugins, MCP servers" },
	{ name: "hotkeys", description: "show keyboard shortcuts" },
	{ name: "changelog", description: "show the latest release notes" },
	{ name: "settings", description: "theme, default model and thinking, update check" },
	{ name: "scoped-models", description: "choose the models Ctrl+P cycles through" },
	{ name: "mcp", description: "MCP servers: status, on/off, reconnect", argumentHint: "[on|off|reconnect <name>]" },
	{ name: "trust", description: "load this folder's .pi/prompts and .pi/mcp.json", argumentHint: "[off]" },
	{ name: "login", description: "sign in to a model provider (or save a LiteLLM key)" },
	{ name: "logout", description: "remove the key saved by /login" },
	{ name: "litellm", description: "models the LiteLLM proxy serves (/v1/models)" },
	{ name: "llama", description: "llama.cpp router: load or unload models (/login llama.cpp first)" },
	{ name: "quit", description: "exit" },
];

/** Session id for display: the first 8 chars are a timestamp and collide for sessions made together, so add the tail. */
export function shortId(id: string): string {
	return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

/** Where this ta runs from (the package dir), to tell installs apart. */
/**
 * The package dir this ta runs from. fileURLToPath, not URL.pathname: on Windows the
 * pathname is "/C:/Users/…", so /update's relaunch ran node on a file that does not
 * exist and the pane fell back to the shell (Windows, 2026-12-28).
 */
/**
 * A "Cannot find module" for a file of this very install that is gone from disk: the keg or
 * package folder was deleted while the tab ran (not a missing dependency of a plugin).
 */
export function kegVanished(msg: string, dir: string = installDir()): boolean {
	if (!/Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ENOENT/.test(msg)) return false;
	const m = /(\/[^\s'"]*?\/(?:Cellar\/ta|Cellar\/tim-agent|node_modules\/ta)\/)/.exec(msg) ?? /([A-Za-z]:\\[^\s'"]*?\\node_modules\\ta\\)/.exec(msg);
	if (!m && !msg.includes(dir)) return false;
	// The running package's own files are gone (the keg directory no longer exists).
	return !existsSync(join(dir, "package.json"));
}

export function installDir(url: string = import.meta.url): string {
	// PI_PACKAGE_DIR / TA_PACKAGE_DIR (pi): the package folder, for Nix/Guix store paths.
	const forced = process.env.TA_PACKAGE_DIR || process.env.PI_PACKAGE_DIR;
	if (forced) return forced.replace(/[\\/]$/, "");
	return fileURLToPath(new URL("..", url)).replace(/[\\/]$/, "");
}

/** /model gets an inline list of models while typing, filtered by the typed prefix. */
export function modelCommands<T extends { name: string }>(cmds: T[], ids: () => string[], current: () => string) {
	return cmds.map((c) =>
		c.name !== "model"
			? c
			: {
					...c,
					getArgumentCompletions: (prefix: string) => {
						const q = prefix.trim().toLowerCase().replace(/^litellm\//, "");
						// An exact name: no list, so Enter runs the command instead of only completing it.
						if (q && ids().some((id) => id.toLowerCase() === q)) return null;
						const items = ids()
							.filter((id) => id.toLowerCase().includes(q))
							.map((id) => ({ value: id, label: id, description: id === current() ? "current" : undefined }));
						return items.length ? items : null;
					},
				},
	);
}

/** One-line summary of a tool call for the transcript. */
export function toolLine(name: string, args: Record<string, unknown>): string {
	const q = (x: unknown) => JSON.stringify(String(x));
	const v =
		name === "bash" || name === "powershell"
			? String(args.command ?? "")
			: name === "codemode"
				? (String(args.code ?? "").split("\n").find((l) => l.trim() && !l.startsWith("// @options:")) ?? "").trim()
				: name === "grep"
					? [q(args.pattern), args.glob ? `--glob ${args.glob}` : "", args.path ?? ""].filter(Boolean).join(" ")
					: name === "find"
						? [String(args.pattern ?? ""), args.path ?? ""].filter(Boolean).join(" ")
						: name === "ls"
							? String(args.path ?? ".")
							: String(args.path ?? "");
	return `${name} ${v.split("\n")[0]}`;
}

/** tim layout: tool name in accent, then the command or path. */
export function timToolLabel(line: string): string {
	const sp = line.indexOf(" ");
	return sp > 0 ? `${th.fg("accent", th.bold(line.slice(0, sp)))}${th.fg("toolTitle", line.slice(sp))}` : th.fg("accent", th.bold(line));
}

/** tim layout: status dot + label + time on one line, output on a dim rail below. */
export function timToolBlock(label: string, body: string[], isError: boolean): string {
	const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
	const took = body.filter((l) => /^Took /.test(strip(l))).map((l) => strip(l).slice(5));
	const rest = body.filter((l) => strip(l) !== "" && !/^Took /.test(strip(l)));
	const head = `${th.fg(isError ? "error" : "success", isError ? "✗" : "●")} ${label}${took.length ? th.fg("dim", ` · ${took[0]}`) : ""}`;
	return [head, ...rest.map((l) => `${th.fg("borderMuted", "│")} ${l}`)].join("\n");
}

/** True for text that is mostly undecodable or control bytes (a decoded binary file). */
export function looksBinary(t: string): boolean {
	const sample = t.slice(0, 4000);
	if (!sample) return false;
	let bad = 0;
	for (const ch of sample) if (ch === "\uFFFD" || /[\x00-\x08\x0e-\x1f\x7f]/.test(ch)) bad++;
	return bad / sample.length > 0.1;
}

/**
 * Tool block body: bash shows the last 5 output lines,
 * read/write the first 10, edit a -/+ diff; then "Took Xs". Each line is cut
 * to the width so the preview never wraps past its line budget.
 */
export function toolBody(
	name: string,
	args: Record<string, unknown>,
	output: string,
	o: { isError: boolean; ms: number; width: number },
): string[] {
	// Control bytes from binary output would move the cursor and corrupt the screen.
	const clean = (l: string) => l.replace(/\t/g, "   ").replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, "\uFFFD");
	const cut = (l: string) => truncateToWidth(clean(l), Math.max(10, o.width));
	const out: string[] = [];
	if (looksBinary(output)) {
		out.push("", th.fg("muted", `[binary output, ${output.length} chars - not shown]`), ...(o.ms >= 0 ? ["", th.fg("muted", `Took ${(o.ms / 1000).toFixed(1)}s`)] : []));
		return out;
	}
	const lines = (t: string) => t.replace(/\s+$/, "").split("\n");
	if (o.isError) {
		const l = lines(output).slice(0, 5);
		out.push("", ...l.map((x) => th.fg("error", cut(x))));
	} else if (name === "bash") {
		// The model gets "[exit 0]"; the preview hides it on success.
		const shown = output.replace(/\s*\[exit 0\]\s*$/, "").trim();
		const l = shown ? lines(shown) : [];
		if (l.length) {
			out.push("");
			if (l.length > 5) out.push(th.fg("muted", `... (${l.length - 5} earlier lines)`));
			out.push(...l.slice(-5).map((x) => th.fg("toolOutput", cut(x))));
		}
	} else if (name === "codemode") {
		// Script lines, then what came back (without the "Script completed / Wall time / Output:" header).
		const code = lines(String(args.code ?? "")).filter((x) => x.trim());
		const res = lines(output.replace(/^Script completed\nWall time [\d.]+ seconds\nOutput:\n/, ""));
		out.push("", ...code.slice(0, 6).map((x) => th.fg("muted", cut(x))));
		if (code.length > 6) out.push(th.fg("muted", `... (${code.length - 6} more script lines)`));
		if (res.join("").trim()) {
			out.push("", ...res.slice(0, 8).map((x) => th.fg("toolOutput", cut(x))));
			if (res.length > 8) out.push(th.fg("muted", `... (${res.length - 8} more lines)`));
		}
	} else if (name === "read" || name === "write") {
		const src = name === "read" ? output : String(args.content ?? "");
		const l = src ? lines(src) : [];
		if (l.length) {
			out.push("", ...l.slice(0, 10).map((x) => th.fg("toolOutput", cut(x))));
			if (l.length > 10) out.push(th.fg("muted", `... (${l.length - 10} more lines)`));
		}
	} else if (name === "edit") {
		const list = [...((args.edits as Array<{ old_text?: string; new_text?: string }>) ?? []), ...(args.old_text !== undefined ? [{ old_text: String(args.old_text), new_text: String(args.new_text ?? "") }] : [])];
		const all = list.flatMap((e, k) => [
			...(k ? [th.fg("muted", "…")] : []),
			...lines(String(e.old_text ?? "")).map((x) => th.fg("toolDiffRemoved", cut(`-${x}`))),
			...lines(String(e.new_text ?? "")).map((x) => th.fg("toolDiffAdded", cut(`+${x}`))),
		]);
		out.push("", ...all.slice(0, 16));
		if (all.length > 16) out.push(th.fg("muted", `... (${all.length - 16} more diff lines)`));
	}
	if (o.ms >= 0) out.push("", th.fg("muted", `Took ${(o.ms / 1000).toFixed(1)}s`));
	return out;
}

/** Running tool: elapsed ("12s", "2m05s") and the last 3 non-empty output lines, cut to width. */
export function runningLines(live: string, ms: number, width: number): { elapsed: string; tail: string[] } {
	const sec = Math.floor(ms / 1000);
	const elapsed = sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
	const clean = (l: string) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\t/g, "   ").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
	// Progress bars redraw with \r: keep what is after the last one.
	const lines = live.split("\n").map((l) => clean(l.split("\r").filter(Boolean).pop() ?? "")).filter((l) => l.trim());
	return { elapsed, tail: lines.slice(-3).map((l) => truncateToWidth(l, Math.max(10, width))) };
}

/** Footer text: model · context · queue · quota, truncated to width. */
export function footerText(o: { model: string; thinking: string; used: number; window: number; queued: number; quota: string; measured?: boolean; update?: string }, width: number): string {
	const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
	const pct = o.window ? Math.round((o.used / o.window) * 100) : 0;
	// "~" = estimate (prompt + tool schemas, before the first reply measured it).
	const ctx = `${o.measured === false ? "~" : ""}${k(o.used)}/${k(o.window)} ${pct}%`;
	const parts = [`${o.model}${o.thinking !== "off" ? ` ${o.thinking}` : ""}`, pct >= 80 ? yellow(ctx) : ctx];
	if (o.queued) parts.push(magenta(`${o.queued} queued`));
	if (o.update) parts.push(`\x1b[0m${th.fg("text", `↑ ${o.update}`)}`);
	let left = th.fg("dim", parts.join(" · "));
	if (o.quota) left += th.fg("dim", " │ ") + o.quota;
	return truncateToWidth(left, width);
}

class Footer extends TruncatedText {
	private get_: () => string;
	constructor(get: () => string) {
		super("");
		this.get_ = get;
	}
	override render(width: number): string[] {
		return [this.get_().length ? truncateToWidth(this.get_(), width) : ""];
	}
	override invalidate(): void {}
}

/** Shell-quote a word only when it needs it. */
function shQuote(v: string): string {
	return v.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`;
}

/**
 * The command that reopens this session, printed on quit: the id when
 * the file is under the sessions root (found from any folder), else the path.
 * Undefined for --no-session or a session never written to disk.
 */
export function resumeHint(rt: Pick<Runtime, "session">, root = sessionsRootOf()): string | undefined {
	const s = rt.session as { ephemeral?: boolean; path: string; id: string; getEntryStubs?: () => Array<{ type: string }> };
	if (s.ephemeral || !s.path || !existsSync(s.path)) return undefined;
	// Nothing said yet: /resume would not list it either (no file is written until then).
	if (s.getEntryStubs && !s.getEntryStubs().some((e) => e.type === "message")) return undefined;
	const underRoot = resolve(s.path).startsWith(resolve(root) + sep);
	const bin = process.env.TA_BIN || "ta";
	return [bin, "--session", underRoot ? s.id : s.path].map(shQuote).join(" ");
}

/**
 * Kitty graphics APCs (ESC _ G ... ESC \\) as tsm's ConPTY-safe OSC 7578.
 *
 * ConPTY re-renders the screen: the cursor move pi-tui writes just before a
 * picture (ESC [ row ; col H) can reach tsm after the OSC, so tsm would place
 * the picture at the wrong cell. When the APC comes right after such a move,
 * the cell travels in the OSC itself: OSC 7578;k@row,col;<base64> (1-based).
 */
export function wrapKittyForConpty(data: string): string {
	if (!data.includes("\x1b_G")) return data;
	return data.replace(/(\x1b\[(\d+);(\d+)H)?\x1b_(G[^\x1b]*)\x1b\\/g, (_m, move: string | undefined, row: string, col: string, body: string) => {
		const at = move ? `@${row},${col}` : "";
		return `${move ?? ""}\x1b]7578;k${at};${Buffer.from(body, "latin1").toString("base64")}\x07`;
	});
}

export async function runTui(
	opts: Omit<RunOptions, "confirm" | "onEvent" | "onCompaction" | "onRetry"> & {
		/** Messages from the command line, sent once the UI is up (files already attached). */
		startup?: Array<{ text: string; images: ImageBlock[] }>;
		/** -r: open the /resume picker at start. */
		resumePicker?: boolean;
	},
	version: string,
): Promise<number> {
	// This tab runs from this package dir (a keg): record it so an update in another tab does not
	// delete the files under us (lazy imports would fail). Cleared on exit.
	registerInstance({ version, dir: installDir() });
	process.on("exit", () => unregisterInstance());
	const keyWarnings = loadKeybindings();
	// Inside tsm: no inline images for now. tsm passes Ghostty's env through, so pi-tui would
	// detect Kitty graphics and send pictures, and tsm (0.5.13) draws them in the wrong places
	// (other panes' pictures stay on screen, over the sidebar, stacked copies). Text placeholder
	// until tsm's drawing is fixed. TA_TSM_IMAGES=1 opts back in.
	const inTsm = process.env.TERM_PROGRAM === "tsm" || !!process.env.TSM_PANE;
	if (inTsm) setCapabilityOverrides({ images: process.env.TA_TSM_IMAGES === "1" ? "kitty" : null });
	// Kitty graphics only takes PNG: the JPEG/WebP/GIF -> PNG transcoder (photon WASM, ~5 MB)
	// is loaded before the first non-PNG image is drawn, not at start (imageBlocks below).
	let transcoderReady: Promise<boolean> | undefined;
	let transcoderDone = false;
	const terminal = new ProcessTerminal();
	// tsm pane: structured events to tsm (the phone app), prompts and Stop back from it.
	const tsmEvents = new TsmEvents();
	// Windows inside tsm: ConPTY between ta and tsm drops APC sequences, so a
	// Kitty picture never reaches tsm. OSC passes byte for byte, so each Kitty
	// APC is wrapped as OSC 7578;k;<base64 of the APC body> (tsm >= 0.5.19
	// unwraps it into its normal Kitty image path). Measured on Windows up to
	// 1.5 MB per sequence.
	if (process.platform === "win32" && inTsm && process.env.TA_TSM_IMAGES === "1") {
		const write = terminal.write.bind(terminal);
		terminal.write = (data: string) => write(wrapKittyForConpty(data));
	}
	// Settings that shape the UI (the data folder's settings.json).
	const ps = piSettings();
	// tuiMode: fullscreen (alternate screen, scrollable transcript, search, mouse) or regular.
	// --tui-mode (TA_TUI_MODE), then ta's own setting, then the settings.json tuiMode; default fullscreen.
	const tuiMode = (process.env.TA_TUI_MODE || loadUserSettings().tuiMode || (typeof ps.tuiMode === "string" ? ps.tuiMode : "") || "fullscreen") === "regular" ? "regular" : "fullscreen";
	const fs = (ps.fullscreen ?? {}) as Record<string, unknown>;
	const tui: TUI =
		tuiMode === "fullscreen"
			? new AltScreen(terminal, undefined, undefined, {
					searchMatchStyle: (t) => th.underline(th.bg("selectedBg", t)),
					searchCurrentMatchStyle: (t) => th.bold(`\x1b[7m${th.bg("selectedBg", t)}\x1b[27m`),
					searchNavigationButtonStyle: (t, hovered) => (hovered ? th.underline(t) : t),
					scrollToEndIndicator: () => th.bg("selectedBg", th.fg("text", " ↓ Jump to latest message · Ctrl+End ")),
					openUrl: (url) => {
						const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
						spawn(cmd, process.platform === "win32" ? ["/c", "start", "", url] : [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
					},
					copyOnSelect: (ps.fullscreenCopyOnSelect ?? fs.copyOnSelect) !== false,
					wheelScrollLines: ((ps.fullscreenWheelScrollLines ?? fs.wheelScrollLines) as never) ?? "auto",
					copySelection: async (text) => {
						try {
							copyToClipboard(text);
							return true;
						} catch (e) {
							return (e as Error).message;
						}
					},
				})
			: new TuiMainScreen(terminal);
	const clampInt = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
	if (ps.showHardwareCursor === true || process.env.PI_HARDWARE_CURSOR === "1") tui.setShowHardwareCursor(true);
	const shrink = (ps.terminal as { clearOnShrink?: boolean } | undefined)?.clearOnShrink ?? process.env.PI_CLEAR_ON_SHRINK === "1";
	if (shrink) tui.setClearOnShrink(true);
	// outputPad: horizontal padding of transcript blocks (0 or 1).
	const PAD = ps.outputPad === 0 ? 0 : 1;
	const codeIndent = (ps.markdown as { codeBlockIndent?: string } | undefined)?.codeBlockIndent;
	if (typeof codeIndent === "string") mdTheme.codeBlockIndent = codeIndent;
	const transcript = new Container();
	const status = new Container(); // spinner lives here while working
	const defaultEditor = new Editor(tui, editorTheme, { paddingX: clampInt(ps.editorPaddingX, 0, 3, 1), autocompleteMaxVisible: clampInt(ps.autocompleteMaxVisible, 3, 20, 5) });
	// ctx.ui.setEditorComponent swaps the input editor for a plugin's component; the slot stays in
	// the layout (both the plain child list and the fullscreen dock).
	const editorSlot = new Container();
	let editor: EditorComponent = defaultEditor;
	editorSlot.addChild(editor);
	// The editor border colour follows the thinking level (thinkingOff … thinkingMax).
	const thinkingBorder = () => {
		const lvl = String(rt.agent.state.thinkingLevel ?? "off");
		const token = `thinking${lvl.charAt(0).toUpperCase()}${lvl.slice(1)}`;
		editor.borderColor = (s: string) => th.fg(token, s);
	};
	let rt!: Runtime;
	let update = "";
	const footer = new Footer(() =>
		rt
			? rt.unconfigured
				? gray("no model configured · /login or add a provider to models.json (README, First run)")
				: footerText(
					{
						model: rt.modelId,
						thinking: rt.agent.state.thinkingLevel,
						used: rt.contextTokens(),
						measured: rt.contextMeasured(),
						window: rt.agent.state.model.contextWindow,
						queued: rt.agent.peekQueuedMessages().length,
						update,
						// Extension statuses (ai-quota), sorted by key.
						quota: rt.plugins ? [...rt.plugins.statuses.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v).join(" ") : "",
					},
					1000,
				)
			: "",
	);
	// Plugin widgets (setWidget, placement belowEditor).
	const widgets = new Map<string, Text>();
	const widgetBox = new Container();
	// ctx.ui.setFooter replaces the built-in footer inside this slot; ctx.ui.setHeader adds a
	// component above the transcript (a startup banner; it scrolls with the conversation).
	const footerSlot = new Container();
	footerSlot.addChild(footer);
	const headerSlot = new Container();
	transcript.children.unshift(headerSlot);
	tui.addChild(transcript);
	tui.addChild(status);
	tui.addChild(editorSlot);
	tui.addChild(widgetBox);
	tui.addChild(footerSlot);
	// Fullscreen: the transcript scrolls in a view, the editor dock stays fixed below (chat viewport).
	if (isViewportTUI(tui)) {
		const scrollbar = ((ps.fullscreenScrollbar ?? fs.scrollbar) as "hidden" | "auto" | "always" | undefined) ?? "auto";
		const view = new ScrollView(transcript, { follow: "end", primary: true, overscroll: "chain", scrollbar, scrollbarTrackStyle: (t) => th.fg("borderMuted", t), scrollbarThumbStyle: (t) => th.fg("muted", t) });
		const dock = new VStack([
			{ component: status, shrink: 1, minSize: 0 },
			{ component: editorSlot, shrink: 1, minSize: 3 },
			{ component: widgetBox, shrink: 1, minSize: 0 },
			{ component: footerSlot, shrink: 1, minSize: 0 },
		]);
		tui.setLayoutRoot(new VStack([
			{ component: view, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]));
	}
	tui.setFocus(editor);
	// fullscreenExitOutput "transcript" (default): after leaving the alternate screen,
	// the conversation is printed to the terminal so it stays in the scrollback.
	const leaveTranscript = () => {
		if (tuiMode !== "fullscreen" || ps.fullscreenExitOutput === "resume-hint" || !process.stdout.isTTY) return;
		try {
			const lines = transcript.render(process.stdout.columns || 80);
			if (lines.length) process.stdout.write(`${lines.join("\n")}\n`);
		} catch {
			/* the hint still follows */
		}
	};

	/** pi.registerMarkdownTransformer: display-only rewrite of Markdown per surface. */
	const md = (text: string, messageType: string, isStreaming = false) => {
		const availableWidth = terminal.columns - 2 * PAD - 2;
		const t = rt?.plugins?.markdownTransformers.size ? rt.plugins.transformMarkdown(text, { messageType, isStreaming, availableWidth }) : text;
		// Mermaid diagrams (markdown.mermaid), after extension transformers.
		return renderMermaid(t, { mode: mermaidMode(ps), messageType, isStreaming, availableWidth, theme: th });
	};
	/** While a phone command runs: what it prints, sent back to the phone as one command_output. */
	let phoneCapture: string[] | undefined;
	const note = (s: string) => {
		transcript.addChild(new Text(s, PAD, 0));
		phoneCapture?.push(s);
		tui.requestRender();
	};
	/** Last error text shown in this tab (attached to a /bug report) and whether /bug was suggested. */
	let lastError: string | undefined;
	let bugHinted = false;
	const showError = (msg: string) => {
		lastError = msg;
		// The install this tab started from was removed under it (Homebrew cleanup deleted the keg):
		// nothing in this process can load code any more. Say so, and reopen the session on the
		// installed version, as /update does.
		if (kegVanished(msg)) {
			note(yellow(`ta ${version} was removed from disk while this tab ran it (Homebrew cleanup). Reopening this session on the installed version…`));
			void (async () => {
				const mine = runningPackage(currentPackageDir(installDir()));
				if (mine && existsSync(join(currentPackageDir(installDir()), "dist", "cli.js"))) await relaunch(mine.version);
				else note(red(`no ta install found to reopen on: run \`ta --session ${rt.session.id.slice(0, 8)}\` in a shell`));
			})();
			return;
		}
		note(red(`error: ${msg}`));
		// Anything that is not a known user/environment failure may be a ta bug: offer /bug once.
		if (!bugHinted && isStrangeError(msg)) {
			bugHinted = true;
			note(gray("if this looks like a ta problem, /bug will attach this error and the last messages"));
		}
	};
	// inline images (terminal.showImages, terminal.imageWidthCells): Kitty / iTerm2 / Ghostty
	// draw the picture; other terminals get a one-line placeholder from pi-tui.
	const termSettings = (ps.terminal ?? {}) as { showImages?: boolean; imageWidthCells?: number; imageHeightCells?: number };
	const showImages = termSettings.showImages !== false;
	// Pictures in the transcript at most 40 x 15 cells (was 60 x 30): several screenshots or
	// captchas in a row filled the whole screen, and scrolling a picture-heavy session showed
	// nothing but pictures. pi-tui keeps the aspect ratio within these. Settings override.
	const imageCells = typeof termSettings.imageWidthCells === "number" && termSettings.imageWidthCells > 0 ? termSettings.imageWidthCells : 40;
	const imageRows = typeof termSettings.imageHeightCells === "number" && termSettings.imageHeightCells > 0 ? termSettings.imageHeightCells : 15;
	// Pictures in the scrollback are bounded. A long media session holds hundreds of image blocks
	// (one session: 384 images, 79 MB); redrawing them at startup sent 3 MB to the screen and
	// flashed old pictures while the rest of the view was still arriving. On resume only the
	// pictures of the last N user turns are drawn (TA_HISTORY_IMAGES, default 1; "all" for
	// the old behaviour), and never more than HISTORY_IMAGE_MAX in one view. The live chat is not
	// affected: every new picture is still drawn as it arrives.
	const HISTORY_IMAGES = (() => {
		const v = (process.env.TA_HISTORY_IMAGES ?? "1").trim().toLowerCase();
		if (v === "all" || v === "-1") return Infinity;
		const n = Number(v);
		return Number.isFinite(n) && n >= 0 ? n : 1;
	})();
	const HISTORY_IMAGE_MAX = 24;
	let historyImages = 0;
	let replaying = false;
	let imageBlocksSeen = 0;
	const imageBlocks = (content: unknown, filename?: string) => {
		if (!showImages || !Array.isArray(content)) return;
		// While the stored transcript is being drawn: only the last HISTORY_IMAGES user turns may
		// show pictures, and never more than HISTORY_IMAGE_MAX in one view.
		if (replaying && (historyImages > HISTORY_IMAGES || imageBlocksSeen >= HISTORY_IMAGE_MAX)) return;
		if (replaying) imageBlocksSeen++;
		const imgs = (content as Array<{ type: string; mimeType?: string }>).filter((c) => c.type === "image");
		if (imgs.some((c) => c.mimeType && c.mimeType !== "image/png") && !transcoderDone) {
			// First photo: load the transcoder once, then draw this image (a moment later). Calls
			// that arrive meanwhile queue up behind the same promise, in order.
			transcoderReady ??= ensurePngTranscoder().finally(() => (transcoderDone = true));
			void transcoderReady.then(() => imageBlocks(content, filename));
			return;
		}
		for (const c of content as Array<{ type: string; data?: string; mimeType?: string }>) {
			if (c.type !== "image" || !c.data || !c.mimeType) continue;
			try {
				transcript.addChild(new Image(c.data, c.mimeType, { fallbackColor: (x: string) => th.fg("muted", x) }, { maxWidthCells: Math.min(imageCells, terminal.columns - 4), maxHeightCells: imageRows, filename }));
			} catch {
				/* not an image pi-tui can size: skip */
			}
		}
		tui.requestRender();
	};
	const userBlock = (s: string) => {
		transcript.addChild(new Spacer(1));
		if (TIM) transcript.addChild(new Text(`${th.fg("accent", th.bold("❯"))} ${th.fg("userMessageText", s)}`, PAD, 0));
		else transcript.addChild(new Text(th.fg("userMessageText", s), PAD, 1, (l) => th.bg("userMessageBg", l)));
		tui.requestRender();
	};
	// Tool call: tool box (pending grey, then green on success / red on error).
	const toolBoxes = new Map<string, { box: Text; label: string; args: Record<string, unknown>; start: number; live: string }>();
	// Finished tool blocks, for Ctrl+O (expand/fold all tool output, app.tools.expand).
	let expandTools = false;
	const setToolsExpanded = (v: boolean) => {
		if (v === expandTools) return;
		expandTools = v;
		for (const d of doneTools) drawDone(d);
		tui.requestRender(true);
	};
	const doneTools: Array<{ box: Text; label: string; args: Record<string, unknown>; name: string; output: string; isError: boolean; ms: number }> = [];
	const drawDone = (d: (typeof doneTools)[number]) => {
		const width = terminal.columns - 4;
		const body = expandTools
			? ["", ...d.output.replace(/\s+$/, "").split("\n").slice(0, 400).map((l) => th.fg(d.isError ? "error" : "toolOutput", truncateToWidth(l.replace(/\t/g, "   "), width))), ...(d.ms >= 0 ? ["", th.fg("muted", `Took ${(d.ms / 1000).toFixed(1)}s`)] : [])]
			: toolBody(d.name, d.args, d.output, { isError: d.isError, ms: d.ms, width });
		d.box.setText(TIM ? timToolBlock(d.label, body, d.isError) : [d.label, ...body].join("\n"));
	};
	/** A `!command` the user ran (bashExecution), drawn like a bash tool block. */
	const bashBlock = (b: { command: string; output: string; exitCode?: number; cancelled?: boolean; excludeFromContext?: boolean }, ms: number, box?: Text) => {
		const isError = !!b.cancelled || (b.exitCode !== undefined && b.exitCode !== 0);
		const line = truncateToWidth(`${b.excludeFromContext ? "!!" : "!"} ${b.command.split("\n")[0]}`, Math.max(20, terminal.columns - 4));
		const label = TIM ? timToolLabel(line) : th.fg("toolTitle", th.bold(line));
		const out = b.output + (b.cancelled ? "\n(command cancelled)" : b.exitCode ? `\nexit code ${b.exitCode}` : "");
		const bx = box ?? (TIM ? new Text("", PAD, 0) : new Text("", PAD, 1, (l) => th.bg(isError ? "toolErrorBg" : "toolSuccessBg", l)));
		if (!box) {
			transcript.addChild(new Spacer(1));
			transcript.addChild(bx);
		}
		const d = { box: bx, label, args: { command: b.command }, name: "bash", output: out, isError, ms };
		doneTools.push(d);
		if (doneTools.length > 300) doneTools.shift();
		drawDone(d);
		tui.requestRender();
	};
	/**
	 * custom tool rendering: an extension's renderCall / renderResult (or a registerToolRenderer
	 * resolver) draws the block. Returns undefined when no extension renders this tool; a slot that is
	 * missing or throws falls back to the built-in line (call) or text (result).
	 */
	const customTool = (name: string, toolCallId: string, args: Record<string, unknown>) => {
		const r = rt?.plugins?.rendererFor(name);
		if (!r?.renderCall && !r?.renderResult) return undefined;
		const holder = new Container();
		const state: Record<string, unknown> = {};
		let lastCall: unknown;
		let lastResult: unknown;
		const ctxOf = (extra: Record<string, unknown>) => ({
			args,
			state,
			toolCallId,
			cwd: opts.cwd,
			argsComplete: true,
			expanded: expandTools,
			showImages: false,
			outputPad: 1,
			invalidate: () => tui.requestRender(),
			keyText: (id: string) => keyText(id as never),
			keyHint: (id: string, d: string) => `${keyText(id as never)} ${d}`.trim(),
			...extra,
		});
		const draw = (result: { content?: unknown; details?: unknown; isError?: boolean } | undefined, o: { isPartial: boolean; isError: boolean; ms?: number }) => {
			holder.clear();
			let call: unknown;
			try {
				call = r.renderCall?.(args, th, ctxOf({ lastComponent: lastCall, executionStarted: true, isPartial: o.isPartial, isError: o.isError }));
			} catch (e) {
				rt.log(`renderCall ${name}: ${(e as Error).message}`);
			}
			lastCall = call;
			holder.addChild((call as never) ?? new Text(timToolLabel(toolLine(name, args)), PAD, 0));
			if (!result) return tui.requestRender();
			let res: unknown;
			try {
				res = r.renderResult?.(result, { expanded: expandTools, isPartial: o.isPartial }, th, ctxOf({ lastComponent: lastResult, executionStarted: true, isPartial: o.isPartial, isError: o.isError, durationMs: o.ms }));
			} catch (e) {
				rt.log(`renderResult ${name}: ${(e as Error).message}`);
			}
			lastResult = res;
			const text = (((result.content as Array<{ type: string; text?: string }>) ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"));
			holder.addChild((res as never) ?? new Text(th.fg(o.isError ? "error" : "toolOutput", text.split("\n").slice(0, 10).join("\n")), PAD, 0));
			tui.requestRender();
		};
		return { holder, draw };
	};
	const customToolRows = new Map<string, NonNullable<ReturnType<typeof customTool>>>();

	// Ctrl+T hides the thinking indicator (app.thinking.toggle).
	let hideThinking = piSettings().hideThinkingBlock === true;
	// Set by plugins (ctx.ui.setHiddenThinkingLabel / setWorkingMessage / setWorkingVisible).
	let thinkingLabel: string | undefined;
	let workingMessage: string | undefined;
	let workingVisible = true;
	// ctx.ui.setWorkingIndicator: spinner frames/interval (undefined = default, [] = hidden).
	let indicator: { frames?: string[]; intervalMs?: number } | undefined;
	let indicatorSet = false;
	// While a tool runs: elapsed time and the last output lines, redrawn every second
	// and on new output, so a long command visibly makes progress (or visibly doesn't).
	const drawRunning = (tb: { box: Text; label: string; start: number; live: string }) => {
		const lines = runningLines(tb.live, Date.now() - tb.start, terminal.columns - 6);
		if (TIM) tb.box.setText([`${th.fg("warning", "●")} ${tb.label}${th.fg("dim", ` · ${lines.elapsed}`)}`, ...lines.tail.map((l) => `${th.fg("borderMuted", "│")} ${th.fg("toolOutput", l)}`)].join("\n"));
		else tb.box.setText([tb.label, ...(lines.tail.length ? ["", ...lines.tail.map((l) => th.fg("toolOutput", l))] : []), "", th.fg("muted", `running ${lines.elapsed}`)].join("\n"));
	};
	const runningTimer = setInterval(() => {
		if (!toolBoxes.size) return;
		for (const tb of toolBoxes.values()) drawRunning(tb);
		tui.requestRender();
	}, 1000);
	runningTimer.unref();

	// ---- confirmation dialog (risky commands) --------------------------------
	const confirm = (question: string, labels: { no: string; yes: string; noted?: [string, string] } = { no: "No, block it", yes: "Yes, run it" }) =>
		new Promise<boolean>((resolve) => {
			const box = new Container();
			box.addChild(new Text(yellow(question), PAD, 0));
			const list = new SelectList(
				[
					{ value: "no", label: labels.no },
					{ value: "yes", label: labels.yes },
				],
				2,
				selectTheme,
			);
			box.addChild(list);
			const handle = tui.showOverlay(box, { anchor: "bottom-center", width: "90%", offsetY: -3 });
			handle.focus();
			const done = (ok: boolean) => {
				handle.hide();
				tui.setFocus(editor);
				const [yesNote, noNote] = labels.noted ?? ["allowed", "blocked"];
				note(ok ? yellow(`  ${yesNote}`) : red(`  ${noNote}`));
				resolve(ok);
			};
			list.onSelect = (i) => done(i.value === "yes");
			list.onCancel = () => done(false);
			tui.setFocus(list);
			tui.requestRender();
		});

	// ---- streaming render of the agent ---------------------------------------
	let answer: Markdown | undefined;
	let thinkingLine: Text | undefined;
	let loader: Loader | undefined;
	const startLoader = (msg: string) => {
		if (!workingVisible) return;
		msg = workingMessage ?? msg;
		if (loader) return loader.setMessage(msg);
		const ind = !indicatorSet ? SPINNER : indicator && indicator.frames?.length ? indicator : undefined;
		if (indicatorSet && (!indicator || !indicator.frames?.length)) return;
		loader = new Loader(tui, (s) => th.fg("accent", s), (s) => th.fg("muted", s), msg, ind as typeof SPINNER);
		status.addChild(loader);
		loader.start();
	};
	const stopLoader = () => {
		loader?.stop();
		status.clear();
		loader = undefined;
		tui.requestRender();
	};
	const onEvent = (e: AgentEvent) => {
		tsmEvents.event(e);
		switch (e.type) {
			case "message_start":
				if (e.message.role === "assistant") {
					answer = undefined;
					thinkingLine = undefined;
				}
				break;
			case "message_update": {
				const d = e.assistantMessageEvent as { type: string; delta?: string };
				if (d.type === "thinking_delta") {
					if (!thinkingLine && !hideThinking) {
						thinkingLine = new Text(th.italic(th.fg("thinkingText", thinkingLabel ?? (TIM ? "∴ thinking…" : "Thinking..."))), PAD, 0);
						transcript.addChild(thinkingLine);
					}
					startLoader("thinking");
				} else if (d.type === "text_delta" && d.delta) {
					if (!answer) {
						if (thinkingLine) transcript.removeChild(thinkingLine);
						transcript.addChild(new Spacer(1));
						answer = new Markdown("", PAD, 0, mdTheme);
						transcript.addChild(answer);
					}
					const m = e.message as { content: Array<{ type: string; text?: string }> };
					answer.setText(md(m.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), "assistant", true));
					startLoader("writing");
				}
				tui.requestRender();
				break;
			}
			case "message_end": {
				if (thinkingLine && !answer) transcript.removeChild(thinkingLine);
				const m = e.message as { role: string; stopReason?: string; errorMessage?: string };
				if (m.role === "assistant" && m.stopReason === "error") showError(m.errorMessage ?? "unknown");
				if (m.role === "assistant" && m.stopReason === "aborted") note(yellow("aborted"));
				tui.requestRender();
				break;
			}
			case "tool_execution_start": {
				const a = e.args as Record<string, unknown>;
				const custom = customTool(e.toolName, e.toolCallId, a);
				if (custom) {
					customToolRows.set(e.toolCallId, custom);
					transcript.addChild(new Spacer(1));
					transcript.addChild(custom.holder);
					custom.draw(undefined, { isPartial: true, isError: false });
					startLoader(`${e.toolName} · Esc stops`);
					break;
				}
				const line = truncateToWidth(toolLine(e.toolName, a), Math.max(20, terminal.columns - 4));
				const sp = line.indexOf(" ");
				// Bash shows "$ command" in bold; other tools "name" bold + path.
				const label = TIM
					? timToolLabel(line)
					: e.toolName === "bash"
						? th.fg("toolTitle", th.bold(`$${line.slice(sp)}`))
						: sp > 0
							? `${th.fg("toolTitle", th.bold(line.slice(0, sp)))}${th.fg("accent", line.slice(sp))}`
							: th.fg("toolTitle", th.bold(line));
				const box = TIM ? new Text(`${th.fg("warning", "●")} ${label}`, PAD, 0) : new Text(label, PAD, 1, (l) => th.bg("toolPendingBg", l));
				toolBoxes.set(e.toolCallId, { box, label, args: a, start: Date.now(), live: "" });
				transcript.addChild(new Spacer(1));
				transcript.addChild(box);
				tui.requestRender();
				startLoader(`${e.toolName} · Esc stops`);
				break;
			}
			case "tool_execution_update": {
				const cr = customToolRows.get(e.toolCallId);
				if (cr) {
					cr.draw(e.partialResult as never, { isPartial: true, isError: false });
					break;
				}
				const tb = toolBoxes.get(e.toolCallId);
				const r = e.partialResult as { content?: Array<{ type: string; text?: string }> } | undefined;
				if (tb && r?.content) {
					tb.live = r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
					drawRunning(tb);
					tui.requestRender();
				}
				break;
			}
			case "tool_execution_end": {
				const cr = customToolRows.get(e.toolCallId);
				if (cr) {
					customToolRows.delete(e.toolCallId);
					cr.draw(e.result as never, { isPartial: false, isError: e.isError });
					startLoader("thinking");
					break;
				}
				const tb = toolBoxes.get(e.toolCallId);
				toolBoxes.delete(e.toolCallId);
				const box = tb?.box;
				if (!TIM) box?.setCustomBgFn((l) => th.bg(e.isError ? "toolErrorBg" : "toolSuccessBg", l));
				const r = e.result as { content?: Array<{ type: string; text?: string }> };
				const t = (r?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
				if (box && tb) {
					const d = { box, label: tb.label, args: tb.args, name: e.toolName, output: t, isError: e.isError, ms: Date.now() - tb.start };
					doneTools.push(d);
					if (doneTools.length > 300) doneTools.shift();
					drawDone(d);
				} else if (e.isError) note(red(`  ✗ ${t.split("\n")[0].slice(0, 200)}`));
				if (!e.isError) imageBlocks(r?.content, typeof tb?.args.path === "string" ? tb.args.path : undefined);
				tui.requestRender();
				startLoader("thinking");
				break;
			}
		}
	};

	const onCompaction: RunOptions["onCompaction"] = (e) => {
		const k = (n?: number) => `${Math.round((n ?? 0) / 1000)}k`;
		if (e.phase === "start") startLoader(`compacting ${e.messages} messages (${k(e.tokensBefore)})`);
		else if (e.phase === "done") note(gray(`  compacted ${k(e.tokensBefore)} → ${k(e.tokensAfter)} tokens`));
		else note(red(`  compaction failed: ${e.error}`));
	};
	const onRetry: RunOptions["onRetry"] = (e) => {
		note(yellow(`  retrying ${e.attempt}/${e.max} in ${Math.round(e.delayMs / 1000)}s (Esc to stop)`));
		startLoader(`retrying ${e.attempt}/${e.max}`);
	};

	// Generic picker dialog for plugins (ctx.ui.select / confirm / input).
	const dialogSelect = (title: string, options: string[]) =>
		new Promise<string | undefined>((resolve) => {
			const box = new Container();
			box.addChild(new Text(bold(title), PAD, 0));
			const list = new SelectList(options.map((o) => ({ value: o, label: o })), Math.min(12, options.length), selectTheme);
			box.addChild(list);
			const handle = tui.showOverlay(box, { anchor: "center", width: "70%" });
			const done = (v: string | undefined) => {
				handle.hide();
				tui.setFocus(editor);
				tui.requestRender();
				resolve(v);
			};
			list.onSelect = (i) => done(i.value);
			list.onCancel = () => done(undefined);
			tui.setFocus(list);
			tui.requestRender();
		});
	/** A question in the terminal. `secret`: the value is not echoed and is never added to history. */
	const dialogInput = (title: string, placeholder?: string, secret = false) =>
		new Promise<string | undefined>((resolve) => {
			note(yellow(`${title}${placeholder ? ` (${placeholder})` : ""}: ${secret ? "type the value (hidden) and press Enter" : "type the value and press Enter"}, Esc to cancel`));
			pendingInput = resolve;
			pendingSecret = secret;
			secretBuf = "";
			showSecretMask();
		});
	let pendingInput: ((v: string | undefined) => void) | undefined;
	let pendingSecret = false;
	let secretBuf = "";
	/** The masked dots live in the status row, not in the transcript or the editor. */
	const showSecretMask = () => {
		if (!pendingSecret) return;
		status.clear();
		status.addChild(new Text(gray(`•`.repeat(Math.min(secretBuf.length, 60))), PAD, 0));
		tui.requestRender();
	};
	const endSecret = () => {
		pendingSecret = false;
		secretBuf = "";
		status.clear();
		tui.requestRender();
	};
	/** Drop a pending dialogInput (e.g. the browser finished an MCP sign-in first). */
	const closeDialog = () => {
		const p = pendingInput;
		pendingInput = undefined;
		endSecret();
		p?.(undefined);
	};
	const openUrl = (url: string) => {
		const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
		try {
			spawn(cmd, process.platform === "win32" ? ["/c", "start", "", url] : [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
		} catch {}
	};

	/** Plugin messages shown in the transcript (message renderers). */
	const onPluginDisplay = (customType: string, details: unknown, content: unknown, message?: unknown) => {
		// pi.registerMessageRenderer: the extension draws its own message.
		const mr = rt?.plugins?.messageRenderers.get(customType);
		if (mr) {
			try {
				const c = mr(message ?? { role: "custom", customType, content, details, display: true, timestamp: Date.now() }, { expanded: expandTools, keyText: (id: string) => keyText(id as never), keyHint: (id: string, d: string) => `${keyText(id as never)} ${d}`.trim() }, th);
				if (c) {
					transcript.addChild(new Spacer(1));
					transcript.addChild(c as never);
					tui.requestRender();
					return;
				}
			} catch (e) {
				rt.log(`message renderer ${customType}: ${(e as Error).message}`);
			}
		}
		const d = (details ?? {}) as { count?: number; snippet?: string; banks?: string[] };
		if (customType === "hindsight-recall") note(`${magenta("🧠 Hindsight")} ${gray(`recalled ${d.count ?? 0} memories`)}${d.snippet ? `\n${gray(truncateToWidth(d.snippet, 200))}` : ""}`);
		else if (customType === "hindsight-retain") note(`${magenta("💾 Hindsight")} ${gray(`saved turn to memory${d.banks?.length ? ` → ${d.banks.join(", ")}` : ""}`)}`);
		else if (customType === "hindsight-retain-failed") note(`${red("💾 Hindsight")} ${gray("retain failed - use hindsight_retain to save manually")}`);
		else {
			const text = typeof content === "string" ? content : Array.isArray(content) ? (content as Array<{ type: string; text?: string }>).filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
			if (text.trim()) {
				transcript.addChild(new Spacer(1));
				note(gray(`[${customType}]`));
				transcript.addChild(new Markdown(md(text, "custom"), PAD, 0, mdTheme));
				tui.requestRender();
			} else note(gray(`[${customType}]`));
		}
	};

	const runtimeOpts = (o: Partial<RunOptions>): RunOptions => ({
		...opts,
		...o,
		mode: "tui",
		onNotice: (m: string) => note(yellow(m)),
		// A first run has no model yet: the UI still opens, so /login or a models.json can be used.
		allowUnconfigured: true,
		confirm,
		onEvent,
		onCompaction,
		onRetry,
		onPluginChange: () => tui.requestRender(),
		onPluginDisplay,
		pluginUi: {
			notify: (m, level) => note(level === "error" ? red(m) : level === "warning" ? yellow(m) : gray(m)),
			select: dialogSelect,
			input: dialogInput,
			confirm: async (title, message) => (await dialogSelect(`${title}${message ? ` - ${message}` : ""}`, ["Yes", "No"])) === "Yes",
		},
		onMcpChange: () => tui.requestRender(),
		// Plugin UI hooks must exist before session_start (voice installs its key listener there).
		onRuntime: (r) => {
			rt = r;
			wirePluginUi();
			tsmEvents.session({ sessionId: r.session.id, sessionPath: r.session.path, cwd: opts.cwd, model: r.modelId, version, name: r.session.settings().name, images: true });
			// The phone's chat follows model, thinking and name changes from anywhere, and a new session.
			// (sendPhoneState is defined further down: before that, at startup, there is nothing to send.)
			const send = () => {
				try {
					sendPhoneState();
				} catch {}
			};
			r.onStateChange = () => queueMicrotask(send);
			queueMicrotask(send);
		},
		onLoopGuard: (m) => note(yellow(`  ${m}`)),
	});
	// What plugins can do to the UI (ctx.ui editor/input/widget, sendUserMessage, newSession).
	const pluginInput = new Set<(data: string) => { consume?: boolean } | undefined>();
	const wirePluginUi = () => {
		// Before the plugin check: a runtime without plugins still warns in the transcript.
		rt.thinkingNotice = (msg) => note(yellow(msg));
		const host = rt.plugins;
		if (!host) return;
		Object.assign(host.rt, {
			getEditorText: () => editor.getText(),
			setEditorText: (t: string) => {
				editor.setText(t);
				tui.requestRender();
			},
			onTerminalInput: (l: (data: string) => { consume?: boolean } | undefined) => {
				pluginInput.add(l);
				return () => pluginInput.delete(l);
			},
			pasteToEditor: (t: string) => {
				// Same path as a terminal paste (bracketed): the editor collapses long pastes.
				editor.handleInput(`\x1b[200~${t}\x1b[201~`);
				tui.requestRender();
			},
			setTitle: (t: string) => {
				// OSC 2: window/tab title; control characters removed so a title cannot inject sequences.
				tui.terminal.write(`\x1b]2;${t.replace(/[\x00-\x1f\x7f]/g, " ")}\x07`);
			},
			setWorkingMessage: (m?: string) => {
				workingMessage = m || undefined;
				if (loader && workingMessage) loader.setMessage(workingMessage);
			},
			setWorkingVisible: (v: boolean) => {
				workingVisible = v;
				if (!v && loader) stopLoader();
			},
			setHiddenThinkingLabel: (l?: string) => {
				thinkingLabel = l || undefined;
			},
			getToolsExpanded: () => expandTools,
			setToolsExpanded: (v: boolean) => setToolsExpanded(v),
			setWorkingIndicator: (options?: { frames?: string[]; intervalMs?: number }) => {
				indicatorSet = options !== undefined;
				indicator = options ? { frames: options.frames, intervalMs: options.intervalMs } : undefined;
				const ind = !indicatorSet ? SPINNER : indicator && indicator.frames?.length ? indicator : undefined;
				if (indicatorSet && (!indicator || !indicator.frames?.length)) stopLoader(); // frames: [] hides it
				else loader?.setIndicator(ind as never);
				tui.requestRender();
			},
			setThemeByName: (name: string) => {
				const t = themeByName(name);
				if (!t) return false;
				// Same Theme object every component holds: swap its colours in place.
				th.apply(t.json, t.name, t.source);
				tui.requestRender(true);
				return true;
			},
			addAutocompleteProvider: (factory: (current: unknown) => unknown) => {
				completionFactories.push(factory);
				setupCompletion();
			},
			setHeader: (factory?: unknown) => {
				for (const c of [...headerSlot.children]) {
					try {
						(c as { dispose?: () => void }).dispose?.();
					} catch {}
					headerSlot.removeChild(c);
				}
				if (typeof factory === "function") {
					try {
						const comp = factory(tui, th);
						if (comp) headerSlot.addChild(comp);
					} catch {}
				}
				tui.requestRender(true);
			},
			getEditorComponent: () => editorFactory,
			setEditorComponent: (factory?: unknown) => {
				const prev = editor;
				const f = typeof factory === "function" ? (factory as (...a: unknown[]) => unknown) : undefined;
				editorFactory = f;
				let next: EditorComponent = defaultEditor;
				if (f) {
					try {
						const comp = f(tui, editorTheme, keybindingsForEditor) as EditorComponent | undefined;
						if (comp && typeof comp.handleInput === "function" && typeof comp.render === "function" && typeof comp.getText === "function") next = comp;
						else note(red("setEditorComponent: the factory must return a component with render, handleInput and getText"));
					} catch (e) {
						note(red(`setEditorComponent: ${(e as Error).message}`));
					}
				}
				if (next === prev) return;
				editorSlot.removeChild(prev);
				try {
					(prev as { dispose?: () => void }).dispose?.();
				} catch {}
				editor = next;
				editorSlot.addChild(editor);
				editor.onSubmit = (t?: string) => void submit(t ?? editor.getText(), false);
				tui.setFocus(editor);
				thinkingBorder();
				setupCompletion();
				tui.requestRender(true);
			},
			setFooter: (factory?: unknown) => {
				const prev = footerSlot.children.find((c) => c !== footer);
				if (prev) {
					try {
						(prev as { dispose?: () => void }).dispose?.();
					} catch {}
					footerSlot.removeChild(prev);
					footerSlot.addChild(footer);
				}
				if (typeof factory === "function") {
					try {
						const data = {
							getGitBranch: () => gitBranchOf(opts.cwd),
							getExtensionStatuses: () => new Map([...(host.statuses ?? new Map())] as Array<[string, string]>),
							getAvailableProviderCount: () => rt.modelIds().filter((id) => !!id).length,
							onBranchChange: () => () => {},
						};
						const comp = factory(tui, th, data);
						if (comp) {
							footerSlot.removeChild(footer);
							footerSlot.addChild(comp);
						}
					} catch {}
				}
				tui.requestRender(true);
			},
			setWidget: (key: string, lines: string[] | undefined) => {
				const old = widgets.get(key);
				if (old) widgetBox.removeChild(old);
				widgets.delete(key);
				if (lines?.length) {
					const t = new Text(lines.join("\n"), PAD, 0);
					widgets.set(key, t);
					widgetBox.addChild(t);
				}
				tui.requestRender();
			},
			sendUserMessage: (text: string, o?: { deliverAs?: "steer" | "followUp" }) => {
				if (running) {
					const msg = { role: "user", content: text, timestamp: Date.now() } as AgentMessage;
					if (o?.deliverAs === "followUp") rt.agent.followUp(msg);
					else rt.agent.steer(msg);
					userBlock(`${text} ${gray(o?.deliverAs === "followUp" ? "(queued: after this run)" : "(queued: next turn)")}`);
					return;
				}
				void submit(text, false);
			},
			newSession: async () => {
				await switchSession({ session: undefined, sessionStore: undefined }, "new session");
			},
			// ctx.switchSession / fork / navigateTree / shutdown (interactive mode).
			switchSession: async (path: string) => {
				if (running) throw new Error("ctx.switchSession: the agent is busy");
				return { cancelled: !(await switchSession({ session: path, sessionStore: undefined }, `resumed ${shortId(path)}`)) };
			},
			fork: async (entryId: string) => {
				const e = rt.session.getEntry(entryId) as { parentId?: string | null; type: string } | undefined;
				if (!e) throw new Error(`ctx.fork: no entry ${entryId}`);
				const from = shortId(rt.session.id);
				const copy = SessionStore.copyBranch(rt.session, sessionsRoot(), opts.cwd, e.parentId ?? null);
				if (!(await switchSession({ sessionStore: copy, session: undefined }, `forked ${from} → ${shortId(copy.id)}`))) return { cancelled: true };
				if (e.type === "message") editor.setText(entryText(e as never));
				return { cancelled: false };
			},
			navigateTree: async (entryId: string, o?: { summarize?: boolean; customInstructions?: string; label?: string }) => {
				if (running) throw new Error("ctx.navigateTree: the agent is busy");
				if (!rt.session.getEntry(entryId)) throw new Error(`ctx.navigateTree: no entry ${entryId}`);
				if ((await rt.branchTo(entryId, { summarize: !!o?.summarize, focus: o?.customInstructions })) === "cancelled") return { cancelled: true };
				if (o?.label) rt.session.setLabel(entryId, o.label);
				transcript.clear();
				showHistory();
				tui.requestRender(true);
				return { cancelled: false };
			},
			shutdown: () => {
				// Deferred until the agent is idle.
				const go = () => (running ? setTimeout(go, 200) : quit(false));
				go();
			},
		});
	};

	const baseCompletion = (): unknown =>
		new CombinedAutocompleteProvider(
				[
					...modelCommands(COMMANDS, () => rt.modelIds(), () => rt.modelId),
					...[...(rt.plugins?.commands.values() ?? [])].map((c) => ({ name: c.name, description: (c.description ?? "").slice(0, 80) })),
					...(ps.enableSkillCommands === false ? [] : rt.skills.map((s) => ({ name: `skill:${s.name}`, description: s.description.slice(0, 80) }))),
					...rt.templates.filter((t) => !COMMANDS.some((c) => c.name === t.name)).map((t) => ({ name: t.name, description: t.description.slice(0, 80), argumentHint: t.argumentHint })),
				],
				opts.cwd,
			);

	// Plugins stack on top of the built-in provider (ctx.ui.addAutocompleteProvider).
	const completionFactories: Array<(current: unknown) => unknown> = [];
	const setupCompletion = () => {
		let cur = baseCompletion();
		for (const f of completionFactories) {
			try {
				const next = f(cur);
				if (next) cur = next;
			} catch {}
		}
		editor.setAutocompleteProvider?.(cur as never);
	};

	// Show the tail of a resumed conversation.
	/**
	 * Replay the conversation of the resumed session: the
	 * messages the model sees (current branch, from the last compaction on),
	 * drawn with the live components - your messages, answers, tool calls with
	 * their output, compaction and branch summaries. `limit` keeps only the last
	 * N user turns (0 = everything).
	 */
	const showHistory = (limit = 0) => {
		const msgs = rt.agent.state.messages as Array<{ role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean; stopReason?: string; errorMessage?: string; timestamp?: number }>;
		// Pictures during this replay (see imageBlocks below).
		replaying = true;
		historyImages = 0;
		imageBlocksSeen = 0;
		try {
		let start = 0;
		if (limit > 0) {
			let seen = 0;
			for (let i = msgs.length - 1; i >= 0; i--) {
				if (msgs[i].role === "user" && !isSummaryMessage(msgs[i] as never) && ++seen === limit) {
					start = i;
					break;
				}
			}
			if (start > 0) note(gray(`  … ${msgs.slice(0, start).filter((m) => m.role === "user").length} earlier messages (Ctrl+O: whole history, /tree to browse)`));
		}
		const textOf = (c: unknown) => (typeof c === "string" ? c : ((c as Array<{ type: string; text?: string }>) ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"));
		const results = new Map<string, (typeof msgs)[number]>();
		for (const m of msgs) if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, m);
		for (const m of msgs.slice(start)) {
			if (m.role === "user") historyImages++;
			if (m.role === "system" || m.role === "toolResult") continue;
			const text = textOf(m.content);
			if (m.role === "user") {
				if (isSummaryMessage(m as never)) {
					const body = text.replace(/^[\s\S]*?<summary>\s*/, "").replace(/\s*<\/summary>[\s\S]*$/, "");
					transcript.addChild(new Spacer(1));
					note(th.fg("warning", /came back from|explored a different conversation branch/.test(text) ? "◇ branch summary" : "◇ earlier conversation, compacted into this summary"));
					transcript.addChild(new Markdown(md(body, "summary"), PAD, 0, mdTheme, { color: gray }));
					continue;
				}
				if (text.trim()) userBlock(text.trim());
				imageBlocks(m.content);
				continue;
			}
			if (m.role === "bashExecution") {
				bashBlock(m as never, -1);
				continue;
			}
			if (m.role !== "assistant") {
				// custom messages (plugins, e.g. recall): one dim line
				if (text.trim()) note(gray(`  [${m.role}] ${truncateToWidth(text.replace(/\s+/g, " "), 160)}`));
				continue;
			}
			const blocks = Array.isArray(m.content) ? (m.content as Array<{ type: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) : [];
			for (const b of blocks) {
				if (b.type === "text" && b.text?.trim()) {
					transcript.addChild(new Spacer(1));
					transcript.addChild(new Markdown(md(b.text, "assistant"), PAD, 0, mdTheme));
				} else if (b.type === "toolCall" && b.name) {
					const args = b.arguments ?? {};
					const line = truncateToWidth(toolLine(b.name, args), Math.max(20, terminal.columns - 4));
					const sp = line.indexOf(" ");
					const label = TIM
						? timToolLabel(line)
						: b.name === "bash"
							? th.fg("toolTitle", th.bold(`$${line.slice(sp)}`))
							: sp > 0
								? `${th.fg("toolTitle", th.bold(line.slice(0, sp)))}${th.fg("accent", line.slice(sp))}`
								: th.fg("toolTitle", th.bold(line));
					const r = b.id ? results.get(b.id) : undefined;
					const isError = !!r?.isError;
					const custom = customTool(b.name, b.id ?? "", args);
					if (custom) {
						transcript.addChild(new Spacer(1));
						transcript.addChild(custom.holder);
						custom.draw(r ? { content: r.content, details: (r as { details?: unknown }).details, isError } : undefined, { isPartial: false, isError });
						continue;
					}
					const box = TIM ? new Text("", PAD, 0) : new Text("", PAD, 1, (l) => th.bg(isError ? "toolErrorBg" : "toolSuccessBg", l));
					transcript.addChild(new Spacer(1));
					transcript.addChild(box);
					const d = { box, label, args, name: b.name, output: r ? textOf(r.content) : "(no result)", isError, ms: -1 };
					doneTools.push(d);
					if (doneTools.length > 300) doneTools.shift();
					drawDone(d);
					if (r && !isError) imageBlocks(r.content, typeof args.path === "string" ? args.path : undefined);
				}
			}
			if (m.stopReason === "error") showError(m.errorMessage ?? "unknown");
			if (m.stopReason === "aborted") note(yellow("aborted"));
		}
		// Older turns live before the last compaction (in the file, reachable with /tree).
		const compactions = rt.session.getEntryStubs().filter((e) => e.type === "compaction").length;
		if (compactions) note(gray(`  session compacted ${compactions === 1 ? "1 time" : `${compactions} times`} · older turns: /tree`));
		tui.requestRender();
		} finally {
			replaying = false;
		}
	};
	// One line: version and key hints. quietStartup ("header") hides even this line.
	const banner = () => ps.quietStartup === true ? undefined : note((TIM ? `${th.fg("accent", "◆")} ` : "") + gray(`ta ${version} · session ${rt.session.id.slice(0, 8)} · / for commands · Esc aborts · Ctrl+C twice quits`));

	/**
	 * Switch this process to another session (/new, /resume, /fork, /clone,
	 * /import): close the current one (lock, plugins, MCP), open the next with
	 * the same model and thinking unless it has its own.
	 */
	const switchSession = async (o: Partial<RunOptions>, what: string, reason: "new" | "resume" | "fork" = o.sessionStore ? "fork" : o.session ? "resume" : "new"): Promise<boolean> => {
		const prev = rt;
		// session_before_switch / session_before_fork: an extension may cancel.
		if (prev.plugins) {
			const ev = reason === "fork" ? "session_before_fork" : "session_before_switch";
			const payload = reason === "fork" ? { entryId: prev.session.leafId, position: what.startsWith("cloned") ? "at" : "before" } : { reason, ...(o.session ? { targetSessionFile: o.session } : {}) };
			if ((await prev.plugins.emit(ev, payload)).some((r) => (r as { cancel?: boolean } | undefined)?.cancel)) {
				note(gray(`${what.split(" ")[0]}: cancelled by an extension`));
				return false;
			}
		}
		const keep = { model: o.session || o.sessionStore ? undefined : rt.modelId, thinking: o.session || o.sessionStore ? undefined : String(rt.agent.state.thinkingLevel) };
		await prev.close({ reason, targetSessionFile: o.sessionStore?.path ?? o.session });
		try {
			rt = await Runtime.create(runtimeOpts({ name: undefined, ...keep, ...o, startReason: reason, previousSessionFile: prev.session.path }));
		} catch (e) {
			// Could not open the target (locked, open in another agent...): back to the previous
			// session (or a fresh one if the previous was never written).
			const err = (e as Error).message;
			rt = await Runtime.create(runtimeOpts(existsSync(prev.session.path) ? { session: prev.session.id, sessionStore: undefined, model: undefined, thinking: undefined, name: undefined } : { session: undefined, sessionStore: undefined, ...keep, name: undefined }));
			wirePluginUi();
			thinkingBorder();
			setupCompletion();
			note(red(`${what}: ${err}`));
			rt.reporter.status("idle");
			tui.requestRender();
			return false;
		}
		wirePluginUi();
		thinkingBorder();
		setupCompletion();
		transcript.clear();
		if (o.sessionStore || o.session) showHistory();
		banner();
		note(gray(`${what} · session ${shortId(rt.session.id)}${existsSync(rt.session.path) ? "" : " (file is written with the first message)"}`));
		rt.reporter.status("idle");
		tui.requestRender(true);
		return true;
	};

	// Screen first: the editor and dock show at once and accept typing while plugins,
	// MCP and the session load. Enter/shortcuts wait for the runtime (startupInput below).
	let startupDone = false;
	const earlyInput = tui.addInputListener((data) => {
		if (startupDone) return undefined;
		// Before the runtime exists only plain typing reaches the editor; Enter, Ctrl+C and
		// shortcuts would need it. Ctrl+C twice still quits (no runtime to save).
		// Enter alone or at the end of a fast typed/pasted chunk ("text\r"): keep the text, drop
		// the submit. Kitty-encoded Enter (CSI 13 u) too.
		if (matchesKey(data, "enter") || matchesKey(data, "kpEnter" as never)) return { consume: true };
		if (/[\r\n]$/.test(data) && !data.startsWith("\x1b[200~")) return { data: data.replace(/[\r\n]+$/, "") };
		if (data === "\x03" || data === "\x04") {
			if (Date.now() - earlyCtrlC < 1500) {
				tui.stop();
				process.exit(130);
			}
			earlyCtrlC = Date.now();
			return { consume: true };
		}
		return undefined;
	});
	let earlyCtrlC = 0;
	if (process.env.TA_EARLY_UI !== "0") {
		process.stdout.on("resize", () => tui.requestRender(true));
		tui.start();
		// Draw the first frame now (requestRender is deferred to a timer, and the runtime's
		// synchronous setup would hold it back until everything is loaded).
		tui.requestRender(true);
		await new Promise((r) => setTimeout(r, 0));
	}
	rt = await Runtime.create(runtimeOpts({}));
	if (rt.unconfigured) {
		note(
			[
				bold("Welcome to ta."),
				"",
				"No model is configured yet. Either:",
				gray("  /login                 sign in to a provider (Claude, Codex, Copilot, xAI, Gemini, ...)"),
				gray(`  models.json            add a provider in ${join(agentDir(process.env), "models.json")} (README, First run)`),
				"",
				`Then use ${bold("/model")} to pick one. Your first message waits until then.`,
			].join("\n"),
		);
		tui.requestRender();
	}
	// Keys typed during startup sit in stdin until the event loop is free again: let them go
	// through the startup filter first (text kept, Enter dropped), then hand input over.
	if (process.env.TA_EARLY_UI !== "0") await new Promise((r) => setTimeout(r, 30));
	startupDone = true;
	earlyInput();

	wirePluginUi();
	thinkingBorder();
	setupCompletion();
	showHistory();
	// New release: one transcript line per version, plus a footer marker. Checked
	// at start and hourly (cache shared by all tabs), so long-running tabs hear too.
	const stopUpdates = watchUpdates(version, (u) => {
		update = u.version;
		// One plain line per change of state (a new release, or this tab on an old copy after
		// another tab updated); quiet, since it is news, not a warning.
		note(gray(u.notice));
	}, { runningDir: currentPackageDir(installDir()) });
	banner();
	for (const w of keyWarnings) note(yellow(w));
	// defaultProjectTrust "ask": a folder with project config and no decision yet. No blocking prompt here.
	if (defaultProjectTrust() === "ask" && !trustDecided(opts.cwd) && (existsSync(join(opts.cwd, ".ta")) || existsSync(join(opts.cwd, ".pi")) || existsSync(join(opts.cwd, ".agents", "skills"))))
		note(yellow(`this folder has project config (.ta, .pi or .agents/skills) that is not loaded until you trust it: /trust`));
	// Homebrew: the update left the old keg for the tab that ran it; reopened on the new one,
	// remove old kegs nothing uses any more (later, off the startup path).
	const brew = brewOf(installDir());
	if (brew && process.env.TA_UPDATED_FROM)
		setTimeout(() => {
			cleanupKegs(brew.prefix);
			// The old tim-agent formula, once this was the last tab on it (see retireOldFormula).
			void retireOldFormula(brew.prefix).catch(() => {});
		}, 5000).unref();
	if (process.env.TA_UPDATED_FROM) {
		const from = process.env.TA_UPDATED_FROM;
		note(green(`updated ${from} → ${version}`));
		delete process.env.TA_UPDATED_FROM;
		// What changed: one line per release (the full notes: /changelog). collapseChangelog: false
		// (pi's setting) shows the full notes here instead.
		try {
			const md = readFileSync(join(installDir(), "CHANGELOG.md"), "utf8");
			const full = piSettings().collapseChangelog === false;
			const notes = changelogSince(md, from, version, !full);
			if (notes) {
				transcript.addChild(new Markdown(notes, PAD, 0, mdTheme));
				if (!full) note(gray("full release notes: /changelog"));
			}
		} catch {}
	}
	rt.reporter.status("idle");

	// ---- input handling -------------------------------------------------------
	let running = false;
	let lastCtrlC = 0;
	let lastEsc = 0;
	let exitResolve!: (code: number) => void;
	const exited = new Promise<number>((r) => (exitResolve = r));
	/**
	 * Restart on the same session with the code now on disk (after /update):
	 * same terminal, same pid (execve) where the platform allows it.
	 */
	const relaunch = async (newVersion: string) => {
		const saved = !(rt.session as { ephemeral?: boolean }).ephemeral && existsSync(rt.session.path);
		const argv = relaunchArgs(process.argv.slice(2), saved ? rt.session.id : undefined);
		if (!saved) note(yellow("this session is not saved; the new version starts a fresh one"));
		// Homebrew puts each version in its own keg: reopen from the current one, not this tab's.
		const cli = join(currentPackageDir(installDir()), "dist", "cli.js");
		// Check before tearing this session down: a relaunch that cannot start would leave the
		// pane at a bare shell with nothing said (Windows /update, 2026-12-28).
		if (!existsSync(cli)) {
			note(red(`update installed, but the new version was not found at ${cli}: restart ta yourself (ta --session ${rt.session.id.slice(0, 8)})`));
			return;
		}
		stopUpdates();
		stopLoader();
		await rt.shutdown();
		unlockSession(rt.session.path);
		rt.reporter.status("idle");
		await Promise.race([rt.reporter.herdr.flush(), new Promise((r) => setTimeout(r, 1500))]);
		tui.stop();
		leaveTranscript();
		process.stdout.write(`${gray(`ta ${version} → ${newVersion}: reopening ${saved ? `session ${rt.session.id.slice(0, 8)}` : "a new session"}…`)}\n`);
		// The pane token was taken out of process.env (TerminalReporter); the reopened ta is this same
		// pane's agent, so it gets the token back (tsm's agent channel, OSC 7577 resume).
		const token = TerminalReporter.paneToken() ?? tsmEvents.paneToken();
		const env = { ...process.env, TA_UPDATED_FROM: version, ...(token ? { OSC7577_TOKEN: token } : {}) };
		const execve = (process as unknown as { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
		if (execve && process.platform !== "win32") {
			try {
				execve(process.execPath, [process.execPath, ...process.execArgv, cli, ...argv], env);
			} catch (e) {
				process.stdout.write(`execve failed (${(e as Error).message}); starting a child instead\n`);
			}
		}
		// No execve (Windows) inside tsm 0.5.81+: ask tsm to start the new version in this pane when
		// we exit, so no old ta stays behind as a waiting parent (100-250 MB per tab on x670).
		if (token && tsmCanRelaunch(process.env)) {
			// tsm starts it with the pane's environment, not this process's: carry what this ta was
			// started with (data folder, settings variables set in the shell before `ta`).
			const carry: Record<string, string> = { TA_UPDATED_FROM: version };
			for (const [k, v] of Object.entries(process.env)) if (v !== undefined && /^(TA_|PI_|TIM_AGENT_)[A-Za-z0-9_]*$/.test(k) && k !== "TA_UPDATED_FROM") carry[k] = v;
			process.stdout.write(relaunchSequence(token, [process.execPath, ...process.execArgv, cli, ...argv], carry));
			await new Promise((r) => setTimeout(r, 200));
			exitResolve(0);
			return;
		}
		const r = spawnSync(process.execPath, [...process.execArgv, cli, ...argv], { stdio: "inherit", env });
		if (r.error || (r.status && r.status !== 0 && r.status !== 130)) {
			const how = r.error ? r.error.message : `exit ${r.status}`;
			process.stdout.write(`${red(`ta ${newVersion} did not start (${how})`)}\n  reopen it with: ta${saved ? ` --session ${rt.session.id}` : ""}\n`);
		}
		exitResolve(r.status ?? 0);
	};

	const quit = (resumeClear: boolean) => {
		stopUpdates();
		void rt.shutdown();
		stopLoader();
		if (resumeClear) rt.reporter.resume(null);
		else rt.reporter.status("idle");
		tui.stop();
		leaveTranscript();
		// The resume command is printed after the UI is gone, on its own line so it
		// can be selected with a triple-click. Only for a saved session on a tty.
		const hint = resumeHint(rt);
		if (hint && process.stdout.isTTY) process.stdout.write(`${gray("To resume this session:")}\n${hint}\n`);
		// Let herdr reports reach the socket before the process exits.
		void Promise.race([rt.reporter.herdr.flush(), new Promise((r) => setTimeout(r, 2500))]).then(() => exitResolve(0));
	};

	// A running `!command` (Esc stops it).
	let bashAbort: AbortController | undefined;
	// Images pasted with Ctrl+V wait here until the next send.
	let pendingImages: ImageBlock[] = [];
	const run = async (text: string, images: ImageBlock[] = []) => {
		running = true;
		startLoader("thinking");
		try {
			await rt.prompt(text, images);
		} catch (e) {
			showError((e as Error).message);
		} finally {
			running = false;
			stopLoader();
		}
	};

	const command = async (line: string): Promise<boolean> => {
		const [cmd, ...restParts] = line.slice(1).split(" ");
		const rest = restParts.join(" ").trim();
		switch (cmd) {
			case "quit":
			case "exit":
				quit(true);
				return true;
			case "session":
				note(gray(`${rt.session.id}  ${rt.session.path}`));
				return true;
			case "update": {
				if (running) {
					note(yellow("busy: wait for the run to finish (or Esc), then /update"));
					return true;
				}
				const force = /--force\b/.test(rest);
				// All tabs share one install: when another install on this machine already has the
				// new release, this tab only has to restart on it (no network, no reinstall).
				if (!force) {
					// What the install on disk holds now. Newer than this tab: restart on it without
					// asking GitHub at all (another tab or brew already updated it; GitHub's anonymous
					// API limit, 60/h, runs out when many tabs update at once).
					const mine = runningPackage(currentPackageDir(installDir()));
					if (mine && compareVersions(mine.version, version) > 0) {
						note(green(`ta ${mine.version} is installed; restarting this session on it…`));
						await relaunch(mine.version);
						return true;
					}
				}
				startLoader("checking for a new release");
				let res: Awaited<ReturnType<typeof selfUpdate>>;
				try {
					res = await selfUpdate(version, { force, log: (m) => startLoader(m) });
				} catch (e) {
					stopLoader();
					note(red(`update failed: ${(e as Error).message}`));
					return true;
				}
				stopLoader();
				if (!res) {
					note(gray(`already on the latest release (${version}); /update --force reinstalls it`));
					return true;
				}
				for (const [p, err] of Object.entries(res.failed)) note(red(`${p}: ${err}`));
				if (!res.installed.length) return true;
				note(green(`installed ${res.to} into ${res.installed.join(", ")}`));
				await relaunch(res.to);
				return true;
			}
			case "version": {
				note(gray(`ta ${version} · node ${process.version} · ${installDir()}`));
				// Fresh lookup (bypasses the hourly cache) so the answer is current.
				const latest = await latestRelease(process.env, undefined, undefined, true);
				const u = latest ? await checkUpdate(version, process.env, [async () => latest], undefined, true) : undefined;
				if (!latest) note(yellow("could not check for a newer release (needs gh logged in with access to the repo, or GH_TOKEN)"));
				else if (u) {
					update = u.version;
					note(yellow(u.notice));
				} else note(gray(`up to date (latest release ${latest})`));
				return true;
			}
			case "name":
				// Without an argument, show the current name.
				if (rest) rt.rename(rest);
				note(gray(`name: ${rest || rt.session.settings().name || "(none)"}`));
				return true;
			case "context": {
				const w = rt.agent.state.model.contextWindow;
				note(gray(`${Math.round(rt.contextTokens() / 1000)}k / ${Math.round(w / 1000)}k tokens · compacts above ${Math.round((w - rt.compaction.reserveTokens) / 1000)}k`));
				return true;
			}
			case "thinking":
				try {
					rt.setThinking(rest);
					thinkingBorder();
					note(gray(`thinking ${rest}`));
				} catch (e) {
					note(red((e as Error).message));
				}
				return true;
			case "compact": {
				running = true;
				startLoader("compacting");
				// herdr: a manual compaction is model work; show it like a turn.
				rt.reporter.status("working", { msg: "compacting" });
				let ok = false;
				try {
					ok = await rt.maybeCompact(undefined, { force: true, focus: rest || undefined });
				} finally {
					rt.reporter.status("done", { msg: rt.session.settings().name });
					running = false;
					stopLoader();
				}
				if (!ok) note(gray("nothing to compact"));
				return true;
			}
			case "plugins": {
				const env = process.env;
				const [verb, ...nameParts] = rest.split(/\s+/);
				const name = nameParts.join(" ").trim();
				const specs = pluginSpecs(env, (verb === "on" || verb === "off") && !!name);
				if ((verb === "on" || verb === "off") && name) {
					const norm = (s: string) => s.replace(/@[^@/]+$/, "");
					const next = verb === "on" ? [...specs.filter((s) => norm(s) !== norm(name)), name] : specs.filter((s) => norm(s) !== norm(name));
					if (env.TA_PLUGINS !== undefined) note(yellow("TA_PLUGINS is set and overrides plugins.json for this shell"));
					const file = savePluginSpecs(next, env);
					note(gray(`${verb === "on" ? "enabled" : "disabled"} ${name} in ${file} - takes effect in the next session (restart ta)`));
					return true;
				}
				const loaded = new Set((rt.plugins?.loaded ?? []).map((f) => f));
				const lines = availablePlugins(agentDir(env)).map((a) => {
					const on = specs.some((s) => s.replace(/@[^@/]+$/, "") === a);
					const files = resolvePlugin(a, agentDir(env));
					const running = files.some((f) => loaded.has(f));
					return `  ${on ? green("●") : gray("○")} ${a}${on && !running ? red(" (enabled, failed to load)") : ""}`;
				});
				note(`${bold("Plugins")} ${gray("(/plugins on|off <name>)")}\n${lines.join("\n")}`);
				return true;
			}
			case "new":
				await switchSession({ session: undefined, sessionStore: undefined }, "new session");
				return true;
			case "resume": {
				let id: string | undefined = rest && rest !== "all" ? rest : undefined;
				if (!id) {
					const all = rest === "all";
					const list = listSessions(sessionsRoot(), opts.cwd, { all, dirName: cwdDirName(opts.cwd) }).filter((i) => i.id !== rt.session.id);
					id = await picker(
						all ? "Resume (all folders)" : "Resume",
						list.map((i) => ({ value: i.id, label: truncateToWidth(sessionLabel(i), 70), description: `${ago(i.mtime)} · ${i.messages} msgs${all ? ` · ${i.cwd.replace(process.env.HOME ?? "", "~")}` : ""} · ${shortId(i.id)}` })),
						{ hint: all ? undefined : "type to filter · /resume all for every folder" },
					);
				}
				if (id) await switchSession({ session: id, sessionStore: undefined }, `resumed ${shortId(id)}`);
				return true;
			}
			case "import": {
				if (!rest) {
					note(red("usage: /import <path to .jsonl>"));
					return true;
				}
				const file = rest.replace(/^~(?=\/)/, process.env.HOME ?? "~");
				if (!existsSync(file)) {
					note(red(`no such file: ${file}`));
					return true;
				}
				await switchSession({ session: file, sessionStore: undefined }, `imported ${file}`);
				return true;
			}
			case "clone": {
				rt.reporter.status("idle");
				const from = shortId(rt.session.id);
				const copy = SessionStore.copyBranch(rt.session, sessionsRoot(), opts.cwd);
				await switchSession({ sessionStore: copy, session: undefined }, `cloned ${from} → ${shortId(copy.id)}`);
				return true;
			}
			case "fork": {
				const entries = rt.session.getTreeEntries();
				const onPath = rt.session.branchIds();
				const rows = treeRows(entries, onPath, rt.session.leafId).filter((r) => r.role === "user" && r.onPath);
				if (!rows.length) {
					note(gray("no messages yet"));
					return true;
				}
				const id = await picker(
					"Fork from message (the copy ends just before it; its text goes to the editor)",
					rows.reverse().map((r) => ({ value: r.id, label: `❯ ${r.label}`, description: "user" })),
				);
				if (!id) return true;
				const e = entries.find((x) => x.id === id)!;
				const from = shortId(rt.session.id);
				const copy = SessionStore.copyBranch(rt.session, sessionsRoot(), opts.cwd, e.parentId);
				if (await switchSession({ sessionStore: copy, session: undefined }, `forked ${from} → ${shortId(copy.id)}`)) editor.setText(entryText(e));
				return true;
			}
			case "tree": {
				// /tree filters: default (user + assistant), user-only, labeled-only, all (incl. tool results).
				// treeFilterMode: initial filter (no-tools shows as default here).
				const fm = ps.treeFilterMode;
				let filter: "default" | "user" | "labeled" | "all" = fm === "user-only" ? "user" : fm === "labeled-only" ? "labeled" : fm === "all" ? "all" : "default";
				let pickedId: string | undefined;
				for (;;) {
					const entries = rt.session.getTreeEntries();
					const onPath = rt.session.branchIds();
					const labels = rt.session.labels();
					let rows = treeRows(entries, onPath, rt.session.leafId, filter === "all");
					if (filter === "user") rows = rows.filter((r) => r.role === "user");
					if (filter === "labeled") rows = rows.filter((r) => labels.has(r.id));
					if (!rows.length && filter === "default") {
						note(gray("no messages yet"));
						return true;
					}
					const res = await picker(
						`Tree · ${filter} (● current branch · ▸ you are here)`,
						rows.reverse().map((r) => ({
							value: r.id,
							label: `${"  ".repeat(Math.min(r.depth, 8))}${r.isLeaf ? th.fg("accent", "▸ ") : r.onPath ? "● " : "○ "}${r.role === "user" ? "❯ " : ""}${labels.has(r.id) ? th.fg("warning", `[${labels.get(r.id)}] `) : ""}${r.label}`,
							description: r.role,
						})),
						{
							selected: pickedId ?? rt.session.leafId ?? undefined,
							hint: `Enter go · ${keyText("app.tree.editLabel")} label · ${keyText("app.tree.filter.userOnly")} user only · ${keyText("app.tree.filter.labeledOnly")} labeled · ${keyText("app.tree.filter.all")} all · ${keyText("app.tree.filter.default")} default`,
							onKey: (d) => (isAction(d, "app.tree.editLabel") || isAction(d, "app.tree.filter.userOnly") || isAction(d, "app.tree.filter.labeledOnly") || isAction(d, "app.tree.filter.all") || isAction(d, "app.tree.filter.default") ? "close" : undefined),
						},
					);
					if (!res) return true;
					if (res.startsWith("\u0000key:")) {
						const [, key, cur] = /^\u0000key:([\s\S]*):([^:]*)$/.exec(res) ?? [];
						pickedId = cur || undefined;
						if (isAction(key, "app.tree.editLabel") && cur) {
							const v = await dialogInput(`Label for this entry (empty clears)`, labels.get(cur) ?? "");
							if (v !== undefined) rt.session.setLabel(cur, v.trim() || undefined);
						} else if (isAction(key, "app.tree.filter.userOnly")) filter = filter === "user" ? "default" : "user";
						else if (isAction(key, "app.tree.filter.labeledOnly")) filter = filter === "labeled" ? "default" : "labeled";
						else if (isAction(key, "app.tree.filter.all")) filter = filter === "all" ? "default" : "all";
						else if (isAction(key, "app.tree.filter.default")) filter = "default";
						continue;
					}
					const e = entries.find((x) => x.id === res)!;
					const isUser = e.type === "message" && (e.message as { role: string }).role === "user";
					// A user message goes back to the editor and the leaf moves to its parent;
					// any other entry becomes the leaf. The next message starts a new branch there.
					const target = isUser ? e.parentId : e.id;
					if (target === rt.session.leafId) return true;
					// Leaving a branch can leave a summary of it on the new one.
					let summarize = loadUserSettings().branchSummary !== false && rt.session.abandonedPath(target).some((x) => x.type === "message");
					// pi's settings "branchSummary.skipPrompt": no question, no summary.
					if (summarize && (piSettings().branchSummary as { skipPrompt?: boolean } | undefined)?.skipPrompt === true) summarize = false;
					if (summarize) {
						const ans = await picker("Summarize the branch you are leaving?", [
							{ value: "yes", label: "Yes, summarize it", description: "the next turn knows what happened there" },
							{ value: "no", label: "No summary" },
						], { width: 60 });
						if (!ans) return true;
						summarize = ans === "yes";
					}
					running = true;
					startLoader(summarize ? "summarizing the branch" : "moving");
					try {
						const how = await rt.branchTo(target, { summarize });
						if (how === "cancelled") {
							note(gray("/tree: cancelled by an extension"));
							return true;
						}
						transcript.clear();
						showHistory();
						banner();
						note(gray(`${how === "summarized" ? "branch summarized · " : ""}${isUser ? "branch point: edit the message and send it to start a new branch" : "continuing from the selected entry"}`));
						if (isUser) editor.setText(entryText(e));
					} catch (err) {
						note(red(`tree: ${(err as Error).message}`));
					} finally {
						running = false;
						stopLoader();
					}
					return true;
				}
			}
			case "copy": {
				const t = lastAnswer();
				if (!t) {
					note(gray("no answer to copy yet"));
					return true;
				}
				try {
					note(gray(`copied ${t.length} chars (${copyToClipboard(t)})`));
				} catch (e) {
					note(red((e as Error).message));
				}
				return true;
			}
			case "export": {
				try {
					const p = exportSession({ cwd: opts.cwd, id: rt.session.id, name: rt.session.settings().name, sessionPath: rt.session.path, branch: rt.session.branch(), target: rest || undefined });
					note(gray(`exported to ${p}`));
				} catch (e) {
					note(red(`export failed: ${(e as Error).message}`));
				}
				return true;
			}
			case "share": {
				const dest = String(ps.sessionShareDestination ?? "auto");
				if (dest === "radius") {
					note(red("share: sessionShareDestination is radius, which needs a Radius login (ta shares to a GitHub gist; set it to auto or gist)"));
					return true;
				}
				try {
					const p = exportSession({ cwd: tmpdir(), id: rt.session.id, name: rt.session.settings().name, sessionPath: rt.session.path, branch: rt.session.branch() });
					const url = execFileSync("gh", ["gist", "create", p, "-d", `ta session ${rt.session.id.slice(0, 8)}`], { encoding: "utf8", timeout: 30_000 }).trim().split("\n").pop() ?? "";
					note(`${gray("shared (secret gist):")} ${url}`);
					// PI_SHARE_VIEWER_URL / TA_SHARE_VIEWER_URL (pi): a viewer that renders the gist by id.
					const viewer = process.env.TA_SHARE_VIEWER_URL || process.env.PI_SHARE_VIEWER_URL;
					const gistId = url.split("/").pop();
					if (viewer && gistId) note(`${gray("viewer:")} ${viewer.endsWith("/") || viewer.endsWith("=") ? viewer : `${viewer}/`}${gistId}`);
				} catch (e) {
					note(red(`share failed (needs gh logged in): ${(e as Error).message.split("\n")[0]}`));
				}
				return true;
			}
			case "bug": {
				// A report the user can post as a public issue on GitHub (or save to a file): version,
				// platform, model, plugins, the last error and the tail of the conversation, all
				// redacted (keys, tokens, the home path). Nothing is sent before the preview is shown
				// and confirmed.
				const env = process.env;
				const report = buildBugReport({
					version,
					description: rest,
					lastError,
					model: rt.modelId,
					provider: rt.providerId,
					thinking: String(rt.agent.state.thinkingLevel ?? "off"),
					plugins: (rt.plugins?.loaded ?? []).map((f) => String(f).split(/[\\/]/).slice(-2).join("/")),
					transcript: transcriptTail(rt.agent.state.messages as unknown[]),
					env,
				});
				note(gray("Report (redacted; this is what will be posted):"));
				note(report);
				const post = await confirm(`Post this as a PUBLIC issue on github.com/${REPO}?`, {
					no: "No, save to a file",
					yes: "Yes, post it",
					noted: ["posting", "saved"],
				});
				const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
				const saveFile = () => {
					const p = reportFile(opts.cwd, stamp);
					try {
						writeFileSync(p, `${report}\n`);
						note(`${gray("saved:")} ${p}`);
						note(gray(`attach it to a new issue: https://github.com/${REPO}/issues/new`));
					} catch (e) {
						note(red(`could not save the report: ${(e as Error).message}`));
					}
				};
				if (!post) {
					saveFile();
					return true;
				}
				try {
					const url = execFileSync("gh", ["issue", "create", "-R", REPO, "-t", bugTitle(rest, version), "-b", report], { encoding: "utf8", timeout: 30_000 }).trim();
					note(`${gray("issue:")} ${url}`);
				} catch (e) {
					note(red(`could not open an issue (needs gh logged in): ${(e as Error).message.split("\n")[0]}`));
					saveFile();
				}
				return true;
			}
			case "reload": {
				running = true;
				startLoader("reloading");
				try {
					const lines = await rt.reload();
					for (const w of loadKeybindings()) note(yellow(w));
					setupCompletion();
					note(gray(`reloaded · ${lines.join(" · ")}`));
				} catch (e) {
					note(red(`reload failed: ${(e as Error).message}`));
				} finally {
					running = false;
					stopLoader();
				}
				return true;
			}
			case "hotkeys":
				note(`${bold("Keys")}\n${gray(hotkeysText((a) => keyText(a as never), `\n(${keybindingsPath()} changes them; /reload applies)`))}`);
				return true;
			case "changelog": {
				try {
					const md = changelog(REPO, 5);
					transcript.addChild(new Markdown(md, PAD, 0, mdTheme));
					phoneCapture?.push(md);
				} catch {
					note(red("changelog needs gh logged in with access to the repo"));
				}
				return true;
			}
			case "settings": {
				const cur = loadUserSettings();
				const themeNow = cur.theme === "tim" || !cur.theme ? "ta" : cur.theme;
				const items = [
					{ value: "theme", label: `theme: ${themeNow}`, description: "ta (own look) · dark · light · next start" },
					{ value: "model", label: `default model: ${cur.defaultModel ?? "(settings.json defaultModel)"}`, description: "new sessions" },
					{ value: "thinking", label: `default thinking: ${cur.defaultThinking ?? "(settings.json default)"}`, description: "new sessions" },
					{ value: "update", label: `update check: ${cur.updateCheck === false ? "off" : "on"}`, description: "start + hourly" },
					{ value: "tuimode", label: `screen: ${tuiMode}`, description: "fullscreen: scrollable view, search (Ctrl+Shift+F), mouse · next start" },
					{ value: "scoped", label: `Ctrl+P models: ${(cur.scopedModels ?? []).length ? cur.scopedModels!.join(", ") : "all"}`, description: "/scoped-models" },
					{ value: "modelthinking", label: `thinking for ${rt.modelId}: ${cur.modelThinkingLevels?.[rt.modelId] ?? "(default)"}`, description: "per-model default" },
					{ value: "steer", label: `steering: ${cur.steeringMode ?? "one-at-a-time"}`, description: "queued Enter messages: one per turn, or all together" },
					{ value: "follow", label: `follow-ups: ${cur.followUpMode ?? "one-at-a-time"}`, description: "queued Alt+Enter messages" },
					{ value: "progress", label: `tab progress: ${cur.terminalProgress ? "on" : "off"}`, description: "spinner in the terminal tab while working (OSC 9;4)" },
					{ value: "branch", label: `branch summary in /tree: ${cur.branchSummary === false ? "off" : "on"}`, description: "summarize the branch you leave" },
				];
				const what = await picker("Settings", items, { hint: `saved to ${settingsPath()}` });
				if (what === "theme") {
					const v = await picker("Theme", ["ta", "dark", "light"].map((x) => ({ value: x, label: x, description: x === themeNow ? "current" : undefined })), { selected: themeNow, width: 50 });
					if (v) note(gray(`theme ${v} saved - restart ta to apply (${saveUserSettings({ theme: v === "ta" ? undefined : v }) && settingsPath()})`));
				} else if (what === "model") {
					const v = await picker("Default model", [{ value: "-", label: "(settings.json defaultModel)" }, ...rt.modelIds().map((x) => ({ value: x, label: x }))], { selected: cur.defaultModel, width: 50 });
					if (v) saveUserSettings({ defaultModel: v === "-" ? undefined : v }), note(gray(`default model: ${v === "-" ? "settings.json's" : v}`));
				} else if (what === "thinking") {
					const v = await picker("Default thinking", [{ value: "-", label: "(settings.json default)" }, ...["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((x) => ({ value: x, label: x }))], { selected: cur.defaultThinking, width: 50 });
					if (v) saveUserSettings({ defaultThinking: v === "-" ? undefined : v }), note(gray(`default thinking: ${v === "-" ? "settings.json's" : v}`));
				} else if (what === "update") {
					saveUserSettings({ updateCheck: cur.updateCheck === false ? undefined : false });
					note(gray(`update check ${cur.updateCheck === false ? "on" : "off"}`));
				} else if (what === "tuimode") {
					const next = tuiMode === "regular" ? "fullscreen" : "regular";
					saveUserSettings({ tuiMode: next });
					note(gray(`screen: ${next} from the next start (/update or reopen the session; --tui-mode for one run)`));
				} else if (what === "scoped") return command("/scoped-models");
				else if (what === "modelthinking") {
					const v = await picker(`Default thinking for ${rt.modelId}`, [{ value: "-", label: "(default)" }, ...rt.thinkingLevels().map((x) => ({ value: x, label: x }))], { selected: cur.modelThinkingLevels?.[rt.modelId], width: 50 });
					if (v) {
						const m = { ...(cur.modelThinkingLevels ?? {}) };
						if (v === "-") delete m[rt.modelId];
						else m[rt.modelId] = v;
						saveUserSettings({ modelThinkingLevels: Object.keys(m).length ? m : undefined });
						note(gray(`${rt.modelId}: thinking ${v === "-" ? "default" : v} for new sessions`));
					}
				} else if (what === "steer" || what === "follow") {
					const key = what === "steer" ? "steeringMode" : "followUpMode";
					const next = (cur[key] ?? "one-at-a-time") === "one-at-a-time" ? "all" : "one-at-a-time";
					saveUserSettings({ [key]: next === "one-at-a-time" ? undefined : next });
					if (what === "steer") rt.agent.steeringMode = next;
					else rt.agent.followUpMode = next;
					note(gray(`${what === "steer" ? "steering" : "follow-ups"}: ${next}`));
				} else if (what === "progress") {
					saveUserSettings({ terminalProgress: cur.terminalProgress ? undefined : true });
					rt.reporter.progress = !cur.terminalProgress;
					note(gray(`tab progress ${cur.terminalProgress ? "off" : "on"}`));
				} else if (what === "branch") {
					saveUserSettings({ branchSummary: cur.branchSummary === false ? undefined : false });
					note(gray(`branch summary ${cur.branchSummary === false ? "on" : "off"}`));
				}
				return true;
			}
			case "scoped-models": {
				// One picker stays open while toggling: closing and reopening it after
				// each Enter let fast keys land in the editor in between.
				const chosen = new Set(loadUserSettings().scopedModels ?? []);
				const items = () => [
					{ value: "=done", label: bold("done"), description: chosen.size ? `${chosen.size} selected` : "none selected = all models" },
					{ value: "=all", label: "clear (all models)" },
					...rt.modelIds().map((id) => ({ value: id, label: `${chosen.has(id) ? green("●") : gray("○")} ${id}` })),
				];
				await picker("Ctrl+P models (Enter toggles · Esc saves)", items(), {
					width: 60,
					hint: "",
					onToggle: (v) => {
						if (v === "=done") return "close";
						if (v === "=all") chosen.clear();
						else if (chosen.has(v)) chosen.delete(v);
						else chosen.add(v);
						return items();
					},
				});
				saveUserSettings({ scopedModels: chosen.size ? [...chosen] : undefined });
				note(gray(`Ctrl+P cycles: ${chosen.size ? [...chosen].join(", ") : "all models"}`));
				return true;
			}
			case "mcp": {
				const hub = rt.mcp;
				const [verb, name] = rest.split(/\s+/);
				if (!hub || !hub.list().length) {
					note(gray(`no MCP servers configured (${join(agentDir(process.env), "mcp.json")}${isTrusted(opts.cwd) ? ", .pi/mcp.json" : ""})`));
					return true;
				}
				const saveOff = () => saveUserSettings({ mcpDisabled: hub.list().filter((x) => !hub.isEnabled(x.name)).map((x) => x.name) });
				if (verb && name) {
					if (verb === "off") {
						hub.setDisabled(name, true);
						hub.disconnect(name);
						saveOff();
					} else if (verb === "login") {
						const spec = hub.spec(name);
						if (!spec?.url) {
							note(red(`${name}: sign-in is only for HTTP servers`));
							return true;
						}
						const paste = { cancel: () => {} };
						try {
							await mcpLogin(name, spec.url, spec.oauth ?? {}, {
								open: (url) => {
									note(`${bold(`Sign in to ${name}`)} ${gray("(opening the browser; over SSH open this URL elsewhere and paste the redirected URL below)")}\n${url}`);
									openUrl(url);
								},
								paste: new Promise((res) => {
									paste.cancel = () => res(undefined);
									void dialogInput(`Waiting for the browser… or paste the redirected URL (Esc to wait)`, "").then((v) => res(v || undefined));
								}),
							}, process.env, hub.wwwAuth.get(name));
							note(gray(`${name}: signed in, connecting…`));
							await hub.connect(name);
							rt.refreshTools();
						} catch (e) {
							note(red(`${name}: ${(e as Error).message}`));
						} finally {
							closeDialog();
						}
					} else if (verb === "logout") {
						const spec = hub.spec(name);
						note(gray(spec?.url && mcpLogout(name, spec.url) ? `${name}: signed out` : `${name}: no stored sign-in`));
						hub.disconnect(name);
						rt.refreshTools();
					} else if (verb === "on" || verb === "reconnect") {
						hub.setDisabled(name, false);
						saveOff();
						note(gray(`connecting ${name}…`));
						await hub.connect(name);
					}
				}
				const icon = (st: string) => (st === "connected" ? green("●") : st === "failed" ? red("✗") : st === "needs-auth" ? yellow("🔒") : st === "connecting" ? yellow("◐") : gray("○"));
				note(
					`${bold("MCP servers")} ${gray("(/mcp on|off|reconnect|login|logout <name>)")}\n${hub
						.list()
						.map((x) => `  ${icon(x.state)} ${x.name} ${gray(`${x.transport} · ${x.state}${x.tools ? ` · ${x.tools} tools` : ""} · ${hub.spec(x.name)?.exposure ?? "codemode"}${hub.isEnabled(x.name) ? "" : " · disabled"}`)}${x.error ? `\n    ${red(truncateToWidth(x.error, 160))}` : ""}`)
						.join("\n")}`,
				);
				return true;
			}
			case "trust": {
				const off = rest === "off";
				setTrusted(opts.cwd, !off);
				note(gray(`${off ? "untrusted" : "trusted"} ${opts.cwd}: .pi/prompts and .pi/mcp.json ${off ? "no longer load" : "load"} (run /reload)`));
				return true;
			}
			case "login": {
				// /login: subscriptions and API keys of pi-ai's providers, stored in auth.json
				// (the data folder's). "litellm" keeps ta's own LiteLLM key.
				const auth = await import("./auth.ts");
				const choices = await auth.loginChoices();
				const id =
					rest.trim() ||
					(await picker(
						"Sign in",
						[{ value: "litellm", label: "LiteLLM (ta's own key)", description: "~/.config/ta/auth.json" }, { value: "llama.cpp", label: "llama.cpp router", description: "llama.cpp · server URL and optional key" }, ...choices.map((c) => ({ value: c.id, label: c.name, description: `${c.id}${c.signedIn ? ` · signed in (${c.signedIn})` : ""}${c.oauth ? "" : " · API key"}` }))],
						{ width: 80 },
					));
				if (!id) return true;
				if (id === "litellm") {
					const key = await dialogInput("LiteLLM API key", "saved to ~/.config/ta/auth.json, mode 600", true);
					if (key) note(gray(`key saved to ${saveApiKey(key.trim())} - used from the next session (restart or /new)`));
					return true;
				}
				if (id === "llama.cpp") {
					// Stored as an api_key credential with LLAMA_BASE_URL in env.
					const url = (await dialogInput("llama.cpp server URL", "Enter for http://127.0.0.1:9931"))?.trim() || "http://127.0.0.1:9931";
					const key = (await dialogInput("llama.cpp API key", "empty for none", true))?.trim();
					closeDialog();
					const { FileCredentialStore, authPath } = auth;
					await new FileCredentialStore(authPath()).modify("llama.cpp", async () => ({ type: "api_key", ...(key ? { key } : {}), env: { LLAMA_BASE_URL: url } }) as never);
					await rt.reloadAuth();
					const n = rt.modelIds().filter((m) => m.startsWith("llama.cpp/")).length;
					note(n ? green(`llama.cpp: ${n} models in /model`) : yellow(`llama.cpp: saved, but ${url} did not answer (is \`llama serve\` running?)`));
					return true;
				}
				const ac = new AbortController();
				try {
					const name = await auth.loginProvider(
						id,
						{
							say: (t) => note(t),
							ask: (m, secret) => dialogInput(m, secret ? "hidden from the transcript" : undefined, !!secret),
							choose: (m, opts) => picker(m, opts.map((x) => ({ value: x.id, label: x.label, description: x.description }))),
							open: (url) => openUrl(url),
						},
						{ signal: ac.signal },
					);
					closeDialog();
					await rt.reloadAuth();
					note(green(`${name}: signed in · its models are in /model`));
					if (!rt.unconfigured && rt.modelId !== "ta-none/none") note(green(`model ${rt.modelId} (ready)`));
				} catch (e) {
					closeDialog();
					note(red(`${id}: ${(e as Error).message}`));
				}
				return true;
			}
			case "logout": {
				const auth = await import("./auth.ts");
				const stored = Object.keys(auth.readAuth());
				const id = rest.trim() || (await picker("Sign out", [{ value: "litellm", label: "LiteLLM (ta's own key)" }, ...stored.map((x) => ({ value: x, label: x }))], { width: 60 }));
				if (!id) return true;
				if (id === "litellm") note(gray(removeApiKey() ? "saved key removed - the key from models.json is used from the next session" : "no saved key"));
				else {
					note(gray((await auth.logoutProvider(id)) ? `${id}: signed out (auth.json in the data folder)` : `${id}: nothing stored`));
					await rt.reloadAuth();
				}
				return true;
			}
			case "llama": {
				const L = await import("./llama.ts");
				const cfg = L.llamaConfig();
				if (!cfg) {
					note(yellow("llama.cpp is not configured: /login llama.cpp (or set LLAMA_BASE_URL)"));
					return true;
				}
				try {
					const list = await L.llamaModels(cfg);
					if (!list.length) {
						note(gray(`llama.cpp (${cfg.url}): no models`));
						return true;
					}
					const order = (m: { status: { value: string } }) => (m.status.value === "loaded" ? 0 : m.status.value === "sleeping" ? 1 : 2);
					const pick = await picker(
						`llama.cpp ${cfg.url}`,
						[...list].sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id)).map((m) => ({ value: m.id, label: `${m.status.value === "loaded" ? "●" : "○"} ${m.id}`, description: m.status.value === "loaded" ? "loaded · Enter unloads" : `${m.status.value} · Enter loads` })),
						{ width: 90 },
					);
					if (!pick) return true;
					const m = list.find((x) => x.id === pick)!;
					running = true;
					startLoader(`${m.status.value === "loaded" ? "unloading" : "loading"} ${pick}`);
					try {
						if (m.status.value === "loaded") await L.llamaUnload(cfg, pick);
						else await L.llamaLoad(cfg, pick);
						await rt.reloadAuth();
						note(green(`llama.cpp: ${pick} ${m.status.value === "loaded" ? "unloaded" : "loaded · /model llama.cpp/" + pick}`));
					} finally {
						running = false;
						stopLoader();
					}
				} catch (e) {
					note(red(`llama.cpp (${cfg.url}): ${(e as Error).message}`));
				}
				return true;
			}
			case "litellm": {
				try {
					const ids = await rt.routerModels();
					const known = ids.filter((x) => rt.modelIds().includes(x));
					const extra = ids.filter((x) => !rt.modelIds().includes(x));
					note(`${bold("LiteLLM models")} ${gray(`(${ids.length} on the proxy; /model <id> uses any of them)`)}\n${gray(`  in models.json: ${known.join(", ")}`)}${extra.length ? `\n${gray(`  proxy only: ${extra.join(", ")}`)}` : ""}`);
				} catch (e) {
					note(red(`LiteLLM: ${(e as Error).message}`));
				}
				return true;
			}
			case "model": {
				// A models.json edited while ta runs (a first run) is picked up without a restart.
				const wasUnconfigured = rt.unconfigured;
				rt.reloadProvider();
				if (wasUnconfigured && !rt.unconfigured) note(green(`model ${rt.modelId} (ready)`));
				if (!rt.modelIds().length) {
					note(yellow(`no models yet: add a provider to ${join(agentDir(process.env), "models.json")} (README, First run), or /login`));
					return true;
				}
				if (rest) {
					try {
						await rt.selectModel(rest);
						note(gray(`model ${rt.modelId}`));
					} catch (e) {
						note(red((e as Error).message));
					}
					return true;
				}
				pickModel();
				return true;
			}
		}
		if (rt.plugins && (await rt.plugins.runCommand(cmd, rest))) return true;
		return false;
	};

	/** ctx.ui.setEditorComponent factory currently installed (getEditorComponent). */
	let editorFactory: ((...a: unknown[]) => unknown) | undefined;
	/** Keybindings view given to a custom editor factory: app.* from ta's keys, tui.* from pi-tui's. */
	const keybindingsForEditor = {
		matches: (data: string, action: string) => (action.startsWith("app.") ? isAction(data, action as never) : getTuiKeybindings().matches(data, action as never)),
		getKeys: (action: string) => (action.startsWith("app.") ? keysFor(action) : getTuiKeybindings().getKeys(action as never)),
		getDefinition: (action: string) => ({ keys: action.startsWith("app.") ? keysFor(action) : [] }),
		getConflicts: () => [],
	};

	/** Filterable picker: type to filter (substring), Enter picks, Esc cancels. */
	const picker = (
		title: string,
		initialItems: Array<{ value: string; label: string; description?: string }>,
		o: {
			selected?: string;
			width?: number | `${number}%`;
			hint?: string;
			/** Extra keys: return a string to close with "<key>:<value>" (the current item); "keep" to swallow the key. */
			onKey?: (data: string, current: string | undefined) => "close" | "keep" | undefined;
			/** Enter toggles instead of picking: return new items to stay open (selection kept), "close" to finish. */
			onToggle?: (value: string) => Array<{ value: string; label: string; description?: string }> | "close";
		} = {},
	) =>
		new Promise<string | undefined>((resolve) => {
			let items = initialItems;
			if (!items.length) {
				note(gray(`${title}: nothing to choose`));
				return resolve(undefined);
			}
			let filter = "";
			const box = new Container();
			const head = new Text("", PAD, 0);
			box.addChild(head);
			let list: SelectList;
			const holder = new Container();
			box.addChild(holder);
			const build = () => {
				const q = filter.toLowerCase();
				const shown = q ? items.filter((i) => `${i.label} ${i.description ?? ""} ${i.value}`.toLowerCase().includes(q)) : items;
				holder.clear();
				list = new SelectList(shown.length ? shown : [{ value: "", label: gray("(no match)") }], Math.min(14, Math.max(1, shown.length)), selectTheme, { minPrimaryColumnWidth: 30, maxPrimaryColumnWidth: Math.max(30, Math.floor(terminal.columns * 0.55)) });
				const cur = shown.findIndex((i) => i.value === o.selected);
				if (cur >= 0 && !q) list.setSelectedIndex(cur);
				list.onSelect = (i) => {
					if (!i.value) return;
					if (!o.onToggle) return done(i.value);
					const next = o.onToggle(i.value);
					if (next === "close") return done(i.value);
					items = next;
					o.selected = i.value;
					build();
					tui.requestRender();
				};
				list.onCancel = () => done(undefined);
				holder.addChild(list);
				head.setText(`${bold(title)} ${gray(filter ? `filter: ${filter}` : o.hint ?? "type to filter · Enter picks · Esc cancels")}`);
			};
			const keys = {
				render: (w: number) => box.render(w),
				invalidate: () => box.invalidate(),
				handleInput: (data: string) => {
					const current = (list as unknown as { filteredItems?: Array<{ value: string }>; selectedIndex?: number }).filteredItems?.[(list as unknown as { selectedIndex: number }).selectedIndex]?.value;
					const k = o.onKey?.(data, current);
					if (k === "close") return done(`\u0000key:${data}:${current ?? ""}`);
					if (k === "keep") return;
					if (matchesKey(data, "backspace")) {
						filter = filter.slice(0, -1);
						build();
					} else if (data.length === 1 && data >= " " && data !== "\x7f") {
						filter += data;
						build();
					} else list.handleInput(data);
					tui.requestRender();
				},
			};
			build();
			const handle = tui.showOverlay(keys as never, { anchor: "center", width: o.width ?? "80%" });
			let closed = false;
			const done = (v: string | undefined) => {
				if (closed) return;
				closed = true;
				handle.hide();
				tui.setFocus(editor);
				tui.requestRender();
				resolve(v);
			};
			tui.setFocus(keys as never);
			tui.requestRender();
		});

	const entryText = (e: { [k: string]: unknown }) => {
		const m = e.message as { content?: unknown } | undefined;
		const c = m?.content;
		return typeof c === "string" ? c : ((c as Array<{ type: string; text?: string }>) ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
	};
	const sessionsRoot = () => sessionsRootOf(process.env, opts.cwd);
	const lastAnswer = () => {
		const m = [...rt.agent.state.messages].reverse().find((x) => x.role === "assistant" && ((x as { content: Array<{ type: string }> }).content ?? []).some((c) => c.type === "text"));
		return m ? ((m as { content: Array<{ type: string; text?: string }> }).content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim()) : "";
	};
	/** Scoped models for Ctrl+P (settings), else all. */
	const cycleModels = () => {
		// --models for this run, else /scoped-models, else enabledModels setting, else all.
		const ids = rt.modelIds();
		const flag = process.env.TA_SCOPED_MODELS;
		if (flag) {
			const hit = matchPatterns(ids, flag);
			if (hit.length) return hit;
		}
		const scoped = (loadUserSettings().scopedModels ?? []).filter((m) => ids.includes(m));
		if (scoped.length) return scoped;
		const enabled = piSettings().enabledModels as string[] | undefined;
		const hit = Array.isArray(enabled) && enabled.length ? matchPatterns(ids, enabled.join(",")) : [];
		return hit.length ? hit : ids;
	};

	/** /model picker: every provider's models, type to filter. */
	const pickModel = () => {
		const items = rt.modelIds().map((id) => {
			const { provider, spec } = rt.resolveRef(id);
			const ctx = spec.contextWindow ? `${Math.round(spec.contextWindow / 1000)}k` : "";
			return { value: id, label: id, description: [id === rt.modelId ? "current" : "", provider, ctx].filter(Boolean).join(" · ") };
		});
		void picker(`Model (${items.length} · type to filter)`, items, { selected: rt.modelId, width: 70 }).then((v) => {
			if (!v) return;
			rt.selectModel(v).then(
				() => note(gray(`model ${rt.modelId}`)),
				(e) => note(red((e as Error).message)),
			);
		});
	};

	const fromPhone = (n: number) => `(${n} image${n > 1 ? "s" : ""} attached, from the phone)`;
	// `photos`: pictures sent from the phone with this message (not the ones pasted here).
	const submit = async (raw: string, followUp: boolean, photos: ImageBlock[] = []) => {
		const text = raw.trim();
		if (pendingInput) {
			const r = pendingInput;
			pendingInput = undefined;
			editor.setText("");
			r(text || undefined);
			return;
		}
		// Enter on an empty editor sends pasted pictures on their own.
		if (!text && !pendingImages.length && !photos.length) return;
		// First run: nothing to talk to yet. Slash commands still work (/login, /model, /bug, ...).
		if (rt.unconfigured && (!text.startsWith("/") || leadingPath(text, opts.cwd))) {
			// Nothing to send to yet: explain instead of queueing the message (the editor is cleared,
			// so a "/model" typed next is a command, not part of this text).
			note(yellow(`no model configured yet: /login to sign in, or add a provider to models.json (README, First run)`));
			return;
		}
		if (text) editor.addToHistory?.(text);
		editor.setText("");
		// A prompt that starts with a path (a file dragged into the terminal) is a prompt, not a command.
		// Neither is a text that comes with photos: a command would drop them.
		if (!photos.length && text.startsWith("/") && !text.startsWith("//") && !text.startsWith("/skill:") && !leadingPath(text, opts.cwd)) {
			// Commands that only read state or switch model/thinking work while a response streams
			// (like pi): the switch reaches the next request of the same run.
			if (running && !/^\/(context|session|name|version|hotkeys|copy|changelog|mcp|litellm|model|thinking|scoped-models)\b/.test(text)) {
				note(yellow("wait for the run to finish (or Esc) before /" + text.slice(1).split(" ")[0]));
				return;
			}
			let handled: boolean;
			try {
				handled = await command(text);
			} catch (e) {
				// A command that failed to load its code (the install deleted under this tab) or broke.
				showError((e as Error).message);
				return;
			}
			if (handled) {
				tui.requestRender();
				return;
			}
			if (!rt.expandTemplate(text)) {
				note(red(`unknown command ${text.split(" ")[0]}`));
				return;
			}
			// A prompt template: falls through and is sent (expanded in Runtime.prompt).
		}
		// `!cmd` runs it in the shell and adds the output to the conversation; `!!cmd` keeps it out.
		if (!photos.length && /^!/.test(text) && text.replace(/^!!?/, "").trim()) {
			if (running) {
				note(yellow("wait for the run to finish (or Esc) before running a ! command"));
				editor.setText(text);
				return;
			}
			const quiet = text.startsWith("!!");
			const cmd = text.replace(/^!!?/, "").trim();
			const tb = { box: TIM ? new Text("", PAD, 0) : new Text("", 1, 1), label: TIM ? timToolLabel(`${quiet ? "!!" : "!"} ${cmd.split("\n")[0]}`) : th.fg("toolTitle", th.bold(`${quiet ? "!!" : "!"} ${cmd}`)), start: Date.now(), live: "" };
			transcript.addChild(new Spacer(1));
			transcript.addChild(tb.box);
			drawRunning(tb);
			const ac = new AbortController();
			bashAbort = ac;
			running = true;
			const tick = setInterval(() => {
				drawRunning(tb);
				tui.requestRender();
			}, 1000);
			try {
				const b = await rt.userBash(cmd, quiet, {
					signal: ac.signal,
					onOutput: (c) => {
						tb.live += c;
						drawRunning(tb);
						tui.requestRender();
					},
				});
				if (!TIM) tb.box.setCustomBgFn((l) => th.bg(b.cancelled || (b.exitCode ?? 0) !== 0 ? "toolErrorBg" : "toolSuccessBg", l));
				bashBlock(b, Date.now() - tb.start, tb.box);
				if (!quiet) note(gray("  output goes to the model with your next message"));
			} catch (e) {
				note(red(`! ${cmd}: ${(e as Error).message}`));
			} finally {
				clearInterval(tick);
				bashAbort = undefined;
				running = false;
			}
			return;
		}
		if (running && !text && !photos.length) {
			note(gray("pictures stay attached: they go with your next message once this run ends"));
			return;
		}
		if (running) {
			const msg = { role: "user", content: photos.length ? rt.userContent(text, photos) : text, timestamp: Date.now() } as AgentMessage;
			if (followUp) rt.agent.followUp(msg);
			else rt.agent.steer(msg);
			userBlock([text, photos.length ? gray(fromPhone(photos.length)) : "", gray(followUp ? "(queued: after this run)" : "(queued: next turn)")].filter(Boolean).join(" "));
			imageBlocks(photos);
			return;
		}
		// @file attaches files (text inlined, images as images); Ctrl+V images ride along.
		const att = expandAttachments(text, opts.cwd);
		// A phone message leaves pictures pasted here for the next message typed here.
		const images = photos.length ? [...photos, ...att.images] : [...pendingImages, ...att.images];
		if (!photos.length) pendingImages = [];
		const what = [att.files.length ? `${att.files.length} file${att.files.length > 1 ? "s" : ""}` : "", images.length ? `${images.length} image${images.length > 1 ? "s" : ""}` : ""].filter(Boolean).join(", ");
		if (photos.length) userBlock([text, gray(fromPhone(images.length))].filter(Boolean).join(" "));
		else userBlock(text ? `${text}${what ? ` ${gray(`(${what} attached)`)}` : ""}` : gray(`(${what})`));
		// Pasted pictures were drawn when pasted; @file ones are drawn now.
		imageBlocks([...photos, ...att.images]);
		await run(att.text, images);
	};

	editor.onSubmit = (t) => void submit(t, false);
	// Commands from tsm (the phone): the same paths as the keyboard, so the terminal shows them.
	/** The session's state for the phone (get_state, and the "state" event on every change). */
	const phoneState = () => {
		const m = rt.agent.state.model as { id?: string; name?: string; provider?: string; contextWindow?: number };
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		for (const x of rt.agent.state.messages) {
			const u = (x as { role: string; usage?: Partial<typeof usage> }).role === "assistant" ? (x as { usage?: Partial<typeof usage> }).usage : undefined;
			if (u) for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) usage[k] += u[k] ?? 0;
		}
		usage.total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		const scoped = new Set(cycleModels());
		return {
			model: rt.modelId,
			models: rt.modelIds().map((id) => {
				let name = id;
				let provider = "";
				try {
					const r = rt.resolveRef(id);
					provider = r.provider;
					name = r.spec.name ?? r.spec.id;
				} catch {}
				return { id, name, provider, scoped: scoped.has(id) };
			}),
			thinking: String(rt.agent.state.thinkingLevel),
			thinkingLevels: rt.thinkingLevels(),
			sessionName: rt.session.settings().name ?? null,
			sessionId: rt.session.id,
			contextUsed: rt.contextTokens(),
			contextWindow: m.contextWindow ?? null,
			tokens: usage,
			running,
		};
	};
	/** Tell the phone what changed (model, thinking, name, a new session). */
	const sendPhoneState = () => {
		try {
			tsmEvents.raw({ type: "state", ...phoneState() });
		} catch {}
	};
	/**
	 * A slash command typed on the phone: the same path as the keyboard (submit), for the commands
	 * that need no picker or dialog. Their printed output goes back as one command_output event.
	 */
	const PHONE_OK = new Set(["compact", "new", "name", "model", "thinking", "context", "session", "version", "copy", "reload", "changelog", "mcp", "litellm", "update"]);
	const PHONE_NEEDS_ARG = new Set(["model", "thinking"]);
	const phoneSlash = async (text: string): Promise<{ output: string; started?: boolean }> => {
		const [head, ...restParts] = text.slice(1).split(/\s+/);
		const name = (head ?? "").toLowerCase();
		const arg = restParts.join(" ").trim();
		const skillOrTemplate = name.startsWith("skill:") || !!rt.expandTemplate(text);
		const KNOWN = new Set([...PHONE_OK, "resume", "tree", "fork", "clone", "import", "export", "share", "bug", "settings", "scoped-models", "login", "logout", "plugins", "trust", "hotkeys", "quit", "exit"]);
		// An extension's command runs like typed (its dialogs, if any, show in the terminal).
		const extCommand = !!rt.plugins?.commands.has(name);
		if (!skillOrTemplate && !extCommand && !KNOWN.has(name)) throw new Error(`unknown command /${name}`);
		// Same rule as the keyboard while a reply runs: only reading state and switching model/thinking.
		if (running && !/^(context|session|name|version|copy|changelog|mcp|litellm|model|thinking)$/.test(name)) throw new Error(`busy: /${name} waits until the reply has finished`);
		if (!skillOrTemplate && !extCommand) {
			if (!PHONE_OK.has(name) || (PHONE_NEEDS_ARG.has(name) && !arg)) throw new Error(`/${name}${PHONE_NEEDS_ARG.has(name) && !arg ? " without an argument" : ""} is only from the terminal (it opens a picker or a dialog)`);
			// /mcp sign-in (login) opens a browser and waits for a pasted URL: terminal only.
			if (name === "mcp" && /^login\b/.test(arg)) throw new Error("/mcp login is only from the terminal");
		}
		if (pendingInput || tui.hasOverlay()) throw new Error("a dialog is open in the terminal");
		const run = async () => {
			const lines: string[] = [];
			phoneCapture = lines;
			try {
				await submit(text, false);
			} finally {
				phoneCapture = undefined;
				tui.requestRender();
			}
			const output = lines
				.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""))
				.filter((l) => !/^\s*◆ ta \d/.test(l))
				.join("\n")
				.trim();
			// An open phone chat shows it as an event.
			if (output) tsmEvents.raw({ type: "command_output", command: `/${name}`, text: output });
			return output;
		};
		// Commands that take a while (a model call, an install, a prompt template's run) answer at
		// once; their output follows as the command_output event. tsm waits only seconds for an answer.
		if (["compact", "update", "reload", "changelog", "version", "litellm"].includes(name) || skillOrTemplate || extCommand) {
			void run().catch((e) => tsmEvents.raw({ type: "command_output", command: `/${name}`, text: `error: ${(e as Error).message}` }));
			return { output: "", started: true };
		}
		return { output: await run() };
	};
	tsmEvents.onCommand = async (c) => {
		const text = String(c.message ?? "").trim();
		// The phone's session options: plain JSON, same effect as the slash command.
		switch (c.type) {
			case "get_state":
				return phoneState();
			case "set_model": {
				const id = String(c.model ?? "").trim();
				if (!id) throw new Error("model required");
				// The phone picks from get_state's list. (/model also takes any router alias typed by hand;
				// a phone sending an unlisted name is a typo or an old list.)
				if (!rt.modelIds().includes(id)) throw new Error(`unknown model ${id}: pick one of get_state's models`);
				if (pendingInput) throw new Error("the agent is waiting for an answer in the terminal");
				await rt.selectModel(id);
				thinkingBorder();
				note(gray(`model ${rt.modelId} (from the phone)`));
				return phoneState();
			}
			case "set_thinking": {
				const level = String(c.level ?? "").trim();
				if (!rt.thinkingLevels().includes(level as never)) throw new Error(`thinking level must be one of ${rt.thinkingLevels().join(", ")}`);
				rt.setThinking(level);
				thinkingBorder();
				note(gray(`thinking ${level} (from the phone)`));
				return phoneState();
			}
			case "set_name": {
				const name = String(c.name ?? "").trim();
				if (!name) throw new Error("name required");
				rt.rename(name);
				note(gray(`name: ${name} (from the phone)`));
				return phoneState();
			}
			case "compact": {
				if (running) throw new Error("busy: a run is going; try when it has finished");
				if (pendingInput || tui.hasOverlay()) throw new Error("a dialog is open in the terminal");
				const focus = String((c as { instructions?: string }).instructions ?? "").trim();
				await command(focus ? `/compact ${focus}` : "/compact");
				sendPhoneState();
				return phoneState();
			}
			case "new_session": {
				if (running) throw new Error("busy: a run is going; try when it has finished");
				if (pendingInput || tui.hasOverlay()) throw new Error("a dialog is open in the terminal");
				await command("/new");
				return phoneState();
			}
		}
		if (c.type === "abort") {
			if (running) {
				bashAbort?.abort();
				rt.abort();
				rt.agent.clearAllQueues();
			}
			return;
		}
		const photos = phoneImages(c.images);
		// Said to the phone: dropped later, the photo would be gone without a word.
		if (photos.length && rt.imagesBlocked()) throw new Error("images are turned off on this computer (settings.json: images.blockImages)");
		if (!text && !photos.length) throw new Error("message required");
		if (c.type === "prompt" || c.type === "steer" || c.type === "follow_up") {
			if (pendingInput) throw new Error("the agent is waiting for an answer in the terminal");
			if (!photos.length && text.startsWith("/") && !text.startsWith("//") && !leadingPath(text, opts.cwd)) return await phoneSlash(text);
			void submit(text, c.type === "follow_up", photos);
			tui.requestRender();
			return;
		}
		throw new Error(`unknown command ${c.type}`);
	};
	tui.addInputListener((data) => {
		// A picker or dialog is open: its keys are its own (Esc, Ctrl+L in /tree, typing a filter...).
		if (tui.hasOverlay()) return undefined;
		// Key releases (kitty keyboard protocol, flag 2) also match the press's key, so every
		// shortcut here ran twice (Ctrl+V pasted twice). pi-tui filters them only before the
		// focused component; drop them here before any binding is checked.
		if (isKeyRelease(data)) return undefined;
		// A hidden answer (an API key, a token): the editor never sees it, the screen shows dots.
		if (pendingInput && pendingSecret) {
			if (isAction(data, "app.interrupt")) {
				const r = pendingInput;
				pendingInput = undefined;
				endSecret();
				r(undefined);
				return { consume: true };
			}
			if (data === "\r" || data === "\n") {
				const r = pendingInput;
				const v = secretBuf;
				pendingInput = undefined;
				endSecret();
				r(v || undefined);
				return { consume: true };
			}
			if (data === "\x7f" || data === "\b") {
				secretBuf = secretBuf.slice(0, -1);
				showSecretMask();
				return { consume: true };
			}
			// Printable characters only (arrow keys, mouse reports and the like are dropped).
			const text = data.replace(/\x1b\[[0-9;]*[A-Za-z~]/g, "").replace(/[\x00-\x1f\x7f]/g, "");
			if (text) {
				secretBuf += text;
				showSecretMask();
			}
			return { consume: true };
		}
		// Plugins first (extension shortcuts and terminal-input
		// listeners see a key before the built-in bindings), e.g. voice on Ctrl+Q.
		for (const l of [...pluginInput]) {
			try {
				const r = l(data);
				if (r?.consume) return { consume: true };
			} catch {}
		}
		// A custom editor (setEditorComponent) that registered an action with onAction() gets it
		// before ta's own handlers (pi's CustomEditor semantics).
		const acts = (editor as { actionHandlers?: Map<string, () => void> }).actionHandlers;
		if (acts?.size) {
			for (const [action, handler] of acts) {
				if (isAction(data, action as never)) {
					try {
						handler();
					} catch (e) {
						note(red(`${action}: ${(e as Error).message}`));
					}
					return { consume: true };
				}
			}
		}
		for (const [key, sc] of rt.plugins?.shortcuts ?? []) {
			if (matchesKey(data, key as never)) {
				void Promise.resolve(sc.handler(rt.plugins!.context)).catch((e) => note(red(`shortcut ${key}: ${(e as Error).message}`)));
				return { consume: true };
			}
		}
		if (isAction(data, "app.message.followUp")) {
			void submit(editor.getExpandedText?.() ?? editor.getText(), true);
			return { consume: true };
		}
		if (isAction(data, "app.interrupt") && pendingInput) {
			const r = pendingInput;
			pendingInput = undefined;
			r(undefined);
			return { consume: true };
		}
		if (isAction(data, "app.interrupt") && running) {
			bashAbort?.abort();
			rt.abort();
			rt.agent.clearAllQueues();
			return { consume: true };
		}
		// Esc twice on an empty editor opens /tree (doubleEscapeAction default).
		if (isAction(data, "app.interrupt") && !running && !editor.getText() && !tui.hasOverlay()) {
			const now = Date.now();
			// doubleEscapeAction: tree (default), fork, or none.
			const action = ps.doubleEscapeAction === "fork" || ps.doubleEscapeAction === "none" ? ps.doubleEscapeAction : "tree";
			if (action !== "none" && now - lastEsc < 600) {
				lastEsc = 0;
				void command(`/${action}`).catch((e) => showError((e as Error).message));
			} else lastEsc = now;
			return { consume: true };
		}
		if (isAction(data, "app.clear")) {
			const now = Date.now();
			if (editor.getText()) {
				editor.setText("");
			} else if (running) {
				rt.abort();
			} else if (now - lastCtrlC < 1500) {
				quit(false);
			} else {
				note(gray("Ctrl+C again to quit"));
			}
			lastCtrlC = now;
			return { consume: true };
		}
		// app.thinking.cycle: Shift+Tab steps through the levels the model
		// supports (wraps). Works while a run is going too; the next request uses it.
		// Ctrl+G: write the prompt in $VISUAL / $EDITOR (app.editor.external).
		if (isAction(data, "app.editor.external")) {
			const cmd = (typeof ps.externalEditor === "string" && ps.externalEditor) || process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "nano");
			const dir = mkdtempSync(join(tmpdir(), "ta-edit-"));
			const file = join(dir, "prompt.md");
			writeFileSync(file, editor.getText());
			tui.stop();
			try {
				const r = spawnSync(process.platform === "win32" ? cmd : "/bin/sh", process.platform === "win32" ? [file] : ["-c", `${cmd} "$1"`, "sh", file], { stdio: "inherit" });
				if (r.status === 0) editor.setText(readFileSync(file, "utf8").replace(/\n+$/, ""));
				else note(yellow(`editor exited with ${r.status ?? r.signal}; prompt unchanged`));
			} catch (e) {
				note(red(`could not open ${cmd}: ${(e as Error).message}`));
			} finally {
				rmSync(dir, { recursive: true, force: true });
				tui.start();
				tui.requestRender(true);
			}
			return { consume: true };
		}
		// Ctrl+V: paste an image from the clipboard (text paste is the terminal's own).
		if (isAction(data, "app.clipboard.pasteImage")) {
			const clip = getNativeClipboard();
			void (async () => {
				const bytes = clip ? await clip.getImage().catch(() => undefined) : undefined;
				const img = bytes ? imageBlock(bytes) : undefined;
				if (img) {
					pendingImages.push(img);
					// Shown right away (as sent pictures are), then a short note; Enter sends it,
					// with or without text.
					imageBlocks([img]);
					note(gray(`image attached (${Math.round((img.data.length * 3) / 4 / 1024)} KB): Enter sends it, with your message or alone`));
				} else {
					const t = clip ? await clip.getText().catch(() => undefined) : undefined;
					if (t) {
						if (editor.insertTextAtCursor) editor.insertTextAtCursor(t);
						else editor.setText(editor.getText() + t);
						tui.requestRender();
					} else note(gray("clipboard has no image"));
				}
			})();
			return { consume: true };
		}
		// Ctrl+L: model picker (app.model.select).
		if (isAction(data, "app.model.select")) {
			pickModel();
			return { consume: true };
		}
		// Alt+Up: take queued messages back into the editor (app.message.dequeue).
		if (isAction(data, "app.message.dequeue")) {
			const queued = rt.agent.peekQueuedMessages();
			if (!queued.length) return { consume: true };
			rt.agent.clearAllQueues();
			const texts = queued.map((m) => {
				const c = (m as { content: unknown }).content;
				return typeof c === "string" ? c : ((c as Array<{ type: string; text?: string }>) ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
			});
			editor.setText([editor.getText(), ...texts].filter((x) => x.trim()).join("\n"));
			note(gray(`${queued.length} queued message${queued.length > 1 ? "s" : ""} back in the editor`));
			tui.requestRender();
			return { consume: true };
		}
		// Ctrl+O: expand or fold all tool output.
		if (isAction(data, "app.tools.expand")) {
			setToolsExpanded(!expandTools);
			note(gray(expandTools ? "tool output expanded (Ctrl+O folds)" : "tool output folded"));
			return { consume: true };
		}
		// Ctrl+T: hide or show the thinking indicator.
		if (isAction(data, "app.thinking.toggle")) {
			hideThinking = !hideThinking;
			if (hideThinking && thinkingLine) {
				transcript.removeChild(thinkingLine);
				thinkingLine = undefined;
			}
			note(gray(hideThinking ? "thinking hidden (Ctrl+T shows it)" : "thinking shown"));
			tui.requestRender();
			return { consume: true };
		}
		if (isAction(data, "app.model.cycleForward") || isAction(data, "app.model.cycleBackward")) {
			const list = cycleModels();
			const back = !isAction(data, "app.model.cycleForward");
			const i = list.indexOf(rt.modelId);
			const next = list[(i + (back ? list.length - 1 : 1) + (i < 0 && back ? 1 : 0)) % list.length];
			rt.selectModel(next).then(
				() => note(gray(`model ${rt.modelId}`)),
				(e) => note(red((e as Error).message)),
			);
			tui.requestRender();
			return { consume: true };
		}
		if (isAction(data, "app.thinking.cycle")) {
			const next = rt.cycleThinking();
			if (next) {
				thinkingBorder();
				note(gray(`thinking ${next}`));
			} else note(gray(`${rt.modelId} has no thinking levels`));
			tui.requestRender();
			return { consume: true };
		}
		if (isAction(data, "app.exit") && !editor.getText() && !running) {
			quit(false);
			return { consume: true };
		}
		// unbound-by-default session actions (bind them in keybindings.json).
		for (const [action, cmd] of [["app.session.new", "/new"], ["app.session.tree", "/tree"], ["app.session.fork", "/fork"], ["app.session.resume", "/resume"]] as const) {
			if (!running && isAction(data, action)) {
				void command(cmd).catch((e) => showError((e as Error).message));
				return { consume: true };
			}
		}
		return undefined;
	});
	if (process.env.TA_EARLY_UI === "0") {
		process.stdout.on("resize", () => tui.requestRender(true));
		tui.start();
	}
	tui.requestRender();
	// -r: resume picker first; then messages given on the command line, in order.
	void (async () => {
		if (opts.resumePicker) await command("/resume");
		for (const m of opts.startup ?? []) {
			if (!m.text.trim() && !m.images.length) continue;
			userBlock(`${m.text}${m.images.length ? ` ${gray(`(${m.images.length} image${m.images.length > 1 ? "s" : ""} attached)`)}` : ""}`);
			await run(m.text, m.images);
		}
	})();
	return exited;
}

