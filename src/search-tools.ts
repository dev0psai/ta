// pi's read-only search tools: ls, find, grep. Same names and parameters as pi's, so prompts,
// defaultTools and extensions carry over. Off by default (the model uses bash); on with
// --tools ls,find,grep or settings defaultTools. find and grep use ripgrep when it is on PATH
// (.gitignore-aware, as in pi; pi downloads it, ta falls back to a plain walk).
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const LS_LIMIT = 500;
const FIND_LIMIT = 1000;
const FIND_MAX_BYTES = 50_000;
const GREP_LIMIT = 100;
const GREP_MAX_BYTES = 25_000;
const GREP_MAX_LINE = 500;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
const SKIP = new Set([".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", ".DS_Store"]);
/** The same skips for ripgrep (it reads .gitignore itself; these are skipped even without one). */
const SKIP_GLOBS = [...SKIP].flatMap((n) => ["--glob", `!**/${n}/**`, "--glob", `!${n}`]);

let cachedRg: { path?: string } | undefined;
/** ripgrep on PATH (TA_NO_RG=1: never, for tests of the fallback). */
function rgPath(): string | undefined {
	if (process.env.TA_NO_RG === "1") return undefined;
	if (cachedRg) return cachedRg.path;
	try {
		const out = execFileSync(process.platform === "win32" ? "where" : "which", ["rg"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		cachedRg = { path: out.trim().split(/\r?\n/)[0] || undefined };
	} catch {
		cachedRg = {};
	}
	return cachedRg.path;
}

/** One .gitignore's rules, as regexes on a slash-separated path relative to the ignore file's folder. */
function parseGitignore(file: string): Array<{ re: RegExp; neg: boolean; dirOnly: boolean }> {
	let src: string;
	try {
		src = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	return src
		.split("\n")
		.map((l) => l.replace(/\r$/, ""))
		.filter((l) => l.trim() && !l.startsWith("#"))
		.map((l) => {
			const neg = l.startsWith("!");
			const p = l.replace(/^!/, "");
			const dirOnly = p.endsWith("/");
			const anchored = p.includes("/") && !dirOnly ? !p.startsWith("/") : p.startsWith("/");
			let g = p.replace(/^\//, "").replace(/\/$/, "");
			let re = "";
			for (let i = 0; i < g.length; i++) {
				const c = g[i];
				if (c === "*") re += g[i + 1] === "*" ? (g[i + 2] === "/" ? "(?:.*/)?" : ".*") : "[^/]*";
				else if (c === "?") re += "[^/]";
				else re += c.replace(/[.+^$()|{}|\\]/g, "\\$&");
				if (c === "*" && g[i + 1] === "*" && g[i + 2] === "/") i += 2;
				else if (c === "*" && g[i + 1] === "*") i += 1;
			}
			return { re: new RegExp(anchored ? `^${re}(?:/|$)` : `(?:^|/)${re}(?:/|$)`), neg, dirOnly };
		});
}

/** Files (not directories) under dir, honouring .gitignore files found on the way; relative posix paths. */
export function walkFiles(dir: string, signal?: AbortSignal, limit = FIND_LIMIT + 1): string[] {
	const out: string[] = [];
	const ignores: Array<{ base: string; rules: ReturnType<typeof parseGitignore> }> = [];
	const ignored = (rel: string, isDir: boolean) => {
		for (const { base, rules } of ignores) {
			const r = base ? rel.slice(base.length + 1) : rel;
			if (!r || (base && !rel.startsWith(base + "/"))) continue;
			for (let i = rules.length - 1; i >= 0; i--) {
				const rule = rules[i];
				if ((rule.dirOnly && !isDir) || !rule.re.test(isDir ? r : r)) continue;
				return !rule.neg;
			}
		}
		return false;
	};
	const rec = (d: string, relBase: string, depth: number) => {
		if (signal?.aborted || depth > 40 || out.length >= limit) return;
		if (existsSync(join(d, ".gitignore"))) ignores.push({ base: relBase, rules: parseGitignore(join(d, ".gitignore")) });
		let entries;
		try {
			entries = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (out.length >= limit || signal?.aborted) return;
			if (SKIP.has(e.name)) continue;
			const rel = relBase ? `${relBase}/${e.name}` : e.name;
			const isDir = e.isDirectory();
			if (ignored(rel, isDir)) continue;
			if (isDir) {
				if (!e.isSymbolicLink()) rec(join(d, e.name), rel, depth + 1);
			} else out.push(rel);
		}
	};
	rec(dir, "", 0);
	return out;
}

/**
 * Glob to RegExp: '*' any chars but '/', '**' any path, '?' one char, '[abc]' a class, '{a,b}'
 * alternatives, a leading '!' negates. Without '/', the pattern matches the file name at any depth.
 */
export function globMatcher(glob: string): (rel: string) => boolean {
	const neg = glob.startsWith("!");
	const g = glob.replace(/^!/, "").replace(/^(\.\/)+/, "");
	const byName = !g.includes("/");
	const re = globToRegExp(g);
	return (rel) => re.test(byName ? rel.split("/").pop()! : rel) !== neg;
}

function globToRegExp(g: string): RegExp {
	const esc = (c: string) => c.replace(/[.+^$()|{}|\\]/g, "\\$&");
	const one = (s: string): string => {
		let re = "";
		for (let i = 0; i < s.length; i++) {
			const c = s[i];
			if (c === "*") {
				if (s[i + 1] === "*") {
					if (s[i + 2] === "/") {
						re += "(?:.*/)?";
						i += 2;
					} else {
						re += ".*";
						i += 1;
					}
				} else re += "[^/]*";
			} else if (c === "?") re += "[^/]";
			else if (c === "[") {
				const j = s.indexOf("]", i + 1);
				if (j < 0) re += esc(c);
				else {
					re += s.slice(i, j + 1).replace(/(^|\[)!\//, "$1^");
					i = j;
				}
			} else re += esc(c);
		}
		return re;
	};
	// {a,b} alternatives (one level, as in most glob libraries).
	const m = /\{([^{}]+)\}/.exec(g);
	const body = m ? `(?:${m[1].split(",").map(one).join("|")})` : one(g);
	const rest = m ? g.replace(/\{[^{}]+\}/, "\u0000") : g;
	const full = m ? one(rest.slice(0, rest.indexOf("\u0000"))) + body + one(rest.slice(rest.indexOf("\u0000") + 1)) : body;
	return new RegExp(`^${full}$`);
}

/** pi's LsOperations / FindOperations: list or find files somewhere else (a VM, an SSH host). */
export interface SearchOps {
	ls?: { exists: (p: string) => Promise<boolean> | boolean; stat: (p: string) => Promise<{ isDirectory: () => boolean }> | { isDirectory: () => boolean }; readdir: (p: string) => Promise<string[]> | string[] };
	find?: { exists: (p: string) => Promise<boolean> | boolean; glob: (pattern: string, cwd: string, o: { ignore: string[]; limit: number }) => Promise<string[]> | string[] };
}

export function makeSearchTools(cwd: string, ops: SearchOps = {}): AgentTool<any>[] {
	const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));

	const ls: AgentTool<any> = {
		name: "ls",
		label: "ls",
		description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${LS_LIMIT} entries.`,
		parameters: obj({
			path: opt(str({ description: "Directory to list (default: current directory)" })),
			limit: opt(int({ description: `Maximum number of entries to return (default ${LS_LIMIT})` })),
		}),
		execute: async (_id, params) => {
			const dir = abs(params.path ?? ".");
			const limit0 = Math.max(1, Math.floor(params.limit ?? LS_LIMIT));
			if (ops.ls) {
				if (!(await ops.ls.exists(dir))) return text(`Error: path not found: ${params.path ?? "."}`);
				const names = [...(await ops.ls.readdir(dir))].sort();
				const shown: string[] = [];
				for (const n of names.slice(0, limit0)) shown.push((await ops.ls.stat(join(dir, n))).isDirectory() ? `${n}/` : n);
				if (!names.length) return text("(empty directory)");
				return text(shown.join("\n") + (names.length > limit0 ? `\n... (${names.length - limit0} more; limit ${limit0} reached)` : ""));
			}
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return text(`Error: path not found: ${params.path ?? "."}`);
			}
			const names = entries.sort((a, b) => (a.name < b.name ? -1 : 1)).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
			const limit = Math.max(1, Math.floor(params.limit ?? LS_LIMIT));
			if (!names.length) return text("(empty directory)");
			return text(names.slice(0, limit).join("\n") + (names.length > limit ? `\n... (${names.length - limit} more; limit ${limit} reached)` : ""));
		},
	};

	const find: AgentTool<any> = {
		name: "find",
		label: "find",
		description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${FIND_LIMIT} results or ${FIND_MAX_BYTES / 1000}KB (whichever is hit first).`,
		parameters: obj({
			pattern: str({ description: "Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth" }),
			path: opt(str({ description: "Directory to search in (default: current directory)" })),
			limit: opt(int({ description: `Maximum number of results (default ${FIND_LIMIT})` })),
		}),
		execute: async (_id, params, signal) => {
			const dir = abs(params.path ?? ".");
			const limit = Math.max(1, Math.floor(params.limit ?? FIND_LIMIT));
			if (ops.find) {
				if (!(await ops.find.exists(dir))) return text(`Error: path not found: ${params.path ?? "."}`);
				const found = await ops.find.glob(params.pattern, dir, { ignore: ["**/node_modules/**", "**/.git/**"], limit });
				return text(found.slice(0, limit).join("\n") + (found.length > limit ? "\n... (limit reached; narrow the pattern or path)" : "") || "No files found");
			}
			if (!existsSync(dir)) return text(`Error: path not found: ${params.path ?? "."}`);
			const match = globMatcher(params.pattern);
			let files: string[] = [];
			const rg = rgPath();
			if (rg) {
				try {
					const { stdout } = await execFileAsync(rg, ["--files", "--hidden", "--no-config", "--no-require-git", ...SKIP_GLOBS, "--sort", "path", "--"], { cwd: dir, maxBuffer: 64 << 20, signal });
					files = stdout.split("\n").filter(Boolean);
				} catch (e) {
					if ((e as Error).name !== "AbortError" && (e as { code?: number }).code !== 1) throw e;
				}
			} else files = walkFiles(dir, signal, limit + 1);
			const hits: string[] = [];
			let bytes = 0;
			for (const f of files) {
				const rel = f.split(sep).join("/").replace(/^\.\//, "");
				if (!match(rel)) continue;
				if (hits.length >= limit || bytes + rel.length + 1 > FIND_MAX_BYTES) return text([...hits, `... (limit reached; narrow the pattern or path)`].join("\n"));
				hits.push(rel);
				bytes += rel.length + 1;
			}
			return text(hits.join("\n") || "No files found");
		},
	};

	const grep: AgentTool<any> = {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${GREP_LIMIT} matches or ${GREP_MAX_BYTES / 1000}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE} chars.`,
		parameters: obj({
			pattern: str({ description: "Search pattern (regex or literal string)" }),
			path: opt(str({ description: "Directory or file to search (default: current directory)" })),
			glob: opt(str({ description: "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth" })),
			ignoreCase: opt(bool({ description: "Case-insensitive (default false)" })),
			literal: opt(bool({ description: "Treat pattern as literal string instead of regex (default false)" })),
			context: opt(int({ description: "Number of lines to show before and after each match (default 0)" })),
			limit: opt(int({ description: `Maximum number of matches to return (default ${GREP_LIMIT})` })),
		}),
		execute: async (_id, params, signal) => {
			const target = abs(params.path ?? ".");
			if (!existsSync(target)) return text(`Error: path not found: ${params.path ?? "."}`);
			let re: RegExp;
			try {
				re = new RegExp(params.literal ? params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : params.pattern, params.ignoreCase ? "i" : "");
			} catch (e) {
				return text(`Error: invalid pattern: ${(e as Error).message}`);
			}
			const limit = Math.max(1, Math.floor(params.limit ?? GREP_LIMIT));
			const context = Math.max(0, Math.floor(params.context ?? 0));
			const isDir = statSync(target).isDirectory();
			const match = params.glob ? globMatcher(params.glob) : undefined;
			const rg = rgPath();
			const lines: string[] = [];
			let bytes = 0;
			let matches = 0;
			const push = (s: string) => {
				lines.push(s.length > GREP_MAX_LINE ? `${s.slice(0, GREP_MAX_LINE)}…` : s);
				bytes += s.length + 1;
			};
			// ripgrep --json: path, line number, the line, and context (before/after) events.
			if (rg) {
				const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden", "--no-require-git", "--no-messages", ...SKIP_GLOBS, "--sort", "path"];
				if (params.ignoreCase) args.push("--ignore-case");
				if (params.literal) args.push("--fixed-strings");
				if (match) args.push("--glob", params.glob);
				if (context) args.push("--context", String(context));
				args.push("--", params.pattern, isDir ? "." : target);
				try {
					const { stdout } = await execFileAsync(rg, args, { cwd: isDir ? target : dirname(target), maxBuffer: 64 << 20, signal });
					for (const l of stdout.split("\n")) {
						if (!l) continue;
						let ev;
						try {
							ev = JSON.parse(l);
						} catch {
							continue;
						}
						if (ev.type !== "match" && ev.type !== "context") continue;
						const d = ev.data;
						const rel = isDir ? d.path.text.split(sep).join("/").replace(/^\.\//, "") : d.path.text.split(sep).join("/").split("/").pop();
						const tag = ev.type === "context" ? `${rel}-${d.line_number}-` : `${rel}:${d.line_number}:`;
						if (ev.type === "match" && ++matches > limit) return text([...lines, `... (limit ${limit} reached; narrow the pattern, path or glob)`].join("\n"));
						push(`${tag}${d.lines.text.replace(/\r?\n$/, "")}`);
						if (bytes > GREP_MAX_BYTES) return text([...lines, "... (output limit reached; narrow the pattern, path or glob)"].join("\n"));
					}
				} catch (e) {
					if ((e as Error).name !== "AbortError" && (e as { code?: number }).code !== 1) throw e;
				}
				return text(lines.join("\n") || "No matches found");
			}
			// No ripgrep: walk and read files (text files only, up to 2 MB each).
			const files = isDir ? walkFiles(target, signal, 200_000) : [params.path ?? "."];
			for (const f of files) {
				if (signal?.aborted) break;
				const rel = f.split(sep).join("/");
				if (match && !match(rel)) continue;
				const full = isDir ? join(target, rel) : target;
				let st;
				try {
					st = statSync(full);
				} catch {
					continue;
				}
				if (st.size > 2_000_000) continue;
				let buf;
				try {
					buf = readFileSync(full);
				} catch {
					continue;
				}
				if (buf.subarray(0, 8000).includes(0)) continue; // binary
				const rows = buf.toString("utf8").split("\n");
				const last = new Set<number>();
				for (let i = 0; i < rows.length; i++) {
					if (!re.test(rows[i])) continue;
					for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) last.add(k);
					if (++matches > limit) return text([...lines, `... (limit ${limit} reached; narrow the pattern, path or glob)`].join("\n"));
				}
				for (const k of [...last].sort((a, b) => a - b)) {
					const hit = re.test(rows[k]);
					push(`${rel}${hit ? ":" : "-"}${k + 1}${hit ? ":" : "-"}${rows[k].replace(/\r$/, "")}`);
					if (bytes > GREP_MAX_BYTES) return text([...lines, "... (output limit reached; narrow the pattern, path or glob)"].join("\n"));
				}
			}
			return text(lines.join("\n") || "No matches found");
		},
	};

	return [ls, find, grep];
}

function execFileAsync(cmd: string, args: string[], o: { cwd?: string; maxBuffer?: number; signal?: AbortSignal }): Promise<{ stdout: string }> {
	return new Promise((done, fail) => {
		execFile(cmd, args, { cwd: o.cwd, encoding: "utf8", maxBuffer: o.maxBuffer, signal: o.signal }, (err, stdout) => (err ? fail(Object.assign(err, { code: (err as { code?: number }).code })) : done({ stdout })));
	});
}
