// `ta install | remove | list`: extension packages for ta, kept in
// ta's own folder (~/.config/ta/packages) so another tool's install is
// never touched. Sources as pi: npm:<name>[@ver], git:<host/path>[@ref] or an
// https URL, or a local path. Installing also enables the package in
// plugins.json; removing disables it.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { piSettings } from "./config.ts";
import { pluginSpecs, savePluginSpecs } from "./pi-ext.ts";
import { configDir } from "./user-settings.ts";
import { parseJson } from "./jsonfile.ts";

export function packagesDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(configDir(env), "packages");
}

/** "npm:@a/b@1.2" -> "@a/b"; "git:github.com/x/y@v1" -> "y"; local path -> its basename. */
export function packageName(source: string): string {
	if (source.startsWith("npm:")) return source.slice(4).replace(/(.)@[^@/]+$/, "$1");
	const git = source.replace(/^git:/, "").replace(/^https?:\/\//, "").replace(/\.git(@|$)/, "$1");
	return git.replace(/@[^@/]+$/, "").split("/").filter(Boolean).pop() ?? source;
}

function sh(cmd: string, args: string[], cwd?: string): string {
	// settings.json "npmCommand" (pi): ["pnpm"] or ["mise", "exec", "node@22", "--", "npm"].
	if (cmd === "npm") {
		const [c, ...pre] = npmCommand();
		cmd = c!;
		args = [...pre, ...args];
	}
	// Windows: npm/pnpm are .cmd shims that execFile cannot start without a shell.
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000, shell: process.platform === "win32" && !/\.exe$/i.test(cmd) });
}

/** pi's settings "npmCommand": command and leading arguments for npm (default ["npm"]). */
export function npmCommand(env: NodeJS.ProcessEnv = process.env): string[] {
	const v = (piSettings(env) as { npmCommand?: unknown }).npmCommand;
	return Array.isArray(v) && v.length && v.every((x) => typeof x === "string") ? (v as string[]) : ["npm"];
}

/** The plugin spec ta loads for an installed package. */
export function specFor(source: string, env: NodeJS.ProcessEnv = process.env): string {
	if (source.startsWith("npm:")) return `pkg:${packageName(source)}`;
	if (/^(git:|https?:\/\/)/.test(source)) return `pkg:${packageName(source)}`;
	return resolve(source); // local: loaded in place, not copied (pi)
}

export function install(source: string, env: NodeJS.ProcessEnv = process.env, npm = "npm"): string {
	const dir = packagesDir(env);
	mkdirSync(dir, { recursive: true });
	if (source.startsWith("npm:")) {
		if (!existsSync(join(dir, "package.json"))) writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "ta-packages", private: true }, null, 2)}\n`);
		sh(npm, ["install", "--no-audit", "--no-fund", "--save", source.slice(4)], dir);
	} else if (/^(git:|https?:\/\/)/.test(source)) {
		const raw = source.replace(/^git:/, "");
		const ref = /@([^@/]+)$/.exec(raw)?.[1];
		const url = (raw.startsWith("http") ? raw : `https://${raw}`).replace(/@[^@/]+$/, "");
		const target = join(dir, "git", packageName(source));
		rmSync(target, { recursive: true, force: true });
		sh("git", ["clone", "--depth", "1", ...(ref ? ["--branch", ref] : []), url, target]);
		if (existsSync(join(target, "package.json"))) sh(npm, ["install", "--omit=dev", "--no-audit", "--no-fund"], target);
	} else {
		const p = isAbsolute(source) ? source : resolve(source);
		if (!existsSync(p)) throw new Error(`no such path: ${p}`);
	}
	const spec = specFor(source, env);
	// Same package from the data folder's npm dir ("npm:<name>") is replaced, so it loads once.
	const specs = pluginSpecs(env).filter((s) => s !== spec && !(source.startsWith("npm:") && s.replace(/(.)@[^@/]+$/, "$1") === `npm:${packageName(source)}`));
	savePluginSpecs([...specs, spec], env);
	recordSource(source, env);
	return spec;
}

export function remove(source: string, env: NodeJS.ProcessEnv = process.env, npm = "npm"): string {
	const dir = packagesDir(env);
	const spec = specFor(source, env);
	if (source.startsWith("npm:") && existsSync(join(dir, "package.json"))) sh(npm, ["uninstall", "--no-audit", "--no-fund", packageName(source)], dir);
	else if (/^(git:|https?:\/\/)/.test(source)) rmSync(join(dir, "git", packageName(source)), { recursive: true, force: true });
	savePluginSpecs(pluginSpecs(env).filter((s) => s !== spec), env);
	const all = listSources(env).filter((s) => s !== source);
	writeFileSync(join(dir, "sources.json"), `${JSON.stringify(all, null, 2)}\n`);
	return spec;
}

function recordSource(source: string, env: NodeJS.ProcessEnv): void {
	const all = listSources(env).filter((s) => packageName(s) !== packageName(source));
	writeFileSync(join(packagesDir(env), "sources.json"), `${JSON.stringify([...all, source], null, 2)}\n`);
}

export function listSources(env: NodeJS.ProcessEnv = process.env): string[] {
	try {
		return parseJson(readFileSync(join(packagesDir(env), "sources.json"), "utf8")) as string[];
	} catch {
		return [];
	}
}

/** Root of an installed package spec ("pkg:<name>"), npm first, then git. */
export function packageRoot(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const dir = packagesDir(env);
	for (const p of [join(dir, "node_modules", name), join(dir, "git", name)]) if (existsSync(join(p, "package.json")) || existsSync(join(p, "extensions"))) return p;
	return undefined;
}

/**
 * Extension entry files of a package directory, as pi discovers them: the
 * package.json "pi.extensions" list, else every .ts/.js in extensions/, else main.
 */
export function packageExtensions(root: string): string[] {
	let pkg: { pi?: { extensions?: string[] }; main?: string } = {};
	try {
		pkg = parseJson(readFileSync(join(root, "package.json"), "utf8"));
	} catch {}
	if (pkg.pi?.extensions?.length) return pkg.pi.extensions.map((e) => join(root, e));
	const ext = join(root, "extensions");
	if (existsSync(ext)) return readdirSync(ext).filter((f) => /\.(ts|js|mjs)$/.test(f)).map((f) => join(ext, f));
	return pkg.main ? [join(root, pkg.main)] : existsSync(join(root, "index.js")) ? [join(root, "index.js")] : [];
}

/** Skill dirs of a package (package.json "pi.skills", else skills/). */
export function packageSkillDirs(root: string): string[] {
	try {
		const pkg = parseJson(readFileSync(join(root, "package.json"), "utf8")) as { pi?: { skills?: string[] } };
		if (pkg.pi?.skills?.length) return pkg.pi.skills.map((s) => join(root, s));
	} catch {}
	return existsSync(join(root, "skills")) ? [join(root, "skills")] : [];
}
