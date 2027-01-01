// Context compaction in the v3 session format (summaries readable by other tools that use it).
//
// Trigger (as pi): contextTokens > contextWindow - reserveTokens, checked
// before each prompt and between turns of a run.
// Cut (as pi): walk back from the newest message until keepRecentTokens is
// reached, then move to the nearest valid cut point (user/assistant/custom,
// never a tool result, so tool calls stay with their results).
// Summary (as pi): same system prompt, same structured format, iterative update
// when a previous summary exists, tool results truncated to 2000 chars,
// thinking omitted. Entry: type "compaction" with summary, firstKeptEntryId,
// tokensBefore, systemMessage checkpoint and details {readFiles, modifiedFiles},
// so other tools that read the session format read ta's compactions and vice versa.

import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

export const DEFAULTS: CompactionSettings = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };

export const SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const SUMMARY_SUFFIX = "\n</summary>";

/** Branch summary wrapper, the standard text around branch_summary entries. */
export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;
export const BRANCH_SUMMARY_SUFFIX = `</summary>`;
export const BRANCH_SUMMARY_PREAMBLE = `The user explored a different conversation branch before returning here.
Summary of that exploration:

`;
/** The prompt that summarizes a branch left in /tree. */
export const BRANCH_SUMMARY_PROMPT = `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const FORMAT = `## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

${FORMAT}`;

export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

${FORMAT}`;

const TOOL_RESULT_MAX_CHARS = 2000;

type Block = { type: string; text?: string; thinking?: string; name?: string; arguments?: unknown; data?: string };
type Msg = { role: string; content?: unknown; usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }; stopReason?: string; sections?: Record<string, string | null>; toolsAdded?: unknown[] };

const blocks = (c: unknown): Block[] => (typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? (c as Block[]) : []);
const textOf = (c: unknown) => blocks(c).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");

/** chars/4 estimate per message, as pi (conservative). Images count 4800 chars. */
export function estimateTokens(message: AgentMessage): number {
	const m = message as unknown as Msg;
	let chars = 0;
	for (const b of blocks(m.content)) {
		if (b.type === "text") chars += b.text?.length ?? 0;
		else if (b.type === "thinking") chars += b.thinking?.length ?? 0;
		else if (b.type === "toolCall") chars += (b.name?.length ?? 0) + JSON.stringify(b.arguments ?? {}).length;
		else if (b.type === "image") chars += 4800;
	}
	// bashExecution (a `!command` the user ran): its text goes to the model.
	if ((m.role as string) === "bashExecution") {
		const b = m as unknown as { command?: string; output?: string; excludeFromContext?: boolean };
		if (!b.excludeFromContext) chars += (b.command?.length ?? 0) + (b.output?.length ?? 0) + 40;
	}
	if (m.role === "system") {
		for (const s of Object.values(m.sections ?? {})) chars += s?.length ?? 0;
		if (m.toolsAdded) chars += JSON.stringify(m.toolsAdded).length;
	}
	return Math.ceil(chars / 4);
}

function usageTokens(m: Msg): number {
	if (m.role !== "assistant" || !m.usage || m.stopReason === "error" || m.stopReason === "aborted") return 0;
	const u = m.usage;
	// A reply whose provider reported no prompt tokens (some routes send output only) says nothing
	// about the context size: skip it and use an earlier reply or the estimate.
	const total = u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
	// No prompt tokens reported. When totalTokens is just the output count, the reply says nothing
	// about the context size. A totalTokens larger than the output counts the prompt too (some
	// providers send only the total), so it is a real measurement.
	if (!(u.input ?? 0) && !(u.cacheRead ?? 0) && !(u.cacheWrite ?? 0) && total <= (u.output ?? 0)) return 0;
	return u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/**
 * Context size: last provider-reported usage plus estimates for what came after it.
 * Usage reported before a compaction summary describes the old, larger context,
 * so only usage after the summary is trusted (as pi does).
 */
export function estimateContextTokens(messages: AgentMessage[]): number {
	const summary = messages.find(isSummaryMessage) as { timestamp?: number } | undefined;
	const since = summary?.timestamp ?? -Infinity;
	for (let i = messages.length - 1; i >= 0; i--) {
		const ts = (messages[i] as { timestamp?: number }).timestamp ?? 0;
		const used = ts > since ? usageTokens(messages[i] as unknown as Msg) : 0;
		if (used > 0) {
			let trailing = 0;
			for (let j = i + 1; j < messages.length; j++) trailing += estimateTokens(messages[j]);
			return used + trailing;
		}
	}
	return messages.reduce((n, m) => n + estimateTokens(m), 0);
}

export function isSummaryMessage(m: AgentMessage): boolean {
	const c = (m as unknown as Msg).content;
	return (m as unknown as Msg).role === "user" && typeof c === "string" && c.startsWith(SUMMARY_PREFIX);
}

export function shouldCompact(contextTokens: number, contextWindow: number, s: CompactionSettings): boolean {
	return s.enabled && contextWindow > 0 && contextTokens > contextWindow - s.reserveTokens;
}

/**
 * Index of the first message to keep. Everything before it is summarized.
 * Returns -1 when there is nothing worth compacting.
 * `start` skips a leading system message / previous summary.
 */
export function findCutIndex(messages: AgentMessage[], keepRecentTokens: number, start = 0): number {
	let acc = 0;
	let i = messages.length - 1;
	for (; i >= start; i--) {
		acc += estimateTokens(messages[i]);
		if (acc >= keepRecentTokens) break;
	}
	if (i <= start) return -1;
	// Valid cut: a user or assistant message. Never a tool result: it must stay
	// with the assistant message that called it.
	const valid = (j: number) => {
		const role = (messages[j] as unknown as Msg).role;
		return role === "user" || role === "assistant";
	};
	for (let j = i; j < messages.length; j++) if (valid(j)) return j > start ? j : -1;
	// Trailing tool results alone exceed the budget: keep the assistant call
	// that produced them (pi does the same) rather than giving up.
	for (let j = messages.length - 1; j > start; j--) if (valid(j)) return j;
	return -1;
}

/** Text form of a conversation slice, so the summarizer does not continue it. */
export function serializeConversation(messages: AgentMessage[]): string {
	const parts: string[] = [];
	for (const raw of messages) {
		const m = raw as unknown as Msg;
		if (m.role === "user") {
			const t = textOf(m.content);
			if (t) parts.push(`[User]: ${t}`);
		} else if (m.role === "assistant") {
			const bs = blocks(m.content);
			const t = bs.filter((b) => b.type === "text").map((b) => b.text).join("\n");
			if (t) parts.push(`[Assistant]: ${t}`);
			const calls = bs
				.filter((b) => b.type === "toolCall")
				.map((b) => `${b.name}(${Object.entries((b.arguments ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`);
			if (calls.length) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (m.role === "toolResult") {
			const t = textOf(m.content);
			if (t) parts.push(`[Tool result]: ${t.length > TOOL_RESULT_MAX_CHARS ? `${t.slice(0, TOOL_RESULT_MAX_CHARS)}\n\n[... ${t.length - TOOL_RESULT_MAX_CHARS} more characters truncated]` : t}`);
		}
	}
	return parts.join("\n\n");
}

/** Files touched by read/edit/write tool calls (the details format). */
export function fileLists(messages: AgentMessage[], prev?: { readFiles?: string[]; modifiedFiles?: string[] }) {
	const read = new Set(prev?.readFiles ?? []);
	const modified = new Set(prev?.modifiedFiles ?? []);
	for (const raw of messages) {
		const m = raw as unknown as Msg;
		if (m.role !== "assistant") continue;
		for (const b of blocks(m.content)) {
			const path = (b.arguments as { path?: unknown } | undefined)?.path;
			if (b.type !== "toolCall" || typeof path !== "string") continue;
			if (b.name === "read") read.add(path);
			else if (b.name === "edit" || b.name === "write") modified.add(path);
		}
	}
	return { readFiles: [...read].filter((f) => !modified.has(f)).sort(), modifiedFiles: [...modified].sort() };
}

/** Summary size target in characters (TA_SUMMARY_CHARS, default 8000). 0 = no limit. */
export function summaryMaxChars(env: NodeJS.ProcessEnv = process.env): number {
	const v = env.TA_SUMMARY_CHARS;
	if (v === undefined || v === "") return 8000;
	const n = Number(v);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 8000;
}

/**
 * Cut a summary down to `max` characters at a line boundary, noting what was cut. The tail of a
 * compaction summary (Critical Context) goes first; the Goal at the top stays longest.
 */
export function capSummary(summary: string, max: number): string {
	if (max <= 0 || summary.length <= max) return summary;
	const files = formatFiles({ readFiles: [], modifiedFiles: [] });
	const note = `\n\n(… ${summary.length - max} characters of detail omitted to keep the summary compact; the session file has the full history)`;
	const room = Math.max(200, max - note.length);
	const keep = summary.slice(0, room);
	const cut = keep.lastIndexOf("\n");
	const out = (cut > room * 0.6 ? keep.slice(0, cut) : keep).trimEnd();
	void files;
	return out + note;
}

export function summaryPrompt(conversation: string, previousSummary?: string, focus?: string, maxChars = 8000): string {
	let prompt = `<conversation>\n${conversation}\n</conversation>\n\n`;
	if (previousSummary) prompt += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	prompt += previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	// The length target goes before the focus line, so the prompt still ends with the focus (prompt
	// shape: <conversation>, <previous-summary>, instructions, focus).
	if (maxChars > 0) prompt += `\n\nKeep the whole summary under ${maxChars} characters. It is re-read on every later turn, so it must be compact: short bullets, no restating what the messages themselves show.`;
	if (focus) prompt += `\n\nAdditional focus: ${focus}`;
	return prompt;
}

export function formatFiles(f: { readFiles: string[]; modifiedFiles: string[] }): string {
	const s: string[] = [];
	if (f.readFiles.length) s.push(`<read-files>\n${f.readFiles.join("\n")}\n</read-files>`);
	if (f.modifiedFiles.length) s.push(`<modified-files>\n${f.modifiedFiles.join("\n")}\n</modified-files>`);
	return s.length ? `\n\n${s.join("\n\n")}` : "";
}

/** Strip the file lists we append, so they are not summarized again. */
export function stripFiles(summary: string): string {
	return summary.replace(/\n*<read-files>[\s\S]*?<\/read-files>/g, "").replace(/\n*<modified-files>[\s\S]*?<\/modified-files>/g, "").trim();
}
