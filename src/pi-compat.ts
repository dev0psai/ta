// Value imports from "@earendil-works/pi-coding-agent" (and the older @mariozechner name) that
// extensions use. ta maps those specifiers to this file (see pi-ext.ts): most extensions only
// import types from the package, and the one value a custom editor needs is CustomEditor.
import { existsSync } from "node:fs";
import { Editor } from "@earendil-works/pi-tui";
import { BRANCH_SUMMARY_PREFIX, BRANCH_SUMMARY_SUFFIX, SUMMARY_PREFIX, SUMMARY_SUFFIX } from "./compaction.ts";
import { agentDir } from "./config.ts";
import { bashExecutionToText } from "./run.ts";
import { makeSearchTools } from "./search-tools.ts";
import { makeTools, type ShellContext } from "./tools.ts";

/**
 * pi's CustomEditor: an Editor that dispatches app keybindings to handlers a plugin registered
 * with onAction(). ta's TUI checks those handlers before its own actions, so an editor can
 * override a key (for example app.model.cycleForward in vim mode).
 */
export class CustomEditor extends Editor {
	keybindings: { matches(data: string, action: string): boolean };
	actionHandlers = new Map<string, () => void>();
	onPasteImage: (() => void) | undefined;
	onEscape: (() => void) | undefined;
	onCtrlD: (() => void) | undefined;
	onExtensionShortcut: ((data: string) => boolean | undefined) | undefined;
	workingStatusIndicator: unknown;

	constructor(tui: never, theme: never, keybindings: { matches(data: string, action: string): boolean }, options?: Record<string, unknown>) {
		super(tui, theme, options as never);
		this.keybindings = keybindings;
	}

	onAction(action: string, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	setWorkingStatusIndicator(indicator: unknown): void {
		this.workingStatusIndicator = indicator;
	}

	override handleInput(data: string): void {
		if (this.onExtensionShortcut?.(data)) return;
		for (const [action, handler] of this.actionHandlers) {
			if (this.keybindings?.matches?.(data, action)) {
				handler();
				return;
			}
		}
		super.handleInput(data);
	}
}

// ---- the rest of pi-coding-agent's values that packages import (pi 1.12 behaviour) ----------
// pi-provider-kiro: DynamicBorder; pi-cursor-sdk: getAgentDir, CONFIG_DIR_NAME, parseArgs,
// getShellConfig, convertToLlm, highlightCode, getLanguageFromPath, create*ToolDefinition.
// Without them those packages failed to load ("does not provide an export named ...").

/** pi's horizontal rule component (one line of ─ in the given colour). */
export class DynamicBorder {
	color: (s: string) => string;
	constructor(color: (s: string) => string = (s) => s) {
		this.color = color;
	}
	invalidate(): void {}
	render(width: number): string[] {
		return [this.color("─".repeat(Math.max(1, width)))];
	}
}

/** The data folder (models.json, auth.json, sessions): ta's own resolution, which pi's agent dir is. */
export function getAgentDir(): string {
	return agentDir(process.env);
}

/** Project config folder name: ".pi" in pi; ta reads it as well as .ta. */
export const CONFIG_DIR_NAME = ".pi";

/** pi's CLI flags, as far as packages read them (pi-cursor-sdk: --approve, project trust). */
export function parseArgs(args: string[]): { projectTrustOverride?: boolean } {
	const out: { projectTrustOverride?: boolean } = {};
	for (const a of args) {
		if (a === "-a" || a === "--approve") out.projectTrustOverride = true;
		else if (a === "-na" || a === "--no-approve") out.projectTrustOverride = false;
	}
	return out;
}

/** pi's shell lookup: a custom path must exist; else $SHELL, bash, sh. */
export function getShellConfig(customShellPath?: string): { shell: string; args: string[] } {
	if (customShellPath) {
		if (!existsSync(customShellPath)) throw new Error(`Custom shell path not found: ${customShellPath}`);
		return { shell: customShellPath, args: ["-c"] };
	}
	for (const s of [process.env.SHELL, "/bin/bash", "/usr/bin/bash", "/bin/sh"]) if (s && existsSync(s)) return { shell: s, args: ["-c"] };
	return { shell: "sh", args: ["-c"] };
}

type LlmMessage = { role: string; content?: unknown; timestamp?: number; [k: string]: unknown };
/** pi's session messages -> what a provider sees (bash runs, custom messages, summaries as user turns). */
export function convertToLlm(messages: LlmMessage[]): LlmMessage[] {
	const out: LlmMessage[] = [];
	for (const m of messages) {
		switch (m.role) {
			case "bashExecution":
				if (m.excludeFromContext) break;
				out.push({ role: "user", content: [{ type: "text", text: bashExecutionToText(m as never) }], timestamp: m.timestamp });
				break;
			case "custom":
				out.push({ role: "user", content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content, timestamp: m.timestamp });
				break;
			case "branchSummary":
				out.push({ role: "user", content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + String(m.summary) + BRANCH_SUMMARY_SUFFIX }], timestamp: m.timestamp });
				break;
			case "compactionSummary":
				out.push({ role: "user", content: [{ type: "text", text: SUMMARY_PREFIX + String(m.summary) + SUMMARY_SUFFIX }], timestamp: m.timestamp });
				break;
			case "system":
			case "user":
			case "assistant":
			case "toolResult":
				out.push(m);
				break;
		}
	}
	return out;
}

/** Syntax highlighting is pi's TUI's; ta's tool output is plain text, so this returns the lines. */
export function highlightCode(code: string, _lang?: string): string[] {
	return code.split("\n");
}

const LANGS: Record<string, string> = { ts: "typescript", tsx: "typescript", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", sh: "bash", bash: "bash", zsh: "bash", json: "json", md: "markdown", yml: "yaml", yaml: "yaml", toml: "toml", html: "html", css: "css", sql: "sql", c: "c", h: "c", cpp: "cpp", swift: "swift", kt: "kotlin" };
export function getLanguageFromPath(path: string): string | undefined {
	const ext = path.split(".").pop()?.toLowerCase();
	return ext ? LANGS[ext] : undefined;
}

// pi's built-in tool definitions: ta's own read/bash/edit/write/grep/find/ls for that folder
// (pi-cursor-sdk wraps them to replay Cursor's tool calls in the transcript).
type ToolOpts = {
	operations?: unknown;
	spawnHook?: ShellContext["spawnHook"];
	commandPrefix?: string;
	shellPath?: string;
};
const tool = (name: string) => (cwd: string, o: ToolOpts = {}) => {
	const ops = o.operations as
		| { exec?: ShellContext["bashOps"] extends { exec: infer E } ? E : never; readFile?: (p: string) => Promise<Buffer>; writeFile?: (p: string, c: string) => Promise<void>; mkdir?: (d: string) => Promise<void>; access?: (p: string) => Promise<void> }
		| undefined;
	const sh: ShellContext = { ...(o.spawnHook ? { spawnHook: o.spawnHook } : {}), ...(o.commandPrefix ? { prefix: o.commandPrefix } : {}), ...(o.shellPath ? { shell: o.shellPath } : {}) };
	if (name === "bash" && ops?.exec) sh.bashOps = { exec: ops.exec as never };
	if (["read", "write", "edit"].includes(name) && ops && (ops.readFile || ops.writeFile || ops.mkdir || ops.access)) sh.fileOps = ops;
	const searchOps = name === "ls" && ops && "readdir" in (ops as object) ? { ls: ops as never } : name === "find" && ops && "glob" in (ops as object) ? { find: ops as never } : {};
	const t = [...makeTools(cwd, sh), ...makeSearchTools(cwd, searchOps)].find((x) => x.name === name);
	if (!t) throw new Error(`ta has no built-in tool ${name}`);
	return t;
};
export const createReadToolDefinition = tool("read");
export const createBashToolDefinition = tool("bash");
export const createEditToolDefinition = tool("edit");
export const createWriteToolDefinition = tool("write");
export const createGrepToolDefinition = tool("grep");
export const createFindToolDefinition = tool("find");
export const createLsToolDefinition = tool("ls");
// pi's ready-made tools (what its examples wrap: ssh.ts, bash-spawn-hook.ts): the same definition,
// usable straight away. pi's tools carry promptSnippet/promptGuidelines; ta's tools keep their own
// descriptions, so these copies have none.
const ready = (def: (cwd: string, o?: ToolOpts) => unknown) => (cwd: string, o?: ToolOpts) => def(cwd, o);
export const createReadTool = ready(createReadToolDefinition);
export const createBashTool = ready(createBashToolDefinition);
export const createEditTool = ready(createEditToolDefinition);
export const createWriteTool = ready(createWriteToolDefinition);
export const createGrepTool = ready(createGrepToolDefinition);
export const createFindTool = ready(createFindToolDefinition);
export const createLsTool = ready(createLsToolDefinition);

// pi's other values extensions import (core/tools/index, core/extensions/types).
export { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, GREP_MAX_LINE_LENGTH, truncateHead, truncateLine, truncateTail } from "./pi-truncate.ts";
/** pi's defineTool: identity, a typed helper for declaring a tool. */
export const defineTool = <T>(t: T): T => t;

export default {};
