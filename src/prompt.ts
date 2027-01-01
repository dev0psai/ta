// System prompt: short on purpose. Context files (AGENTS.md) are appended,
// the way pi and Freehand load them.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { type Skill, skillsBlock } from "./skills.ts";
import { dataDir, defaultConfigDir, projectDirs } from "./naming.ts";

const BASE_V1 = `You are ta, a coding assistant working in a terminal on the user's machine.
Tools: bash (run commands), read (read files), edit (exact unique replacement), write (create/overwrite files),
plus any listed below (web_search/web_fetch for current facts, hindsight_* for long-term memory).
Work directly: inspect with bash/read, change files with edit/write, verify by running tests or the program.
Prefer edit over write for existing files. Keep tool output small (head, grep, wc). Do not invent results:
if you did not run or read something, say so. Be concise in the final answer.`;

/**
 * v2: editing and web rules + honesty rules, no tool list
 * (the tool schemas already carry names and descriptions).
 */
const BASE_V2 = `You are ta, a coding agent in the user's terminal. Inspect, change and verify; do not guess.
- Be economical with tool calls: look at several small related files in one bash command (e.g. cat a.py b.py) instead of one call each; use read for single or large files (offset/limit). Keep command output small (head, grep, wc -l).
- Do not re-read a file you just read or wrote; edit from what you saw.
- Change existing files with edit: each old_text must match exactly once; keep it short. Put all changes to one file in one edit call (edits[]). Use write only for new files or full rewrites.
- After changing code, run the tests or the program. Never edit tests to make them pass unless asked.
- Facts that change (versions, prices, releases, APIs): use web_search, then web_fetch on the best result. Never answer those from memory.
- Never print secrets (keys, tokens, passwords) in commands or answers.
- If you did not run or read something, say so. Keep measured results and assumptions apart.
- Final answer: short, with file paths and what was verified.`;

/**
 * v3 (default in 0.8.26; TA_PROMPT=v3 or v2 for older ones): v2, plus "verify once, then stop" and "fix what blocks
 * the task" (benchmark rig4: ta made extra check scripts after tests passed, and once left a bug
 * it had found in code the task touched).
 */
const BASE_V3 = BASE_V2.replace(
	"- After changing code, run the tests or the program. Never edit tests to make them pass unless asked.",
	"- After changing code, run the tests or the program once. If they pass and cover the change, stop: no extra ad-hoc check scripts.\n- If you find a real bug in code your task touches or depends on, fix it and say so; do not leave it as a note. Never edit tests to make them pass unless asked.",
);

/**
 * v4 (default 0.8.27 - 0.9.36): v3 plus verification scope (session mining: ta said "fixed" after
 * sandbox tests while the user's running program still had the old code) and a search-scope hint
 * (timeouts from grep -r over huge trees).
 */
const BASE_V4 = BASE_V3.replace(
	"- If you did not run or read something, say so.",
	"- Say \"fixed\" only for what you checked where the user will see it. If a running program (server, daemon, open UI, installed copy) must be restarted, reloaded or redeployed to pick up the change, either do that and check it, or say plainly that the fix is not live yet and what to run.\n- Before finishing, if you noticed a bug in code the task uses or changes (even one no test covers yet), fix it and add a test; mention it instead only if fixing it would change behaviour the user relies on.\n- Keep searches narrow: limit find/grep to the likely directories and add head; avoid scanning large trees (home, session stores, node_modules).\n- Follow the code's existing style, patterns and libraries; check a library is already used before adding it.\n- If the project has lint or typecheck commands, run them after changes too.\n- Never commit, push or tag unless asked.\n- If you did not run or read something, say so.",
);

/**
 * v5 (default since 0.9.37; TA_PROMPT=v4 for the previous one): v4 without the two rules that made ta write a new test for every
 * fix ("cover the change", "fix it and add a test"). In rig4's your-repo tasks that cost 8-13 extra
 * requests per UI fix (write a test, prove it fails without the fix) where pi and opencode ran the
 * suite and stopped. It still verifies: run the tests or the program; a test only when asked or when
 * the project clearly expects one with each fix. rig4, 9 tasks x 2 runs each: 18/18 passed with both,
 * 107k input tokens per run instead of 149k.
 */
const BASE_V5 = BASE_V4.replace(
	"- After changing code, run the tests or the program once. If they pass and cover the change, stop: no extra ad-hoc check scripts.",
	"- After changing code, run the tests or the program once; if they pass, stop: no extra ad-hoc check scripts. Add a test only if asked, or if the project adds one with each fix.",
).replace("fix it and add a test; mention it instead", "fix it; mention it instead");

export type PromptStyle = "v1" | "v2" | "v3" | "v4" | "v5";

/** Per-directory rules files, in order: the first one found in a directory wins. */
const CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

/**
 * Every rules file:
 *  1. pi's global file in the agent dir (AGENTS.override.md > AGENTS.md > CLAUDE.md),
 *  2. ~/.config/ta/AGENTS.md (TA_AGENTS_MD overrides the path),
 *  3. APPEND_SYSTEM.md: <cwd>/.pi/APPEND_SYSTEM.md, else the agent dir's (pi's precedence),
 *  4. one file per directory from the filesystem root down to cwd.
 * The same file is never loaded twice (real path; macOS AGENTS.md == AGENTS.MD).
 */
export function contextFiles(cwd: string, agentDir = dataDir(), env: NodeJS.ProcessEnv = process.env): Array<{ path: string; text: string }> {
	const out: Array<{ path: string; text: string }> = [];
	const seen = new Set<string>();
	const add = (p: string): boolean => {
		try {
			if (!existsSync(p) || !statSync(p).isFile()) return false;
			const key = realpathSync.native(p);
			if (seen.has(key)) return true;
			seen.add(key);
			const text = readFileSync(p, "utf8").replace(/^\uFEFF/, "");
			if (text.trim()) out.push({ path: p, text });
			return true;
		} catch {
			return false; // unreadable: skip, as pi does
		}
	};
	const takeDir = (dir: string) => {
		for (const name of CANDIDATES) if (add(join(dir, name))) return;
	};
	takeDir(agentDir);
	add(env.TA_AGENTS_MD || join(env.TA_CONFIG_DIR || defaultConfigDir(), "AGENTS.md"));
	if (!projectDirs(cwd).some((d) => add(join(d, "APPEND_SYSTEM.md")))) add(join(agentDir, "APPEND_SYSTEM.md"));
	const chain: string[] = [];
	for (let d = cwd; ; d = dirname(d)) {
		chain.push(d);
		if (d === parse(d).root) break;
	}
	for (const d of chain.reverse()) takeDir(d);
	return out;
}

/**
 * pi's SYSTEM.md: replaces the base prompt (rules files and skills still follow).
 * The project's .pi/SYSTEM.md (trusted projects only) wins over the agent dir's.
 */
export function systemMdBase(cwd: string, agentDir: string, trusted: boolean): string | undefined {
	for (const p of [...(trusted ? projectDirs(cwd).map((d) => join(d, "SYSTEM.md")) : []), join(agentDir, "SYSTEM.md")]) {
		try {
			if (existsSync(p) && statSync(p).isFile()) {
				const t = readFileSync(p, "utf8").replace(/^\uFEFF/, "").trim();
				if (t) return t;
			}
		} catch {}
	}
	return undefined;
}

/** The rules block as it appears in the system prompt. */
export function contextBlock(files: Array<{ path: string; text: string }>): string {
	return files.map((f) => `<context_file path="${f.path}">\n${f.text.trim()}\n</context_file>`).join("\n\n");
}

/**
 * For a resumed session: the rules files whose current text is not in the
 * session's system prompt (new or edited since the session started).
 */
export function staleContextFiles(files: Array<{ path: string; text: string }>, sessionPrompt: string): Array<{ path: string; text: string }> {
	const norm = (s: string) => s.replace(/\s+/g, " ").trim();
	const have = norm(sessionPrompt);
	return files.filter((f) => !have.includes(norm(f.text)));
}

export function systemPrompt(cwd: string, files = contextFiles(cwd), skills: Skill[] = [], style: PromptStyle = "v3", model?: string, base?: string): string {
	const parts = [
		// pi --system-prompt: replaces the base prompt; context files and skills still follow.
		base ?? (style === "v1" ? BASE_V1 : style === "v5" ? BASE_V5 : style === "v4" ? BASE_V4 : style === "v3" ? BASE_V3 : BASE_V2),
		// A model ref without a provider is a LiteLLM router alias ("main"); "anthropic/…" etc. are direct.
		`${model ? `Model: ${model}${model.includes("/") ? "" : " (LiteLLM router)"}\n` : ""}Working directory: ${cwd}\nDate: ${new Date().toISOString().slice(0, 10)}`,
	];
	if (files.length) parts.push(contextBlock(files));
	const sk = skillsBlock(skills);
	if (sk) parts.push(sk);
	return parts.join("\n\n");
}
