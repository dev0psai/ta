// Agent Skills, discovered where pi finds them, advertised the way pi does:
// name + description + path in the system prompt; the model reads SKILL.md
// when a task matches. `/skill:name [args]` forces one.
// Locations: ~/.pi/agent/skills, ~/.agents/skills, skills inside pi packages
// (~/.pi/agent/npm/node_modules/*/skills), and project .pi/skills and
// .agents/skills from cwd up to the repository root.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { dataDir } from "./naming.ts";

export interface Skill {
	name: string;
	description: string;
	path: string; // SKILL.md
	modelInvocable: boolean;
}

/** Frontmatter fields we use. Values may be quoted ('' escapes '). */
export function parseFrontmatter(text: string): Record<string, string> {
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!m) return {};
	const out: Record<string, string> = {};
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
		if (!kv) continue;
		let v = kv[2].trim();
		if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/''/g, "'");
		else if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"');
		out[kv[1]] = v;
	}
	return out;
}

function walk(dir: string, depth: number, out: string[]): void {
	if (depth < 0 || !existsSync(dir)) return;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	if (entries.includes("SKILL.md")) {
		out.push(join(dir, "SKILL.md"));
		return;
	}
	for (const e of entries) {
		if (e.startsWith(".") || e === "node_modules") continue;
		const p = join(dir, e);
		try {
			if (statSync(p).isDirectory()) walk(p, depth - 1, out);
		} catch {}
	}
}

export function skillRoots(cwd: string, agentDir = dataDir()): string[] {
	const roots: string[] = [];
	// Project first (pi: project resources win on name collisions).
	for (let d = cwd; ; d = dirname(d)) {
		roots.push(join(d, ".ta", "skills"), join(d, ".pi", "skills"), join(d, ".agents", "skills"));
		if (existsSync(join(d, ".git")) || d === parse(d).root || d === homedir()) break;
	}
	roots.push(join(agentDir, "skills"), join(homedir(), ".agents", "skills"));
	// Skills inside pi packages load with the package (see pluginSkillDirs).
	return roots;
}

/** Skills under one directory (a pi package's "pi.skills" entry). */
export function discoverSkillsIn(dir: string): Skill[] {
	const files: string[] = [];
	walk(dir, 3, files);
	const out: Skill[] = [];
	for (const f of files) {
		try {
			const fm = parseFrontmatter(readFileSync(f, "utf8"));
			const name = fm.name || parse(dirname(f)).base;
			if (fm.description) out.push({ name, description: fm.description, path: f, modelInvocable: fm["disable-model-invocation"] !== "true" });
		} catch {}
	}
	return out;
}

export function discoverSkills(cwd: string, agentDir?: string): Skill[] {
	const seen = new Map<string, Skill>();
	for (const root of skillRoots(cwd, agentDir)) {
		const files: string[] = [];
		walk(root, 3, files);
		for (const f of files) {
			let fm: Record<string, string>;
			try {
				fm = parseFrontmatter(readFileSync(f, "utf8"));
			} catch {
				continue;
			}
			const name = fm.name || parse(dirname(f)).base;
			if (!fm.description || seen.has(name)) continue;
			seen.set(name, { name, description: fm.description, path: f, modelInvocable: fm["disable-model-invocation"] !== "true" });
		}
	}
	return [...seen.values()];
}

/** pi --skill: a SKILL.md file or a directory of skills. */
export function skillsFromPath(p: string): Skill[] {
	try {
		if (statSync(p).isDirectory()) return discoverSkillsIn(p);
		const fm = parseFrontmatter(readFileSync(p, "utf8"));
		const name = fm.name || parse(dirname(p)).base;
		return fm.description ? [{ name, description: fm.description, path: p, modelInvocable: fm["disable-model-invocation"] !== "true" }] : [];
	} catch {
		return [];
	}
}

/** System-prompt block of the available skills. */
export function skillsBlock(skills: Skill[]): string {
	const list = skills.filter((s) => s.modelInvocable);
	if (!list.length) return "";
	const items = list.map((s) => `  <skill>\n    <name>${s.name}</name>\n    <description>${s.description}</description>\n    <location>${s.path}</location>\n  </skill>`);
	return `<skills>\nSkills give specialized instructions for some tasks. When a task matches a skill's description, read its SKILL.md with the read tool first. Resolve relative paths against the skill's directory.\n<available_skills>\n${items.join("\n")}\n</available_skills>\n</skills>`;
}

/** `/skill:name args` → the user message pi would send. */
export function expandSkillCommand(input: string, skills: Skill[]): string | undefined {
	const m = /^\/skill:([\w.-]+)\s*([\s\S]*)$/.exec(input.trim());
	if (!m) return undefined;
	const s = skills.find((k) => k.name === m[1]);
	if (!s) return undefined;
	const body = readFileSync(s.path, "utf8").replace(/^---[\s\S]*?\n---\r?\n?/, "").trim();
	return `<skill name="${s.name}" location="${s.path}">\n${body}\n</skill>${m[2].trim() ? `\n\n${m[2].trim()}` : ""}`;
}

/**
 * Which skills are advertised in the prompt (all stay usable via /skill:name).
 * TIM_AGENT_SKILLS: unset = all, "0" = none, "a,b" = only these.
 */
export function selectSkills(all: Skill[], spec: string | undefined): Skill[] {
	if (spec === undefined || spec === "") return all;
	if (spec === "0") return all.map((s) => ({ ...s, modelInvocable: false }));
	const want = new Set(spec.split(",").map((s) => s.trim()));
	return all.map((s) => ({ ...s, modelInvocable: s.modelInvocable && want.has(s.name) }));
}
