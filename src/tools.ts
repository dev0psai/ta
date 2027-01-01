// The four tools: bash, read, edit, write. Kept deliberately small: every
// description below is sent with every request.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";

const MAX_OUT = 30_000; // chars of tool output returned to the model

export function clip(s: string, max = MAX_OUT): string {
	if (s.length <= max) return s;
	const head = s.slice(0, max * 0.3);
	const tail = s.slice(-max * 0.7);
	return `${head}\n…[${s.length - max} chars omitted]…\n${tail}`;
}

/** Read caps: the first 2000 lines or 50 KB of the selection, then where to continue. */
export const READ_MAX_LINES = 2000;
export const READ_MAX_BYTES = 50 * 1024;

/**
 * The lines a read returns. Like pi, a long file is cut at the end of what fits (never in the
 * middle) and the note says which offset continues, so the model reads on instead of missing a gap.
 */
export function readWindow(content: string, offset?: number, limit?: number): string {
	const lines = content.split("\n");
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	const total = lines.length;
	const from = Math.max(1, offset ?? 1);
	if (from > total) return `[offset ${from} is past the end of the file (${total} lines)]`;
	const want = limit ? Math.min(total, from - 1 + limit) : total;
	const out: string[] = [];
	let bytes = 0;
	let cutByBytes = false;
	for (let i = from - 1; i < want && out.length < READ_MAX_LINES; i++) {
		const b = Buffer.byteLength(lines[i]) + 1;
		if (bytes + b > READ_MAX_BYTES) {
			// A single huge first line: show its start rather than nothing.
			if (!out.length) out.push(`${lines[i].slice(0, READ_MAX_BYTES)} …[line ${i + 1} is ${b} bytes; cut]`);
			cutByBytes = true;
			break;
		}
		out.push(lines[i]);
		bytes += b;
	}
	const last = from - 1 + out.length;
	let body = out.join("\n");
	if (last < want) body += `\n\n[Showing lines ${from}-${last} of ${total}${cutByBytes ? " (50KB limit)" : ""}. Use offset=${last + 1} to continue.]`;
	else if (last < total) body += `\n\n[${total - last} more lines in file. Use offset=${last + 1} to continue.]`;
	return body;
}

type Edit = { old_text: string; new_text: string };

/** edits[] plus the single old_text/new_text form (older sessions and models use it). */
export function editList(p: { edits?: Edit[]; old_text?: string; new_text?: string }): Edit[] {
	const list = [...(p.edits ?? [])];
	if (typeof p.old_text === "string") list.push({ old_text: p.old_text, new_text: p.new_text ?? "" });
	if (!list.length) throw new Error("no edits: give edits[] (or old_text/new_text)");
	return list;
}

/**
 * Apply replacements against the original text: each old_text must occur once
 * and not overlap another (pi's rule), so the order of edits does not matter.
 */
export function applyEdits(src: string, edits: Edit[], name = "file"): string {
	const spans = edits.map((e, i) => {
		if (!e.old_text) throw new Error(`edit ${i + 1}: old_text is empty`);
		const n = src.split(e.old_text).length - 1;
		if (n === 0) throw new Error(`edit ${i + 1}: old_text not found in ${name}`);
		if (n > 1) throw new Error(`edit ${i + 1}: old_text occurs ${n} times in ${name}; include more context`);
		const at = src.indexOf(e.old_text);
		return { at, end: at + e.old_text.length, new_text: e.new_text, i };
	});
	spans.sort((a, b) => a.at - b.at);
	for (let k = 1; k < spans.length; k++) if (spans[k].at < spans[k - 1].end) throw new Error(`edits ${spans[k - 1].i + 1} and ${spans[k].i + 1} overlap; merge them into one`);
	let out = "";
	let pos = 0;
	for (const sp of spans) {
		out += src.slice(pos, sp.at) + sp.new_text;
		pos = sp.end;
	}
	return out + src.slice(pos);
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/**
 * Environment for bash tool commands. The pane belongs to this agent, so a
 * program started by a tool call (another ta, another agent, a test harness) must
 * not report into it: without the pane id it cannot replace this pane's
 * session token or status. HERDR_TOOL_PANE_ID keeps it for scripts that need it.
 */
import { piSettings } from "./config.ts";

export function toolEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (!env.HERDR_PANE_ID) return { ...env };
	const { HERDR_PANE_ID, ...rest } = env;
	return { ...rest, HERDR_TOOL_PANE_ID: HERDR_PANE_ID };
}

/** Image type from magic bytes (formats the providers accept inline). */
export function imageMime(b: Buffer): string | undefined {
	if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (b.length > 6 && /^GIF8[79]a/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
	if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
	return undefined;
}

/** Longest side sent to the model, and the raw-size cap (providers reject ~5 MB+). */
const IMAGE_MAX_SIDE = 2000;
const IMAGE_MAX_BYTES = 3_500_000;

/** pi settings images.blockImages / images.autoResize (agent-dir settings.json). */
function imageSettings(): { block: boolean; resize: boolean } {
	const im = (piSettings().images ?? {}) as { blockImages?: boolean; autoResize?: boolean };
	return { block: im.blockImages === true, resize: im.autoResize !== false };
}

async function imageResult(path: string, buf: Buffer, mime: string) {
	let data = buf;
	let type = mime;
	let note = "";
	const im = imageSettings();
	if (im.block) return text(`[image ${mime}, ${buf.length} bytes: not sent (images.blockImages is on)]`);
	if (im.resize && (buf.length > IMAGE_MAX_BYTES || (mime !== "image/gif" && pngSide(buf) > IMAGE_MAX_SIDE))) {
		// Downscale with the OS tool (sips on macOS, ImageMagick elsewhere) into a temp JPEG.
		const out = join(tmpdir(), `ta-img-${process.pid}-${Date.now()}.jpg`);
		const cmd =
			process.platform === "darwin"
				? ["sips", ["-Z", String(IMAGE_MAX_SIDE), "-s", "format", "jpeg", path, "--out", out]]
				: ["convert", [path, "-resize", `${IMAGE_MAX_SIDE}x${IMAGE_MAX_SIDE}>`, "-quality", "85", out]];
		try {
			execFileSync(cmd[0] as string, cmd[1] as string[], { stdio: "ignore", timeout: 30_000 });
			data = await readFile(out);
			type = "image/jpeg";
			note = ` (downscaled to fit ${IMAGE_MAX_SIDE}px)`;
		} catch {
			/* no resizer: send as is if small enough */
		} finally {
			rmSync(out, { force: true });
		}
	}
	if (data.length > IMAGE_MAX_BYTES) return text(`[image ${type}, ${buf.length} bytes: too large to attach and could not be downscaled]`);
	return {
		content: [
			{ type: "text" as const, text: `Read image file [${type}]${note}` },
			{ type: "image" as const, data: data.toString("base64"), mimeType: type },
		],
		details: {},
	};
}

/** Longest side of a PNG (0 if unknown; JPEG/WebP rely on the byte cap). */
function pngSide(b: Buffer): number {
	if (b[0] !== 0x89 || b.length < 24) return 0;
	return Math.max(b.readUInt32BE(16), b.readUInt32BE(20));
}

/** What bash commands see of the agent (TA_CURRENT_SESSION_ID, … and the older PI_*) and the shell settings. */
export interface ShellContext {
	vars?: () => Record<string, string | undefined>;
	/** pi shellPath (a bash-compatible shell; default bash). */
	shell?: string;
	/** pi shellCommandPrefix: run before every command. */
	prefix?: string;
	/** pi's BashToolOptions.spawnHook: adjust command, cwd or env before each command runs. */
	spawnHook?: (c: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { command: string; cwd: string; env: NodeJS.ProcessEnv };
	/** pi's BashOperations: run commands somewhere else (an SSH host, a container). */
	bashOps?: { exec: (command: string, cwd: string, o: { onData: (d: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ exitCode: number | null }> };
	/** pi's ReadOperations / WriteOperations / EditOperations: file access somewhere else. */
	fileOps?: {
		readFile?: (p: string) => Promise<Buffer>;
		writeFile?: (p: string, content: string) => Promise<void>;
		mkdir?: (dir: string) => Promise<void>;
		access?: (p: string) => Promise<void>;
	};
}

const PS_UTF8 = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
// Windows PowerShell 5.1 turns redirected native stderr into error records and sets $? false, so
// `git push 2>&1 | Select-Object -Last 3` would exit 1 although git exited 0 (pi #8842).
const PS51_EXIT_SUFFIX = '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';

/** pwsh on PATH, PowerShell 7's default path, powershell on PATH, then the system one (pi's order). */
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const onPath = (name: string) => {
		try {
			return execFileSync("where", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/)[0]?.trim() || undefined;
		} catch {
			return undefined;
		}
	};
	const pf = env.ProgramFiles ?? "C:\\Program Files";
	const sys = env.SystemRoot ?? "C:\\Windows";
	const fixed = [join(pf, "PowerShell", "7", "pwsh.exe"), join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")];
	return onPath("pwsh.exe") ?? (existsSync(fixed[0]) ? fixed[0] : undefined) ?? onPath("powershell.exe") ?? (existsSync(fixed[1]) ? fixed[1] : undefined);
}

export function makeTools(cwd: string, sh: ShellContext = {}): AgentTool<any>[] {
	const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));

	// bash: `bash -lc` (pi's shellPath / shellCommandPrefix). powershell (Windows, opt-in, as pi's):
	// pwsh, else Windows PowerShell, with UTF-8 output and PowerShell 5.1's native-stderr exit fix.
	const bashRunner = (command: string): [string, string[]] => [sh.shell || "bash", ["-lc", sh.prefix ? `${sh.prefix}\n${command}` : command]];
	const shellTool = (runner: (command: string) => [string, string[]]): AgentTool<any> => ({
		name: "bash",
		label: "bash",
		description: "Run a shell command in the working directory. Returns combined stdout/stderr and the exit code. For searches, stay inside the project (the working directory or the paths you need): grep -r over a home directory or a session store takes minutes and gets killed; add head and narrow paths.",
		parameters: obj({
			command: str({ description: "Command to run with bash -lc" }),
			timeout: opt(int({ description: "Seconds before the command is killed (default 120)" })),
		}),
		executionMode: "sequential",
		execute: (_id, params, signal, onUpdate) =>
			new Promise((done, fail) => {
				if (signal?.aborted) return fail(new DOMException("aborted", "AbortError"));
				// Own process group (detached), so abort/timeout can kill the whole
				// tree. Killing only bash left `cmd &` / pipeline children holding
				// stdout open: "close" never fired and Esc could not stop the tool.
				const vars = sh.vars?.() ?? {};
				const env = toolEnv(process.env);
				for (const [k, v] of Object.entries(vars)) if (v === undefined) delete env[k];
				else env[k] = v;
				// pi's spawnHook may rewrite the command, folder or environment.
				const spawned = sh.spawnHook ? sh.spawnHook({ command: params.command, cwd, env }) : { command: params.command, cwd, env };
				// pi's BashOperations: somebody else runs it (an SSH host, a container).
				if (sh.bashOps) {
					let got = "";
					const ac = new AbortController();
					signal?.addEventListener("abort", () => ac.abort(), { once: true });
					sh.bashOps
						.exec(spawned.command, spawned.cwd, { onData: (d) => ((got += d.toString()), onUpdate?.(text(got.slice(-4000)) as never)), signal: ac.signal, timeout: params.timeout ?? 120, env: spawned.env })
						.then(({ exitCode }) => done({ ...text(`${clip(got) || "(no output)"}\n[exit ${exitCode ?? "?"}]`), details: { output: got, exit_code: exitCode }, isError: exitCode !== 0 } as never))
						.catch((e) => (signal?.aborted ? fail(new DOMException("aborted", "AbortError")) : fail(e)));
					return;
				}
				const [shellCmd, shellArgs] = runner(spawned.command);
				const child = spawn(shellCmd, shellArgs, {
					cwd: spawned.cwd,
					env: spawned.env,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});
				let out = "";
				let settled = false;
				let killedBy: string | undefined;
				// Live output for the UI (tool_execution_update), at most every 250ms.
				// The model still gets only the final result.
				const started = Date.now();
				let lastUpdate = 0;
				let pending: NodeJS.Timeout | undefined;
				const push = () => {
					pending = undefined;
					lastUpdate = Date.now();
					if (!settled) onUpdate?.(text(out.slice(-4000)) as never);
				};
				const onData = (d: Buffer) => {
					out += d;
					if (!onUpdate || pending) return;
					const wait = Math.max(0, 250 - (Date.now() - lastUpdate));
					pending = setTimeout(push, wait);
				};
				child.stdout.on("data", onData);
				child.stderr.on("data", onData);
				const killTree = (sig: NodeJS.Signals) => {
					try {
						if (process.platform === "win32" || !child.pid) child.kill(sig);
						else process.kill(-child.pid, sig);
					} catch {
						/* already gone */
					}
				};
				const ms = (params.timeout ?? 120) * 1000;
				const timer = setTimeout(() => {
					killedBy = "timeout";
					killTree("SIGKILL");
				}, ms);
				const finish = (code: number | null, sig: NodeJS.Signals | null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (pending) clearTimeout(pending);
					signal?.removeEventListener("abort", onAbort);
					child.stdout.destroy();
					child.stderr.destroy();
					if (killedBy === "abort") return fail(new DOMException("aborted", "AbortError"));
					const status = killedBy === "timeout" ? `killed (timeout ${ms / 1000}s)` : sig ? `killed (${sig})` : `exit ${code}`;
					// Non-zero exit / signal = tool error (pi does the same): the UI
					// draws it red; the model sees the identical text either way.
					// details: what codemode scripts get from tools.bash() (the structured bash result).
					done({ ...text(`${clip(out) || "(no output)"}\n[${status}]`), details: { output: out.length > 1 << 20 ? `${out.slice(0, 1 << 19)}\n…\n${out.slice(-(1 << 19))}` : out, truncated: out.length > 1 << 20, exit_code: killedBy || sig ? null : code, wall_time_seconds: (Date.now() - started) / 1000 }, isError: code !== 0 || !!sig || !!killedBy } as never);
				};
				const onAbort = () => {
					killedBy = "abort";
					killTree("SIGTERM");
					setTimeout(() => killTree("SIGKILL"), 1000).unref();
					// Don't wait on pipes a surviving grandchild may hold.
					setTimeout(() => finish(null, "SIGTERM"), 1500).unref();
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				child.on("error", (e) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					fail(e);
				});
				// "close" waits for every holder of stdout to exit; "exit" is bash
				// itself. After bash exits, give the pipes a moment to drain, then
				// finish even if a background child still holds them.
				child.on("close", (code, sig) => finish(code, sig));
				child.on("exit", (code, sig) => {
					setTimeout(() => finish(code, sig), 200).unref();
				});
			}),
	});
	const bash = shellTool(bashRunner);

	const read: AgentTool<any> = {
		name: "read",
		label: "read",
		description: "Read a text file (optional 1-based line offset and limit), or an image (png, jpg, gif, webp), which is attached so you can see it.",
		parameters: obj({
			path: str({ description: "File path" }),
			offset: opt(int({ description: "First line (1-based)" })),
			limit: opt(int({ description: "Number of lines" })),
		}),
		execute: async (_id, params) => {
			const buf = await (sh.fileOps?.readFile ?? ((p: string) => readFile(p)))(abs(params.path));
			// Images go to the model as an image block (pi does the same); other
			// binary files are refused instead of dumped as mojibake.
			const mime = imageMime(buf);
			if (mime) return await imageResult(abs(params.path), buf, mime);
			if (buf.subarray(0, 8000).includes(0)) return text(`[binary file, ${buf.length} bytes - not shown. Use bash (file, xxd, strings) to inspect it.]`);
			return text(readWindow(buf.toString("utf8"), params.offset, params.limit));
		},
	};

	const edit: AgentTool<any> = {
		name: "edit",
		label: "edit",
		description:
			"Edit a file by exact text replacement. Several disjoint changes to one file go in one call (edits[]). Each old_text must match exactly once in the original file and not overlap another; merge nearby changes into one edit.",
		parameters: obj({
			path: str({ description: "File path" }),
			edits: opt(arr(obj({ old_text: str({ description: "Exact text, unique in the file" }), new_text: str({ description: "Replacement" }) }), { description: "One or more replacements" })),
			old_text: opt(str({ description: "Single replacement: exact text, unique in the file" })),
			new_text: opt(str({ description: "Single replacement: new text" })),
		}),
		executionMode: "sequential",
		execute: async (_id, params) => {
			const p = abs(params.path);
			const src = sh.fileOps?.readFile ? (await sh.fileOps.readFile(p)).toString("utf8") : await readFile(p, "utf8");
			const out = applyEdits(src, editList(params), params.path);
			await (sh.fileOps?.writeFile ?? ((f: string, c: string) => writeFile(f, c)))(p, out);
			const n = editList(params).length;
			return text(`edited ${params.path}${n > 1 ? ` (${n} changes)` : ""}`);
		},
	};

	const write: AgentTool<any> = {
		name: "write",
		label: "write",
		description: "Create or overwrite a file with the given content.",
		parameters: obj({
			path: str({ description: "File path" }),
			content: str({ description: "Full file content" }),
}),
		executionMode: "sequential",
		execute: async (_id, params) => {
			const p = abs(params.path);
			await (sh.fileOps?.mkdir ?? ((d: string) => mkdir(d, { recursive: true }).then(() => undefined)))(dirname(p));
			await (sh.fileOps?.writeFile ?? ((f: string, c: string) => writeFile(f, c)))(p, params.content);
			return text(`wrote ${params.path} (${params.content.length} chars)`);
		},
	};

	const tools: AgentTool<any>[] = [bash, read, edit, write];
	if (process.platform === "win32") {
		const ps = powershellPath();
		if (ps) {
			const psRunner = (command: string): [string, string[]] => {
				const fix = ps.toLowerCase().endsWith("powershell.exe") && !command.endsWith("`") ? PS51_EXIT_SUFFIX : "";
				return [ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${PS_UTF8}${command}${fix}`]];
			};
			tools.push({
				...shellTool(psRunner),
				name: "powershell",
				label: "powershell",
				description: "Run a PowerShell command in the working directory. Returns combined output and the exit code.",
				parameters: obj({
					command: str({ description: "PowerShell command to run" }),
					timeout: opt(int({ description: "Seconds before the command is killed (default 120)" })),
				}),
			});
		}
	}
	return tools;
}
