// Helpers behind the pi-style slash commands that are not pure UI:
// session listing (/resume), prompt templates (/<name>), clipboard (/copy),
// export (/export), changelog (/changelog), tree rows (/tree), hotkeys.

import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Entry } from "./session.ts";
import { cacheDir, projectDirs } from "./naming.ts";
import { parseJson } from "./jsonfile.ts";

// ---- /resume ---------------------------------------------------------------

export interface SessionInfo {
	id: string;
	path: string;
	cwd: string;
	mtime: number;
	name?: string;
	firstMessage?: string;
	messages: number;
}

/** Text of a user message (string or content blocks), one line. */
function oneLine(c: unknown): string {
	const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join(" ") : "";
	return t.replace(/\s+/g, " ").trim();
}

/** Fold JSONL lines into a session summary (header handled by the caller). */
function scanLines(info: SessionInfo, lines: string[]): void {
	for (const l of lines) {
		if (!l.includes('"type":"message"') && !l.includes('"type":"session_info"')) continue;
		try {
			const e = JSON.parse(l) as { type: string; name?: string; message?: { role?: string; content?: unknown } };
			if (e.type === "session_info" && typeof e.name === "string") info.name = e.name;
			if (e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant")) {
				info.messages++;
				if (!info.firstMessage && e.message.role === "user") {
					const t = oneLine(e.message.content);
					// Skip injected blocks (memory recall, compaction summaries).
					if (t && !t.startsWith("<")) info.firstMessage = t;
				}
			}
		} catch {}
	}
}

/** Bytes of a file from offset to end (or undefined if unreadable). */
function readFrom(path: string, offset: number, size: number): Buffer | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(Math.max(0, size - offset));
		let got = 0;
		while (got < buf.length) {
			const n = readSync(fd, buf, got, buf.length - got, offset + got);
			if (n === 0) break;
			got += n;
		}
		return buf.subarray(0, got);
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Summary cache for /resume. Session files are append-only, so a cached summary
 * stays valid for the bytes it covered: on the next listing only the bytes
 * appended since are read. Without it, /resume re-read every file in full
 * (6+ GB on a busy host, ~20 s). Same idea as pi's session list, plus the cache.
 */
interface CacheEntry {
	size: number; // bytes summarised (always ends on a newline)
	info: Omit<SessionInfo, "path" | "mtime">;
}
export type SessionCache = Map<string, CacheEntry>;

export function sessionCachePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(cacheDir(env), "sessions-v1.json");
}

export function loadSessionCache(file = sessionCachePath()): SessionCache {
	try {
		return new Map(Object.entries(parseJson(readFileSync(file, "utf8")) as Record<string, CacheEntry>));
	} catch {
		return new Map();
	}
}

export function saveSessionCache(cache: SessionCache, file = sessionCachePath()): void {
	try {
		mkdirSync(join(file, ".."), { recursive: true });
		// Atomic: many tabs share the file.
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(Object.fromEntries(cache)));
		renameSync(tmp, file);
	} catch {
		/* cache is optional */
	}
}

/** Summary of one session file: name, first user message, message count. Reads only new bytes when cached. */
export function sessionInfo(path: string, cache?: SessionCache, st?: { size: number; mtimeMs: number }): SessionInfo | undefined {
	let stat = st;
	try {
		stat ??= statSync(path);
	} catch {
		return undefined;
	}
	const hit = cache?.get(path);
	if (hit && hit.size === stat.size) return { ...hit.info, path, mtime: stat.mtimeMs };
	// Grown: continue from the cached size. Shrunk or rewritten: start over.
	const from = hit && hit.size < stat.size ? hit.size : 0;
	const buf = readFrom(path, from, stat.size);
	if (!buf) return undefined;
	// Only whole lines: a line still being written is read next time.
	const lastNl = buf.lastIndexOf(10);
	const done = lastNl < 0 ? 0 : lastNl + 1;
	const lines = buf.subarray(0, done).toString("utf8").split("\n");
	let info: Omit<SessionInfo, "path" | "mtime">;
	if (from > 0 && hit) {
		info = { ...hit.info };
	} else {
		let header: { type?: string; id?: string; cwd?: string };
		try {
			header = JSON.parse(lines[0] || buf.toString("utf8").split("\n")[0]);
		} catch {
			return undefined;
		}
		if (header.type !== "session" || !header.id) return undefined;
		info = { id: header.id, cwd: header.cwd ?? "", messages: 0 };
	}
	const full = { ...info, path, mtime: stat.mtimeMs } as SessionInfo;
	scanLines(full, lines);
	const { path: _p, mtime: _m, ...keep } = full;
	cache?.set(path, { size: from + done, info: keep });
	return full;
}

/** Sessions under the sessions root, newest first; only the dirName folder (this cwd) unless all. */
export function listSessions(sessionsRoot: string, cwd: string, opts: { all?: boolean; limit?: number; dirName?: string; cacheFile?: string | false } = {}): SessionInfo[] {
	if (!existsSync(sessionsRoot)) return [];
	const cacheFile = opts.cacheFile === undefined ? sessionCachePath() : opts.cacheFile;
	const cache = cacheFile ? loadSessionCache(cacheFile) : undefined;
	const before = cache ? JSON.stringify([...cache.entries()].map(([k, v]) => [k, v.size])) : "";
	const files: Array<{ path: string; mtime: number; size: number }> = [];
	// "" = files directly in the root (a custom sessionDir; filtered by cwd below).
	for (const dir of ["", ...readdirSync(sessionsRoot)]) {
		if (dir && !opts.all && opts.dirName && dir !== opts.dirName) continue;
		const d = join(sessionsRoot, dir);
		let names: string[];
		try {
			if (!statSync(d).isDirectory()) continue;
			names = readdirSync(d);
		} catch {
			continue;
		}
		for (const f of names) {
			if (!f.endsWith(".jsonl")) continue;
			try {
				const s = statSync(join(d, f));
				files.push({ path: join(d, f), mtime: s.mtimeMs, size: s.size });
			} catch {}
		}
	}
	files.sort((a, b) => b.mtime - a.mtime);
	const out: SessionInfo[] = [];
	for (const f of files) {
		if (out.length >= (opts.limit ?? 200)) break;
		const i = sessionInfo(f.path, cache, { size: f.size, mtimeMs: f.mtime });
		if (i && i.messages > 0 && (opts.all || !opts.dirName || dirname(f.path) !== sessionsRoot || i.cwd === cwd)) out.push(i);
	}
	if (cache && cacheFile) {
		// Forget deleted files; write only when something changed.
		for (const k of [...cache.keys()]) if (!existsSync(k)) cache.delete(k);
		if (JSON.stringify([...cache.entries()].map(([k, v]) => [k, v.size])) !== before) saveSessionCache(cache, cacheFile);
	}
	return out;
}

/** "3m ago", "5h ago", "2d ago". */
export function ago(ms: number, now = Date.now()): string {
	const s = Math.max(0, Math.round((now - ms) / 1000));
	if (s < 60) return `${s}s ago`;
	if (s < 3600) return `${Math.floor(s / 60)}m ago`;
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
	return `${Math.floor(s / 86400)}d ago`;
}

// ---- prompt templates (/name) ---------------------------------------------

export interface Template {
	name: string;
	description: string;
	argumentHint?: string;
	body: string;
	path: string;
}

function frontmatter(text: string): { meta: Record<string, string>; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	if (!m) return { meta: {}, body: text };
	const meta: Record<string, string> = {};
	for (const l of m[1].split(/\r?\n/)) {
		const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(l);
		if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
	}
	return { meta, body: text.slice(m[0].length) };
}

/** Prompt templates: <data dir>/prompts/*.md and the project's .ta/prompts (or .pi/prompts) *.md (direct children). Project wins. */
export function loadTemplates(agentDir: string, cwd: string, extra: string[] = [], discover = true): Template[] {
	const byName = new Map<string, Template>();
	// Each source: a directory of .md files, or one .md file (pi --prompt-template).
	const sources: Array<{ dir: string; files?: string[] }> = discover ? [{ dir: join(agentDir, "prompts") }, ...projectDirs(cwd).reverse().map((d) => ({ dir: join(d, "prompts") }))] : [];
	for (const e of extra) {
		const p = resolve(cwd, e.replace(/^~(?=\/)/, homedir()));
		try {
			if (statSync(p).isDirectory()) sources.push({ dir: p });
			else sources.push({ dir: dirname(p), files: [basename(p)] });
		} catch {}
	}
	for (const { dir, files } of sources) {
		if (!existsSync(dir)) continue;
		for (const f of files ?? readdirSync(dir)) {
			if (!f.endsWith(".md")) continue;
			const path = join(dir, f);
			try {
				const { meta, body } = frontmatter(readFileSync(path, "utf8"));
				const first = body.split("\n").find((l) => l.trim()) ?? "";
				byName.set(f.slice(0, -3), { name: f.slice(0, -3), description: meta.description || first.slice(0, 80), argumentHint: meta["argument-hint"], body, path });
			} catch {}
		}
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Shell-like split: quotes group words; a quote only opens at the start of an argument. */
export function splitArgs(s: string): string[] {
	const out: string[] = [];
	let i = 0;
	while (i < s.length) {
		while (i < s.length && /\s/.test(s[i])) i++;
		if (i >= s.length) break;
		const q = s[i];
		if (q === '"' || q === "'") {
			const end = s.indexOf(q, i + 1);
			if (end > i) {
				out.push(s.slice(i + 1, end));
				i = end + 1;
				continue;
			}
		}
		let j = i;
		while (j < s.length && !/\s/.test(s[j])) j++;
		out.push(s.slice(i, j));
		i = j;
	}
	return out;
}

/** pi template substitutions: $1.., $@, $ARGUMENTS, ${1:-d}, ${@:-d}, ${@:N}, ${@:N:L}. */
export function expandTemplate(body: string, argText: string): string {
	const args = splitArgs(argText);
	const all = args.join(" ");
	return body
		.replace(/\$\{@:(\d+)(?::(\d+))?\}/g, (_, n, l) => args.slice(Number(n) - 1, l ? Number(n) - 1 + Number(l) : undefined).join(" "))
		.replace(/\$\{@:-([^}]*)\}/g, (_, d) => all || d)
		.replace(/\$\{(\d+):-([^}]*)\}/g, (_, n, d) => args[Number(n) - 1] || d)
		.replace(/\$ARGUMENTS|\$@/g, all)
		.replace(/\$(\d+)/g, (_, n) => args[Number(n) - 1] ?? "");
}

// ---- /copy -----------------------------------------------------------------

/** Copy text: native clipboard tools first, else OSC 52 (works over SSH and in herdr). */
export function copyToClipboard(text: string, out: NodeJS.WriteStream = process.stdout): string {
	const tries: Array<[string, string[]]> =
		process.platform === "darwin"
			? [["pbcopy", []]]
			: process.platform === "win32"
				? [["clip", []]]
				: [
						["wl-copy", []],
						["xclip", ["-selection", "clipboard"]],
						["xsel", ["--clipboard", "--input"]],
					];
	for (const [cmd, args] of tries) {
		const r = spawnSync(cmd, args, { input: text, timeout: 3000, stdio: ["pipe", "ignore", "ignore"] });
		if (!r.error && r.status === 0) return cmd;
	}
	if (out.isTTY) {
		out.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
		return "terminal (OSC 52)";
	}
	throw new Error("no clipboard tool found (pbcopy, wl-copy, xclip, xsel, clip)");
}

// ---- /export ----------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function blocks(c: unknown): Array<{ type: string; text?: string; name?: string; arguments?: unknown; thinking?: string }> {
	return typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
}

/** Self-contained HTML view of the active branch. */
export function sessionHtml(title: string, branch: Entry[]): string {
	const parts: string[] = [];
	for (const e of branch) {
		if (e.type === "compaction") {
			parts.push(`<div class="m sum"><div class="r">compaction summary</div><pre>${esc(String(e.summary ?? ""))}</pre></div>`);
			continue;
		}
		if (e.type !== "message") continue;
		const m = e.message as { role: string; content: unknown; toolName?: string; isError?: boolean };
		if (m.role === "system") continue;
		const body = blocks(m.content)
			.map((b) =>
				b.type === "text"
					? `<pre>${esc(b.text ?? "")}</pre>`
					: b.type === "toolCall"
						? `<pre class="tc">→ ${esc(b.name ?? "")} ${esc(JSON.stringify(b.arguments ?? {}, null, 1))}</pre>`
						: b.type === "thinking"
							? `<details><summary>thinking</summary><pre>${esc(b.thinking ?? "")}</pre></details>`
							: "",
			)
			.join("");
		if (!body) continue;
		const role = m.role === "toolResult" ? `tool ${m.toolName ?? ""}${m.isError ? " (error)" : ""}` : m.role;
		parts.push(`<div class="m ${esc(m.role)}"><div class="r">${esc(role)} · ${esc(e.timestamp)}</div>${body}</div>`);
	}
	return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:14px/1.45 ui-monospace,Menlo,monospace;background:#14181c;color:#d6dde3;max-width:1000px;margin:2em auto;padding:0 1em}
.m{border-left:3px solid #3d4650;padding:.3em .8em;margin:.8em 0}.user{border-color:#2fc8b4}.assistant{border-color:#e8a33d}.toolResult{border-color:#3d4650;color:#8d97a1}
.sum{border-color:#6aa8f0}.r{font-size:12px;color:#66707a}pre{white-space:pre-wrap;margin:.3em 0}.tc{color:#2fc8b4}details{color:#8d97a1}</style>
<h1>${esc(title)}</h1>
${parts.join("\n")}
`;
}

/** Write the export; returns the path. Default: <cwd>/ta-<id8>.html. */
export function exportSession(o: { cwd: string; id: string; name?: string; sessionPath: string; branch: Entry[]; target?: string }): string {
	const target = o.target?.trim() ? (isAbsolute(o.target.trim()) ? o.target.trim() : resolve(o.cwd, o.target.trim().replace(/^~(?=\/)/, homedir()))) : join(o.cwd, `ta-${o.id.slice(0, 8)}.html`);
	if (target.endsWith(".jsonl")) writeFileSync(target, readFileSync(o.sessionPath));
	else writeFileSync(target, sessionHtml(o.name || `session ${o.id.slice(0, 8)}`, o.branch));
	return target;
}

// ---- /changelog ------------------------------------------------------------

/** Release notes of the last n releases via gh (private repo), newest first. */
export function changelog(repo: string, n = 5): string {
	const out = execFileSync("gh", ["api", `repos/${repo}/releases?per_page=${n}`, "-q", '.[] | "## " + .tag_name + "  (" + (.published_at[0:10]) + ")\n" + ((.body // "") | split("Install:")[0])'], {
		encoding: "utf8",
		timeout: 8000,
		env: { ...process.env, GH_PROMPT_DISABLED: "1" },
	});
	return out
		.split("\n")
		.filter((l) => !/^## (ta|tim-agent) v/.test(l) && !/^Changes since/.test(l))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * The CHANGELOG.md sections after `from` up to `to` (newest first), or with `collapse` one line per
 * release: its first bullet's bold lead or first sentence.
 */
export function changelogSince(md: string, from: string, to: string, collapse = false): string {
	const cmp = (a: string, b: string) => {
		const x = a.split(".").map(Number);
		const y = b.split(".").map(Number);
		for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
		return 0;
	};
	const out: string[] = [];
	for (const part of md.split(/^## /m).slice(1)) {
		const v = part.split("\n")[0]!.trim().split(/\s/)[0]!;
		if (!/^\d+\.\d+\.\d+$/.test(v) || cmp(v, from) <= 0 || cmp(v, to) > 0) continue;
		const body = part.slice(part.indexOf("\n") + 1).trim();
		if (!collapse) out.push(`## ${v}\n\n${body}`);
		else {
			const first = body.split("\n").find((l) => l.startsWith("- ")) ?? body.split("\n")[0] ?? "";
			const lead = /^- \*\*([^*]+)\*\*/.exec(first)?.[1] ?? first.replace(/^- /, "").split(/(?<=\.)\s/)[0];
			out.push(`- **${v}**: ${lead.replace(/\.$/, "")}`);
		}
	}
	return out.join(collapse ? "\n" : "\n\n");
}

// ---- /tree -----------------------------------------------------------------

export interface TreeRow {
	id: string;
	depth: number;
	label: string;
	onPath: boolean;
	isLeaf: boolean;
	role: string;
}

/** Message entries as an indented tree (depth grows only where branches split). */
export function treeRows(entries: Entry[], activePath: Set<string>, leafId: string | null, all = false): TreeRow[] {
	const children = new Map<string | null, Entry[]>();
	for (const e of entries) {
		const k = e.parentId;
		if (!children.has(k)) children.set(k, []);
		children.get(k)!.push(e);
	}
	const rows: TreeRow[] = [];
	// Iterative pre-order walk: a plain recursion overflows the stack on long sessions
	// (one entry per level; the tdr session has 8119 in a chain, so /tree crashed ta).
	const seen = new Set<string>();
	const stack: Array<{ e: Entry; depth: number }> = [];
	const pushKids = (parent: string | null, depth: number) => {
		const kids = (children.get(parent) ?? []).slice().sort((a, b) => Number(activePath.has(b.id)) - Number(activePath.has(a.id)));
		for (let k = kids.length - 1; k >= 0; k--) stack.push({ e: kids[k]!, depth: kids.length > 1 && k > 0 ? depth + 1 : depth });
	};
	pushKids(null, 0);
	while (stack.length) {
		const { e, depth } = stack.pop()!;
		if (seen.has(e.id)) continue;
		seen.add(e.id);
		const role = e.type === "message" ? String((e.message as { role?: string }).role) : e.type === "branch_summary" ? "summary" : e.type;
		if ((e.type === "message" && (all ? role !== "system" : ["user", "assistant"].includes(role))) || e.type === "branch_summary" || (all && e.type === "compaction")) {
			const m = (e.message ?? {}) as { role: string; content: unknown; toolName?: string };
			const text =
				e.type === "branch_summary"
					? `branch summary: ${oneLine(String(e.summary ?? "")).replace(/^The user explored a different conversation branch before returning here\. Summary of that exploration: ?/, "")}`
					: e.type === "compaction"
						? "compaction summary"
						: role === "toolResult"
							? `${m.toolName ?? "tool"}: ${oneLine(m.content)}`
							: oneLine(m.content) || (role === "assistant" ? "(tool calls)" : "");
			rows.push({ id: e.id, depth, label: text.slice(0, 120), onPath: activePath.has(e.id), isLeaf: e.id === leafId, role });
		}
		pushKids(e.id, depth);
	}
	return rows;
}

// ---- /hotkeys ----------------------------------------------------------------

/** /hotkeys rows: [action id or undefined, fixed key text, description]; action keys follow keybindings.json. */
export const HOTKEYS: Array<[string | undefined, string, string]> = [
	[undefined, "Enter", "send (while working: steer, delivered after the current tool)"],
	["app.message.followUp", "", "queue a follow-up for after the run"],
	[undefined, "Shift+Enter", "new line"],
	["app.interrupt", "", "stop the run (or close a picker); twice on an empty editor: /tree"],
	["app.clear", "", "clear the editor; twice quits"],
	["app.exit", "", "quit (empty editor)"],
	["app.thinking.cycle", "", "cycle thinking level"],
	["app.model.cycleForward", "", "next model (scoped models, /scoped-models)"],
	["app.model.cycleBackward", "", "previous model"],
	["app.model.select", "", "model picker"],
	["app.editor.external", "", "edit the prompt in $VISUAL / $EDITOR"],
	["app.clipboard.pasteImage", "", "paste an image from the clipboard (sent with the next message)"],
	["app.message.dequeue", "", "take queued messages back into the editor"],
	["app.tools.expand", "", "expand / fold all tool output"],
	["app.thinking.toggle", "", "hide / show the thinking indicator"],
	[undefined, "@path", "attach a file (text inlined, images sent as images)"],
	[undefined, "Tab", "complete commands and paths"],
	[undefined, "Up / Down", "prompt history"],
	[undefined, "Ctrl+A / Ctrl+E", "line start / end"],
	[undefined, "Ctrl+W / Ctrl+U / Ctrl+K", "delete word / to line start / to line end"],
	[undefined, "Ctrl+Y", "paste the last deleted text"],
	[undefined, "PgUp / PgDn", "fullscreen: scroll the transcript (mouse wheel too)"],
	[undefined, "Ctrl+Shift+F", "fullscreen: search the transcript (Enter next, Esc closes)"],
	[undefined, "Ctrl+Shift+Up/Down", "fullscreen: jump to the previous / next message"],
	[undefined, "Ctrl+Home / Ctrl+End", "fullscreen: top / latest message"],
];

/** Key column for each row; `keyOf` gives an action's current keys. */
export function hotkeysText(keyOf: (action: string) => string = () => "", extra = ""): string {
	const rows = HOTKEYS.map(([a, k, d]) => [a ? keyOf(a) || k : k, d] as const).filter(([k]) => k && k !== "unbound");
	const w = Math.max(...rows.map(([k]) => k.length));
	return rows.map(([k, d]) => `${k.padEnd(w)}  ${d}`).join("\n") + extra;
}

export const sessionLabel = (i: SessionInfo) => i.name || i.firstMessage || basename(i.path);
