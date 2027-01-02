import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import lockfile from "proper-lockfile";

// Reading JSON files people and other tools write: a UTF-8 BOM is common on Windows (Notepad,
// PowerShell 5, some editors) and JSON.parse rejects it with "Unexpected token '﻿'". Every
// config file ta reads goes through here so a BOM is notation, not a parse error.
export function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** JSON.parse of a file's text, with a leading BOM removed (generic: the caller knows the shape). */
export function parseJson<T = unknown>(text: string): T {
	return JSON.parse(stripBom(text)) as T;
}

/**
 * Read a JSON object before replacing it. Saving used to read an unreadable file as {}, so one
 * half-written file (another tab mid-write, a manual typo) made the next save write only its own
 * change over everything else: settings, trusted folders, enabled extensions, sign-ins.
 * Now: a missing file is a fresh object. An empty or broken one is read again for up to ~0.4 s
 * (older ta and pi write in place, so another tab's save can be half done), then a broken file
 * throws and is left as it is; a file that stays empty counts as fresh.
 */
export function readJsonObject<T = Record<string, unknown>>(path: string, label = path): T {
	let last: Error | undefined;
	for (let attempt = 0; attempt < 6; attempt++) {
		if (attempt) sleepSync(25 * attempt);
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch (e) {
			if ((e as { code?: string }).code === "ENOENT") return {} as T;
			throw e;
		}
		if (!raw.trim()) {
			last = undefined;
			continue;
		}
		try {
			const v = parseJson(raw);
			if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not a JSON object");
			return v as T;
		} catch (e) {
			last = e as Error;
		}
	}
	if (!last) return {} as T;
	throw new Error(`${label}: ${last.message}. Fix or remove the file and try again; it was NOT overwritten.`);
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Is a failed lock attempt worth another try? Held by another tab: yes. On Windows also "not
 * permitted" for the first 2 s: a lock folder another tab is just removing answers that for a
 * moment. Longer than that, the folder really is not writable.
 */
export function lockBusy(e: unknown, waitedMs: number, platform: string = process.platform): boolean {
	const code = (e as { code?: string } | undefined)?.code ?? "";
	return code === "ELOCKED" || (platform === "win32" && waitedMs < 2000 && /^(EPERM|EACCES|EBUSY)$/.test(code));
}

/**
 * Change a JSON object file under a lock (proper-lockfile's `<file>.lock`, as auth.json uses), so
 * tabs saving at the same moment each keep their change. Reads strictly (see readJsonObject) and
 * writes with writeJsonFile. A lock left by a tab that died is taken over after 5 s.
 */
export function updateJsonFile<T extends object = Record<string, unknown>>(path: string, change: (cur: T) => T, mode?: number, label = path): T {
	let target = path;
	try {
		target = realpathSync(path);
	} catch {}
	mkdirSync(dirname(target), { recursive: true });
	let release: (() => void) | undefined;
	const started = Date.now();
	for (let delay = 5; !release; delay = Math.min(delay * 2, 200)) {
		try {
			release = lockfile.lockSync(target, { realpath: false, stale: 5000 });
		} catch (e) {
			if (!lockBusy(e, Date.now() - started) || Date.now() - started > 8000) throw new Error(`${label}: could not lock it for saving (${(e as Error).message})`);
			sleepSync(delay + Math.floor(Math.random() * delay));
		}
	}
	try {
		const next = change(readJsonObject<T>(target, label));
		writeJsonFile(target, next, mode);
		return next;
	} finally {
		try {
			release();
		} catch {}
	}
}

/**
 * Write a JSON file so that no reader sees half of it: temp file, then rename. Not a lock: of two
 * tabs saving at the same moment, the later one wins. An existing file keeps its permissions
 * unless `mode` is given (credentials: 0o600).
 */
export function writeJsonFile(path: string, value: unknown, mode?: number): void {
	const text = `${JSON.stringify(value, null, 2)}\n`;
	// A symlinked file (dotfiles repo) is written where it points, so the link stays a link.
	let target = path;
	let keep = mode;
	try {
		target = realpathSync(path);
		keep ??= statSync(target).mode & 0o777;
	} catch {}
	mkdirSync(dirname(target), { recursive: true });
	const tmp = `${target}.${process.pid}-${randomBytes(5).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, text, { mode: keep ?? 0o666 });
		if (keep !== undefined) chmodSync(tmp, keep); // the umask may have narrowed it
		for (let attempt = 0; ; attempt++) {
			try {
				renameSync(tmp, target);
				return;
			} catch (e) {
				// Windows refuses while another process has the file open: wait for it.
				if (attempt >= 8 || !/^(EPERM|EACCES|EBUSY)$/.test((e as { code?: string }).code ?? "")) throw e;
				sleepSync(10 * (attempt + 1));
			}
		}
	} catch (e) {
		// A folder without write access, or a single file mounted into a container: no rename there.
		if (!/^(EPERM|EACCES|EBUSY|EROFS|EXDEV)$/.test((e as { code?: string }).code ?? "")) throw e;
		writeFileSync(target, text, { mode: keep ?? 0o666 });
		if (keep !== undefined) chmodSync(target, keep);
	} finally {
		rmSync(tmp, { force: true });
	}
}
