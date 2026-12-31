// Session files (version 3 JSONL), shared with other tools that read the format
// can all open the same sessions.
//
// Write side: header, model_change, thinking_level_change, message entries,
// session_info (name). Read side: walks leaf -> root, honours the latest
// compaction (summary + kept range) and context_edit entries, and turns
// custom_message entries into user context (the standard session-context rules).

import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";

/**
 * Non-empty lines of a JSONL file, read in 4 MB chunks and decoded line by
 * line (as pi does): no single giant string, so a 300 MB session opens in
 * about half the time of readFileSync + split.
 */
/** One line, or for long lines (>= LAZY_MIN bytes) only its head plus where it sits in the file. */
export type LineRef = string | { head: string; offset: number; length: number };
/**
 * Like readLines, but long lines are not decoded: only their first 600 bytes plus offset/length.
 * Big old entries are read back from the file when needed (lazy session entries).
 */
export function readLineRefs(path: string, lazyMin: number): LineRef[] {
	const out: LineRef[] = [];
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.allocUnsafe(4 << 20);
		let pending: Buffer[] = [];
		let pendingStart = 0;
		let pos = 0; // file offset of buf[0]
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			let start = 0;
			for (let nl = buf.indexOf(10, 0); nl !== -1 && nl < n; nl = buf.indexOf(10, start)) {
				const lineStart = pending.length ? pendingStart : pos + start;
				const len = pos + nl - lineStart;
				if (len >= lazyMin) {
					const headBuf = pending.length ? Buffer.concat([...pending, buf.subarray(start, nl)]).subarray(0, 600) : buf.subarray(start, Math.min(nl, start + 600));
					out.push({ head: headBuf.toString("utf8"), offset: lineStart, length: len });
				} else {
					const line = pending.length ? Buffer.concat([...pending, buf.subarray(start, nl)]).toString("utf8") : buf.toString("utf8", start, nl);
					if (line.trim()) out.push(line);
				}
				pending = [];
				start = nl + 1;
			}
			if (start < n) {
				if (!pending.length) pendingStart = pos + start;
				pending.push(Buffer.from(buf.subarray(start, n)));
			}
			pos += n;
		}
		if (pending.length) {
			const last = Buffer.concat(pending).toString("utf8");
			if (last.trim()) out.push(last);
		}
	} finally {
		closeSync(fd);
	}
	return out;
}

export function readLines(path: string): string[] {
	const out: string[] = [];
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.allocUnsafe(4 << 20);
		let pending: Buffer[] = [];
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			let start = 0;
			for (let nl = buf.indexOf(10, 0); nl !== -1 && nl < n; nl = buf.indexOf(10, start)) {
				const line = pending.length ? Buffer.concat([...pending, buf.subarray(start, nl)]).toString("utf8") : buf.toString("utf8", start, nl);
				pending = [];
				if (line.trim()) out.push(line);
				start = nl + 1;
			}
			if (start < n) pending.push(Buffer.from(buf.subarray(start, n)));
		}
		const last = Buffer.concat(pending).toString("utf8");
		if (last.trim()) out.push(last);
	} finally {
		closeSync(fd);
	}
	return out;
}
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { flatRoots } from "./config.ts";
import { BRANCH_SUMMARY_PREFIX, BRANCH_SUMMARY_SUFFIX, SUMMARY_PREFIX, SUMMARY_SUFFIX } from "./compaction.ts";

export interface Entry {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	[k: string]: unknown;
}

export interface Header {
	type: "session";
	version: typeof SESSION_VERSION;
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
}

/** Version of the session JSONL header this ta writes and reads (docs/COMPATIBILITY.md). */
export const SESSION_VERSION = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Session directory name for a cwd: strip the leading separator, / \ : -> -, wrapped in --. */
export function cwdDirName(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** UUIDv7-style id (time-ordered), the session id format. */
export function newSessionId(now = Date.now()): string {
	const b = randomBytes(16);
	const ts = BigInt(now);
	for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
	b[6] = (b[6] & 0x0f) | 0x70;
	b[8] = (b[8] & 0x3f) | 0x80;
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const entryId = () => randomBytes(4).toString("hex");

export function findSessionFile(sessionsRoot: string, idOrPath: string): string | undefined {
	if (idOrPath.endsWith(".jsonl") && existsSync(idOrPath)) return idOrPath;
	if (!existsSync(sessionsRoot)) return undefined;
	let best: { path: string; mtime: number } | undefined;
	// Per-folder subdirectories (default layout) and files directly in the root (a custom sessionDir).
	for (const dir of ["", ...readdirSync(sessionsRoot)]) {
		const d = join(sessionsRoot, dir);
		try {
			if (!statSync(d).isDirectory()) continue;
		} catch {
			continue;
		}
		for (const f of readdirSync(d)) {
			if (!f.endsWith(".jsonl")) continue;
			const id = f.slice(f.lastIndexOf("_") + 1, -".jsonl".length);
			if (id === idOrPath || (idOrPath.length >= 8 && id.startsWith(idOrPath))) {
				const p = join(d, f);
				const mtime = statSync(p).mtimeMs;
				if (!best || mtime > best.mtime) best = { path: p, mtime };
			}
		}
	}
	return best?.path;
}

/**
 * Big old entries are kept as their raw JSON line and parsed on use. A long session is mostly
 * old tool output that the model never sees again (59 MB session: 0.5 MB in the current
 * context); holding every entry parsed cost ~90 MB of heap. The stub keeps id/parentId/type/
 * role so the tree, branch walk and labels work without parsing; full() parses on demand.
 */
const LAZY_MIN = 4096;
const RAW = Symbol("raw");
const PREVIEW = Symbol("preview");
type Stub = Entry & { [RAW]?: { path: string; offset: number; length: number }; [PREVIEW]?: { content: unknown; toolName?: string } };
/** What /tree shows for a message: its text (first 200 chars) and tool name. */
function previewOf(e: Entry): { content: unknown; toolName?: string } {
	const msg = (e.message ?? {}) as { content?: unknown; toolName?: string };
	const c = msg.content;
	const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join(" ") : "";
	return { content: text.replace(/\s+/g, " ").trim().slice(0, 200), toolName: msg.toolName };
}
/**
 * Entries for structure walks (/tree, fork picker): lazy stubs carry a short preview as their
 * message content, so labels render without reading the big entry back from disk.
 */
export function treeEntry(e: Entry): Entry {
	const st = e as Stub;
	if (!st[RAW]) return e;
	// First /tree use: parse once for the label, keep only the short preview.
	const p = (st[PREVIEW] ??= previewOf(full(e)));
	return { ...e, message: { ...(e.message as object), content: p.content, toolName: p.toolName } } as Entry;
}
const LAZY_HEAD = /^\{"type":"(message)","id":"([^"\\]+)","parentId":(null|"[^"\\]+"),"timestamp":"([^"\\]+)","message":\{"role":"([a-zA-Z]+)"/;
/**
 * pi writes entries as {"type":..,"id":..,"parentId":..,"timestamp":..,"message":{"role":..
 * Only that exact shape becomes a stub; anything else is parsed in full, so a stub's
 * id/parentId are never guessed from inside the content.
 */
function lazyEntry(ref: LineRef, path: string): Entry | undefined {
	if (typeof ref === "string") return JSON.parse(ref) as Entry;
	const m = LAZY_HEAD.exec(ref.head);
	if (!m) return JSON.parse(readRange(path, ref.offset, ref.length)) as Entry;
	const stub: Stub = { type: m[1]!, id: m[2]!, parentId: m[3] === "null" ? null : m[3]!.slice(1, -1), timestamp: m[4]!, message: { role: m[5] } };
	stub[RAW] = { path, offset: ref.offset, length: ref.length };
	return stub;
}
function readRange(path: string, offset: number, length: number): string {
	const fd = openSync(path, "r");
	try {
		const b = Buffer.allocUnsafe(length);
		readSync(fd, b, 0, length, offset);
		return b.toString("utf8");
	} finally {
		closeSync(fd);
	}
}
/** The full entry: a lazy stub is read back from the session file (not cached). */
export function full<T extends Entry>(e: T): T {
	const r = (e as Stub)[RAW];
	return r ? (JSON.parse(readRange(r.path, r.offset, r.length)) as T) : e;
}

export class SessionStore {
	readonly path: string;
	readonly header: Header;
	private entries: Entry[] = [];
	private leaf: string | null = null;
	/** --no-session: entries live in memory only, nothing touches the disk. */
	ephemeral = false;

	private constructor(path: string, header: Header, entries: Entry[]) {
		this.path = path;
		this.header = header;
		this.entries = entries;
		this.leaf = entries.length ? entries[entries.length - 1].id : null;
	}

	get id(): string {
		return this.header.id;
	}

	static create(sessionsRoot: string, cwd: string, opts: { id?: string; parentSession?: string; ephemeral?: boolean; flat?: boolean } = {}): SessionStore {
		const id = opts.id ?? newSessionId();
		if (!UUID.test(id) && !/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/.test(id)) throw new Error(`invalid session id ${id}`);
		const ts = new Date().toISOString();
		const dir = opts.flat ?? flatRoots.has(sessionsRoot) ? sessionsRoot : join(sessionsRoot, cwdDirName(cwd));
		const path = join(dir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);
		const header: Header = { type: "session", version: SESSION_VERSION, id, timestamp: ts, cwd, ...(opts.parentSession ? { parentSession: opts.parentSession } : {}) };
		// Like pi, the file is written lazily on the first append, so an unused
		// session leaves nothing behind.
		const s = new SessionStore(path, header, []);
		s.ephemeral = !!opts.ephemeral;
		return s;
	}

	static open(path: string): SessionStore {
		const lines = readLineRefs(path, LAZY_MIN);
		if (!lines.length) throw new Error(`${path}: empty session file`);
		const first = lines[0]!;
		const header = JSON.parse(typeof first === "string" ? first : readRange(path, first.offset, first.length)) as Header;
		if (header.type !== "session") throw new Error(`${path}: first line is not a session header`);
		if ((header.version ?? 1) < 3) throw new Error(`${path}: session version ${header.version} is older than ta reads (version 3); convert it with the tool that wrote it`);
		const entries: Entry[] = [];
		for (let i = 1; i < lines.length; i++) {
			const l = lines[i];
			try {
				const e = lazyEntry(l, path);
				if (e) entries.push(e);
			} catch {
				// A torn last line (crash mid-write) must not lose the session.
			}
		}
		const s = new SessionStore(path, header, entries);
		s.hydrateContext();
		return s;
	}

	private append(e: Omit<Entry, "id" | "parentId" | "timestamp">): Entry {
		const entry = { ...e, id: entryId(), parentId: this.leaf, timestamp: new Date().toISOString() } as Entry;
		if (this.ephemeral) {
			this.entries.push(entry);
			this.leaf = entry.id;
			return entry;
		}
		if (!existsSync(this.path)) {
			mkdirSync(join(this.path, ".."), { recursive: true });
			appendFileSync(this.path, `${JSON.stringify(this.header)}\n`, { mode: 0o600 });
			lockSession(this.path); // a new session is ours from its first write
		}
		appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
		this.entries.push(entry);
		this.leaf = entry.id;
		return entry;
	}

	/** Current leaf entry id (null for an empty session). */
	get leafId(): string | null {
		return this.leaf;
	}

	/**
	 * Move the leaf (pi /tree): the next entry continues from this one, so a new
	 * branch starts there. The old branch stays in the file.
	 */
	setLeaf(id: string | null): void {
		if (id !== null && !this.entries.some((e) => e.id === id)) throw new Error(`no entry ${id} in this session`);
		this.leaf = id;
	}

	/** Entries on the active branch, root first. */
	branch(): Entry[] {
		return this.path_().map((e) => full(e));
	}

	/**
	 * A new session file holding a copy of the active branch, up to and including
	 * uptoId (default: the leaf; null: nothing). pi /fork and /clone: the header
	 * names the source as parentSession; entry ids are kept, so compaction and
	 * context_edit references stay valid.
	 */
	/** Remove a copy that will not be used (a fork an extension cancelled): file and lock. */
	discard(): void {
		unlockSession(this.path);
		try {
			unlinkSync(this.path);
		} catch {}
	}

	static copyBranch(src: SessionStore, sessionsRoot: string, cwd: string, uptoId?: string | null): SessionStore {
		let path = src.path_();
		if (uptoId !== undefined) {
			const i = uptoId === null ? -1 : path.findIndex((e) => e.id === uptoId);
			if (uptoId !== null && i < 0) throw new Error(`entry ${uptoId} is not on the active branch`);
			path = path.slice(0, i + 1);
		}
		const s = SessionStore.create(sessionsRoot, cwd, { parentSession: src.path });
		mkdirSync(dirname(s.path), { recursive: true });
		writeFileSync(s.path, [s.header, ...path].map((e) => JSON.stringify(full(e as Entry))).join("\n") + "\n", { mode: 0o600 });
		s.entries = path.map((e) => full(e));
		s.leaf = path.length ? path[path.length - 1].id : null;
		lockSession(s.path);
		return s;
	}

	getEntry(id: string): Entry | undefined {
		const e = this.entries.find((x) => x.id === id);
		return e && full(e);
	}

	getLeafEntry(): Entry | undefined {
		return this.leaf ? this.getEntry(this.leaf) : undefined;
	}

	/**
	 * pi's buildSessionProjection, enough for plugins: model-visible messages,
	 * and every entry on the branch with the messages it contributes (none when omitted).
	 */
	projection(): { messages: AgentMessage[]; entries: Array<{ sourceEntry: Entry; messages: AgentMessage[] }> } {
		const ctx = this.context();
		const byId = new Map<string, AgentMessage[]>();
		ctx.messages.forEach((m, i) => {
			const id = ctx.entryIds[i];
			if (id) byId.set(id, [...(byId.get(id) ?? []), m]);
		});
		return { messages: ctx.messages, entries: this.path_().map((e) => ({ sourceEntry: full(e), messages: byId.get(e.id) ?? [] })) };
	}

	/** All entries, oldest first (pi SessionManager.getEntries). */
	getEntries(): Entry[] {
		return this.entries.map((e) => full(e));
	}

	/** Entries without parsing lazy ones (id/parentId/type/role only): for tree/structure walks. */
	getEntryStubs(): Entry[] {
		return this.entries.slice();
	}

	/** Entries for /tree: lazy ones as stubs with a preview label (no disk reads). */
	getTreeEntries(): Entry[] {
		return this.entries.map(treeEntry);
	}

	/** Ids on the active branch (no parsing). */
	branchIds(): Set<string> {
		return new Set(this.path_().map((e) => e.id));
	}

	/**
	 * Parse, in place, the entries the model context uses (from the last compaction on, plus its
	 * kept range), so building the context and the agent's messages never touches raw lines.
	 */
	/** Replace a lazy stub in place by its parsed entry (for entries that stay in use). */
	private hydrate(e: Entry): Entry {
		const i = this.entries.indexOf(e);
		const f = full(e);
		if (i >= 0) this.entries[i] = f;
		return f;
	}

	private hydrateContext(): void {
		const path = this.path_();
		const compIdx = path.map((e) => e.type).lastIndexOf("compaction");
		let from = 0;
		if (compIdx >= 0) {
			const kept = path.findIndex((e) => e.id === (path[compIdx] as { firstKeptEntryId?: string }).firstKeptEntryId);
			from = kept >= 0 && kept < compIdx ? kept : compIdx;
		}
		const need = new Set(path.slice(from).map((e) => e.id));
		for (let i = 0; i < this.entries.length; i++) if (need.has(this.entries[i].id) && (this.entries[i] as Stub)[RAW]) this.entries[i] = full(this.entries[i]);
	}

	/** pi custom_message entry: model-visible user context injected by a plugin. */
	appendCustomMessage(m: { customType: string; content: unknown; display?: boolean; details?: unknown }): string {
		return this.append({ type: "custom_message", ...m }).id;
	}

	/** Returns the new entry id. */
	appendMessage(message: AgentMessage): string {
		return this.append({ type: "message", message }).id;
	}

	/**
	 * pi branchWithSummary: move the leaf to branchFromId and append a
	 * branch_summary of the path being left (fromId = the old leaf).
	 */
	branchWithSummary(branchFromId: string | null, summary: string, details?: unknown, usage?: unknown): string {
		if (branchFromId !== null && !this.getEntry(branchFromId)) throw new Error(`no entry ${branchFromId} in this session`);
		const fromId = this.leaf ?? "root";
		this.leaf = branchFromId;
		return this.append({ type: "branch_summary", fromId, summary, ...(details ? { details } : {}), ...(usage ? { usage } : {}), fromHook: false }).id;
	}

	/** pi custom entry (pi.appendEntry): extension state, not in model context. */
	appendCustom(customType: string, data?: unknown): string {
		return this.append({ type: "custom", customType, ...(data === undefined ? {} : { data }) }).id;
	}

	/** pi usage entry (pi.appendUsage): usage the messages do not carry (e.g. a subagent's). */
	appendUsage(r: { kind: string; provider?: string; model?: string; usage: unknown; note?: string }): string {
		return this.append({ type: "usage", ...r }).id;
	}

	/** pi label entry: bookmark an entry (undefined clears). */
	setLabel(targetId: string, label: string | undefined): void {
		this.append({ type: "label", targetId, label });
	}

	/** Current labels by entry id (latest label entry wins). */
	labels(): Map<string, string> {
		const out = new Map<string, string>();
		for (const e of this.entries) {
			if (e.type !== "label") continue;
			if (typeof e.label === "string" && e.label) out.set(e.targetId as string, e.label);
			else out.delete(e.targetId as string);
		}
		return out;
	}

	/** Entries on the path from the current leaf back to (not including) the common ancestor with target. */
	abandonedPath(targetId: string | null): Entry[] {
		const byId = new Map(this.entries.map((e) => [e.id, e]));
		const keep = new Set<string>();
		for (let cur = targetId ? byId.get(targetId) : undefined; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) keep.add(cur.id);
		const out: Entry[] = [];
		for (let cur = this.leaf ? byId.get(this.leaf) : undefined; cur && !keep.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) out.push(cur);
		return out.reverse();
	}

	/** pi context_edit: null omits the target from model context; { content } replaces its content. */
	appendContextEdit(targetId: string, replacement: null | { content: unknown }): void {
		this.append({ type: "context_edit", targetId, replacement });
	}

	/** Omit an entry from model context (pi context_edit, replacement null). */
	appendOmit(targetId: string): void {
		this.append({ type: "context_edit", targetId, replacement: null });
	}

	/** pi-compatible CompactionEntry. */
	appendCompaction(c: {
		summary: string;
		firstKeptEntryId: string;
		tokensBefore: number;
		systemMessage?: AgentMessage;
		details?: { readFiles: string[]; modifiedFiles: string[] };
		usage?: unknown;
	}): string {
		return this.append({ type: "compaction", ...c, fromHook: false }).id;
	}

	/** Latest compaction on the active path (summary + details), if any. */
	lastCompaction(): { summary: string; details?: { readFiles?: string[]; modifiedFiles?: string[] } } | undefined {
		const path = this.path_();
		for (let i = path.length - 1; i >= 0; i--) {
			const e = path[i];
			if (e.type === "compaction") return { summary: e.summary as string, details: e.details as { readFiles?: string[]; modifiedFiles?: string[] } };
		}
		return undefined;
	}

	appendModelChange(provider: string, modelId: string): void {
		this.append({ type: "model_change", provider, modelId });
	}

	appendThinkingLevel(thinkingLevel: string): void {
		this.append({ type: "thinking_level_change", thinkingLevel });
	}

	setName(name: string): void {
		this.append({ type: "session_info", name });
	}

	/** Latest model / thinking level / name on the active path. */
	settings(): { modelId?: string; provider?: string; thinkingLevel?: string; name?: string } {
		const out: { modelId?: string; provider?: string; thinkingLevel?: string; name?: string } = {};
		for (const e of this.path_()) {
			if (e.type === "model_change") {
				out.modelId = e.modelId as string;
				out.provider = e.provider as string | undefined;
			}
			if (e.type === "thinking_level_change") out.thinkingLevel = e.thinkingLevel as string;
			if (e.type === "session_info" && typeof e.name === "string") out.name = e.name;
		}
		return out;
	}

	/** Entries from root to the current leaf. */
	private path_(): Entry[] {
		const byId = new Map(this.entries.map((e) => [e.id, e]));
		const out: Entry[] = [];
		for (let cur = this.leaf ? byId.get(this.leaf) : undefined; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
			out.push(cur);
		}
		return out.reverse();
	}

	/** Model-visible messages for resuming, following the session-context rules. */
	contextMessages(): AgentMessage[] {
		return this.context().messages;
	}

	/**
	 * Same as contextMessages, plus the source entry id of each message
	 * (undefined for synthesized ones: the compaction checkpoint and summary).
	 */
	context(): { messages: AgentMessage[]; entryIds: Array<string | undefined> } {
		const ids: Array<string | undefined> = [];
		const path = this.path_();
		let selected = path;
		let lead: AgentMessage[] = [];
		const compIdx = path.map((e) => e.type).lastIndexOf("compaction");
		if (compIdx >= 0) {
			const c = path[compIdx];
			const keptFrom = path.findIndex((e) => e.id === c.firstKeptEntryId);
			const kept = keptFrom >= 0 && keptFrom < compIdx ? path.slice(keptFrom, compIdx) : [];
			const sys = c.systemMessage as AgentMessage | undefined;
			lead = [
				...(sys ? [sys] : []),
				{ role: "user", content: `${SUMMARY_PREFIX}${c.summary as string}${SUMMARY_SUFFIX}`, timestamp: Date.parse(c.timestamp) } as AgentMessage,
			];
			// Pre-compaction system messages are folded into the checkpoint.
			selected = [...kept.filter((e) => !(e.type === "message" && (e.message as AgentMessage).role === "system")), ...path.slice(compIdx + 1)];
		}
		const edits = new Map<string, unknown>();
		for (const e of selected) if (e.type === "context_edit") edits.set(e.targetId as string, e.replacement);
		const msgs: AgentMessage[] = [...lead];
		for (let k = 0; k < lead.length; k++) ids.push(undefined);
		for (const e0 of selected) {
			// A lazy stub that reaches the model context is parsed here (and kept parsed).
			const e = (e0 as Stub)[RAW] ? this.hydrate(e0) : e0;
			if (e.type === "message") {
				const m = e.message as AgentMessage & { content?: unknown };
				if (edits.has(e.id)) {
					const raw = edits.get(e.id);
					if (raw === null) continue;
					// pi writes { content }; older entries may hold the content itself.
					const r = raw && typeof raw === "object" && !Array.isArray(raw) && "content" in raw ? (raw as { content: unknown }).content : raw;
					const content = typeof r === "string" && m.role !== "user" ? [{ type: "text", text: r }] : r;
					msgs.push({ ...m, content } as AgentMessage);
					ids.push(e.id);
				} else {
					msgs.push(m);
					ids.push(e.id);
				}
			} else if (e.type === "custom_message" || e.type === "branch_summary") {
				const content = e.type === "branch_summary" ? [{ type: "text", text: `${BRANCH_SUMMARY_PREFIX}${e.summary as string}${BRANCH_SUMMARY_SUFFIX}` }] : e.content;
				if (edits.get(e.id) === null) continue;
				msgs.push({ role: "user", content: content as string, timestamp: Date.parse(e.timestamp) } as AgentMessage);
				ids.push(e.id);
			}
		}
		return { messages: msgs, entryIds: ids };
	}
}

/**
 * Advisory lock: <session>.lock holds the owner's pid. Opening a session
 * another live process holds would interleave two writers in one transcript
 * (pi has no lock either; pi-sessiond avoids it by driving the live pane).
 * Returns the holder's pid, or undefined after taking the lock.
 */
export function lockSession(path: string): number | undefined {
	const lock = `${path}.lock`;
	try {
		const pid = Number(readFileSync(lock, "utf8").trim());
		if (pid && pid !== process.pid && lockHolderAlive(pid, lock)) return pid;
	} catch {
		/* no lock */
	}
	mkdirSync(dirname(lock), { recursive: true });
	writeFileSync(lock, String(process.pid));
	const release = () => {
		try {
			if (readFileSync(lock, "utf8").trim() === String(process.pid)) unlinkSync(lock);
		} catch {}
	};
	process.once("exit", release);
	return undefined;
}

/**
 * Is the lock's pid really a live agent? A pid alone is not enough: pids are
 * reused, and on Windows quickly (2026-12-24: after a tsm restart the old
 * ta's pid now belonged to a conhost.exe, and the session refused to open with
 * "is open in another process"). The holder must be a node process running
 * ta (or another agent using the format), and on Windows it must have started before the lock was
 * written.
 */
export function lockHolderAlive(pid: number, lockFile: string): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false; // gone
	}
	const info = processInfo(pid);
	if (!info) return true; // cannot tell: keep the safe answer
	if (!/node|tim-agent|\bpi\b|bun/i.test(info.cmd) || !/tim-agent|pi-coding-agent|[\\/]pi(\.exe|\.cmd)?(\s|$)|[\\/]ta(\.cmd)?(\s|$)|cli\.js/i.test(info.cmd)) return false;
	if (info.started) {
		try {
			const written = statSync(lockFile).mtimeMs;
			if (info.started > written + 2000) return false; // started after the lock: a reused pid
		} catch {}
	}
	return true;
}

/** Command line and start time (ms) of a process, or undefined when it cannot be read. */
function processInfo(pid: number): { cmd: string; started?: number } | undefined {
	try {
		if (process.platform === "win32") {
			const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
				`$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o'); $p.CommandLine }`],
				// Generous: PowerShell's first CIM query can take over 8 s on a busy machine (CI runners).
				{ encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim().split(/\r?\n/);
			if (!out[0]) return undefined;
			return { started: Date.parse(out[0]) || undefined, cmd: out.slice(1).join(" ") };
		}
		const cmd = execFileSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim();
		if (!cmd) return undefined;
		// lstart is "Wed Dec 24 12:42:20 2026" (24 chars).
		return { started: Date.parse(cmd.slice(0, 24)) || undefined, cmd: cmd.slice(24).trim() };
	} catch {
		return undefined;
	}
}

/** Drop our lock on a session (switching to another one in the same process). */
export function unlockSession(path: string): void {
	try {
		if (readFileSync(`${path}.lock`, "utf8").trim() === String(process.pid)) unlinkSync(`${path}.lock`);
	} catch {}
}
