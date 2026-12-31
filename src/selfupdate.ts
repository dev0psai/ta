// /update and `ta update`: install the latest release into every
// ta install on PATH (e.g. ~/.local/node and Homebrew), then the TUI
// restarts itself on the current session with the new code.
//
// The repo is private, so the tarball comes through `gh release download`
// (the host's gh login), checked against the release's .sha256 file.

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { liveInstanceDirs } from "./instances.ts";
import { latestRelease, REPO } from "./update.ts";
import { parseJson } from "./jsonfile.ts";

/** Flags that take a value (kept with their value when relaunching). */
const VALUE_FLAGS = new Set([
	"-m", "--model", "--thinking", "-t", "--tools", "-xt", "--exclude-tools", "--append-system-prompt", "--system-prompt",
	"--provider", "--api-key", "--session-dir", "--agent-dir", "--models", "-e", "--extension", "--skill",
	"--prompt-template", "--theme", "--use-theme", "--tui-mode", "--mode",
]);
/** Session choice and one-shot inputs: replaced by --session <id> on relaunch. */
const DROP_FLAGS = new Set(["-c", "--continue", "-r", "--resume", "--no-session"]);
const DROP_VALUE_FLAGS = new Set(["--session", "--fork", "--session-id", "-n", "--name", "-p", "--print", "--export"]);

/**
 * The argv to reopen a session with: this run's flags (model, tools, dirs...),
 * without session choice, messages or @files, plus --session <id>.
 */
export function relaunchArgs(argv: string[], sessionId?: string): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") break;
		if (DROP_FLAGS.has(a)) continue;
		if (DROP_VALUE_FLAGS.has(a)) {
			i++;
			continue;
		}
		if (VALUE_FLAGS.has(a)) {
			if (argv[i + 1] !== undefined) out.push(a, argv[++i]);
			continue;
		}
		if (a.startsWith("-")) out.push(a);
		// Plain words and @files were startup messages: not repeated.
	}
	return sessionId ? [...out, "--session", sessionId] : out;
}

/** npm package names: the current one first, then the name before the rename. */
export const PKG_NAMES = ["ta", "tim-agent"] as const;

/** Package dir of the running ta (…/lib/node_modules/<ta|tim-agent>). */
export function runningInstall(): string {
	return fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
}

/**
 * npm prefix of an install dir, or undefined (a git checkout):
 * Unix <prefix>/lib/node_modules/<ta|tim-agent>, Windows <prefix>\node_modules\<ta|tim-agent>.
 */
export function prefixOf(pkgDir: string, platform: string = process.platform): string | undefined {
	const sep = pkgDir.includes("\\") ? "\\" : "/";
	const parts = pkgDir.split(/[\\/]/);
	const n = parts.length;
	if (n < 3 || !(PKG_NAMES as readonly string[]).includes(parts[n - 1]) || parts[n - 2] !== "node_modules") return undefined;
	if (n >= 4 && parts[n - 3] === "lib") return parts.slice(0, n - 3).join(sep);
	return platform === "win32" ? parts.slice(0, n - 2).join(sep) : undefined;
}

/** The public Homebrew tap (repo dev0psai/homebrew-ta) and formula: `brew install dev0psai/ta/ta`. */
export const BREW_TAP = "dev0psai/ta";
export const BREW_FORMULA = "ta";
/** The formula's name before the rename; an install of it moves to BREW_FORMULA on the next update. */
export const OLD_FORMULA = "tim-agent";

/** <prefix>/opt/<formula> of the installed formula: ta, else the old tim-agent; undefined when neither. */
export function optDir(prefix: string): string | undefined {
	for (const f of [BREW_FORMULA, OLD_FORMULA]) if (existsSync(join(prefix, "opt", f))) return join(prefix, "opt", f);
	return undefined;
}

/** The tap the current Homebrew keg was installed from (its INSTALL_RECEIPT.json), if known. */
export function kegTap(prefix: string): string | undefined {
	try {
		const opt = optDir(prefix);
		if (!opt) return undefined;
		const r = parseJson(readFileSync(join(opt, "INSTALL_RECEIPT.json"), "utf8")) as { source?: { tap?: string } };
		return r.source?.tap;
	} catch {
		return undefined;
	}
}

/**
 * Homebrew install: a package dir or file inside <prefix>/Cellar/<ta|tim-agent>/<version>/…, giving
 * the brew prefix, the versioned keg and the formula it belongs to.
 */
export function brewOf(path: string): { prefix: string; keg: string; formula: string } | undefined {
	const m = path.match(/^(.*?)[\\/]Cellar[\\/](ta|tim-agent)[\\/]([^\\/]+)(?:[\\/]|$)/);
	return m ? { prefix: m[1], keg: join(m[1], "Cellar", m[2], m[3]), formula: m[2] } : undefined;
}

/**
 * The package dir a tab started now would run. npm updates in place, so that is the dir
 * itself; Homebrew installs each version into its own keg, and the opt link follows upgrades
 * (opt/ta once the install moved to the new formula, else opt/tim-agent).
 */
export function currentPackageDir(pkgDir: string): string {
	const b = brewOf(pkgDir);
	if (!b) return pkgDir;
	return kegPackageDir(optDir(b.prefix) ?? join(b.prefix, "opt", b.formula));
}

/**
 * Remove old Homebrew kegs (<prefix>/Cellar/<formula>/<v>) that nothing runs from: not the
 * current keg (opt/tim-agent) and not one any process names in its command line (a tab started
 * before an upgrade runs node on <keg>/libexec/…/cli.js and may still load modules from it).
 * `ps` is the process list (command lines), injectable for tests. Best effort; returns
 * the removed versions.
 */
export function cleanupKegs(prefix: string, ps?: string, ignorePid?: number): string[] {
	if (process.platform === "win32") return [];
	// The current formula's old kegs. The old formula (tim-agent, after the move to ta) is retired
	// as a whole by retireOldFormula, through brew, so its records go too.
	const formula = existsSync(join(prefix, "opt", BREW_FORMULA)) ? BREW_FORMULA : OLD_FORMULA;
	const cellar = join(prefix, "Cellar", formula);
	let current: string;
	let versions: string[];
	try {
		current = realpathSync(join(prefix, "opt", formula));
		versions = readdirSync(cellar);
	} catch {
		return [];
	}
	if (ps === undefined) ps = processList(ignorePid);
	if (ps === undefined) return []; // cannot tell what is in use: remove nothing
	// Tabs on an older keg were started through opt/ta, so ps shows the opt path, not the keg: they
	// record where they run from (instances.ts). A keg with a live tab is never removed.
	const live = liveInstanceDirs();
	const inUse = (keg: string) => {
		const real = (() => {
			try {
				return realpathSync(keg);
			} catch {
				return keg;
			}
		})();
		return live.some((d) => d === real || d.startsWith(`${real}${sep}`));
	};
	const removed: string[] = [];
	for (const v of versions) {
		const keg = join(cellar, v);
		if (keg === current || ps.includes(`${keg}/`) || inUse(keg)) continue;
		try {
			rmSync(keg, { recursive: true, force: true });
			removed.push(v);
		} catch {}
	}
	return removed;
}

/** Like processList, with each process's start time: "pid lstart command" per line. */
function processListWithStart(ignorePid?: number): string | undefined {
	if (process.platform === "win32") return undefined; // no ps: the old folder is kept (harmless)
	try {
		return execFileSync("ps", ["-axo", "pid=,lstart=,command="], { encoding: "utf8", maxBuffer: 16 << 20, timeout: 10_000, env: { ...process.env, LC_ALL: "C" } })
			.split("\n")
			.filter((l) => ignorePid === undefined || Number.parseInt(l.trim(), 10) !== ignorePid)
			.join("\n");
	} catch {
		return undefined;
	}
}

/**
 * Command lines of every process (pid + command), without the caller's own when it asks: the
 * shell command `ta update` runs from the old keg but loads nothing more after the upgrade.
 * Undefined when ps fails.
 */
function processList(ignorePid?: number): string | undefined {
	try {
		return execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 16 << 20, timeout: 10_000 })
			.split("\n")
			.filter((l) => ignorePid === undefined || Number.parseInt(l.trim(), 10) !== ignorePid)
			.join("\n");
	} catch {
		return undefined;
	}
}

/**
 * Uninstall the old tim-agent formula (an install that predates the rename and has since moved to
 * ta) once no process runs from its kegs (running tabs keep it until they restart; the next update
 * or relaunch tries again). Never touches the ta formula's links: uninstalling tim-agent leaves
 * them. Returns what it did ("" = nothing).
 */
export async function retireOldFormula(prefix: string, o: { ps?: string; ignorePid?: number; brew?: (args: string[]) => Promise<string> } = {}): Promise<string> {
	if (process.platform === "win32") return "";
	if (!existsSync(join(prefix, "opt", BREW_FORMULA)) || !existsSync(join(prefix, "Cellar", OLD_FORMULA))) return "";
	const ps = o.ps ?? processList(o.ignorePid);
	if (ps === undefined) return "";
	if (ps.includes(`${join(prefix, "Cellar", OLD_FORMULA)}/`)) return "kept";
	const benv = { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ENV_HINTS: "1" };
	const brew = o.brew ?? ((args: string[]) => run(join(prefix, "bin", "brew"), args, { env: benv }));
	await brew(["uninstall", "--force", "--ignore-dependencies", OLD_FORMULA]);
	return "removed";
}

/**
 * True when <prefix>/bin/ta exists and belongs to something else (a Homebrew link):
 * the npm copy in that prefix is a leftover that running tabs still use. Update it with
 * --no-bin-links so npm does not take the command back from Homebrew.
 */
export function binTakenOver(prefix: string, platform: string = process.platform): boolean {
	if (platform === "win32") return false;
	try {
		return realpathSync(join(prefix, "bin", "ta")) !== realpathSync(join(packageDir(prefix, platform), "dist", "cli.js"));
	} catch {
		return false;
	}
}

/**
 * The prefix's command links (bin/ta, bin/tim-agent) as they are now, and a function that puts
 * them back. npm removes the old package's bin links on reinstall even with --no-bin-links, which
 * would delete Homebrew's links to its keg (seen in 0.8.66).
 */
export function keepBinLinks(prefix: string, platform: string = process.platform): () => void {
	if (platform === "win32") return () => {};
	const saved: Array<[string, string]> = [];
	for (const cmd of ["ta"]) {
		const link = join(prefix, "bin", cmd);
		try {
			saved.push([link, readlinkSync(link)]);
		} catch {}
	}
	return () => {
		for (const [link, target] of saved) {
			try {
				if (readlinkSync(link) === target) continue;
			} catch {}
			try {
				rmSync(link, { force: true });
				symlinkSync(target, link);
			} catch {}
		}
	};
}

/**
 * After the package rename: remove the old npm package (tim-agent) from a prefix once ta is installed
 * there and no process runs from the old folder. Windows: a running ta holds its files, so only an
 * unused folder is removed (rmSync fails otherwise, and it is tried again on the next update).
 */
export function retireOldPackage(prefix: string, newName: string, o: { ps?: string; ignorePid?: number; platform?: string } = {}): "" | "kept" | "removed" {
	const platform = o.platform ?? process.platform;
	const old = PKG_NAMES.find((n) => n !== newName);
	if (!old) return "";
	const mods = modulesDir(prefix, platform);
	const oldDir = join(mods, old);
	if (!existsSync(join(mods, newName, "package.json")) || !existsSync(oldDir)) return "";
	// In use: a process whose command line names the old folder, or one started through this
	// prefix's ta / tim-agent commands before the new package was installed (its command line shows
	// only bin/<cmd>, which pointed at the old package then).
	const ps = o.ps ?? processListWithStart(o.ignorePid);
	if (ps === undefined) return "";
	const sep = platform === "win32" ? "\\" : "/";
	const bins = ["ta", "tim-agent"].map((c) => join(prefix, "bin", c));
	// A command line may name the prefix through a symlink (~/.local/node -> node-v24…): compare real paths.
	const real = (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return p;
		}
	};
	const binDir = real(join(prefix, "bin"));
	const viaBin = (cmd: string) =>
		cmd.split(/\s+/).some((t) => /[\\/]bin[\\/](ta|tim-agent)(\.cmd)?$/.test(t) && (bins.includes(t) || real(dirname(t)) === binDir));
	let installed = 0;
	try {
		installed = statSync(join(mods, newName, "package.json")).mtimeMs;
	} catch {}
	for (const line of ps.split("\n")) {
		if (line.includes(`${oldDir}${sep}`)) return "kept";
		const m = line.match(/^\s*\d+\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/);
		if (!m) continue;
		const started = Date.parse(m[1]);
		if (viaBin(m[2]) && (!Number.isFinite(started) || started <= installed + 1000)) return "kept";
	}
	try {
		rmSync(oldDir, { recursive: true, force: true });
		return existsSync(oldDir) ? "kept" : "removed";
	} catch {
		return "kept";
	}
}

/** <prefix>/[lib/]node_modules (Windows has no lib/ level). */
function modulesDir(prefix: string, platform: string): string {
	return platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
}

/**
 * The package dir inside a prefix: the installed name (ta, else the older tim-agent), or `name`
 * when given (the name a new install gets).
 */
export function packageDir(prefix: string, platform: string = process.platform, name?: string): string {
	const mods = modulesDir(prefix, platform);
	if (name) return join(mods, name);
	// The installed one: package.json, else the folder with the CLI (a half-written install).
	for (const n of PKG_NAMES) if (existsSync(join(mods, n, "package.json"))) return join(mods, n);
	for (const n of PKG_NAMES) if (existsSync(join(mods, n, "dist", "cli.js"))) return join(mods, n);
	return join(mods, PKG_NAMES[0]);
}

/** The package dir inside a Homebrew keg/opt dir (libexec/node_modules/<ta|tim-agent>). */
export function kegPackageDir(dir: string): string {
	for (const n of PKG_NAMES) if (existsSync(join(dir, "libexec", "node_modules", n, "package.json"))) return join(dir, "libexec", "node_modules", n);
	return join(dir, "libexec", "node_modules", PKG_NAMES[1]);
}

/** The npm package name inside a release tarball (its package.json), read without unpacking to disk. */
export function tarballPackageName(tgz: string): string | undefined {
	try {
		const out = execFileSync("tar", ["-xzOf", tgz, "package/package.json"], { encoding: "utf8", maxBuffer: 4 << 20, timeout: 30_000 });
		return (JSON.parse(out) as { name?: string }).name;
	} catch {
		return undefined;
	}
}

/**
 * Windows: a running ta keeps its native .node files open, and npm cannot copy over them
 * (EBUSY, and npm then leaves a half-written package). Windows does allow renaming an open
 * file, so move the current package aside first; npm installs into a fresh folder, and the
 * old folder is removed on a later update once nothing holds it. Returns the moved path.
 */
export function moveAsideForUpdate(prefix: string, platform: string = process.platform): string | undefined {
	if (platform !== "win32") return undefined;
	const dir = packageDir(prefix, platform);
	if (!existsSync(dir)) return undefined;
	const parent = dirname(dir);
	const name = dir.split(/[\\/]/).pop() as string;
	// Leftovers from earlier updates (either package name): delete those no process holds any more.
	for (const f of readdirSync(parent)) {
		if (PKG_NAMES.some((n) => f.startsWith(`${n}.old-`))) {
			try {
				rmSync(join(parent, f), { recursive: true, force: true });
			} catch {}
		}
	}
	const aside = join(parent, `${name}.old-${Date.now()}`);
	renameSync(dir, aside);
	return aside;
}

/**
 * Installs that are not on `to`: npm prefixes whose package has another version, and Homebrew
 * prefixes still on the old tim-agent formula or on another version of ta. Unknown = behind.
 */
export function installsBehind(found: { npm: string[]; brew: string[] }, to: string, platform: string = process.platform): string[] {
	const behind: string[] = [];
	const version = (pkgJson: string) => {
		try {
			return (parseJson(readFileSync(pkgJson, "utf8")) as { version?: string }).version;
		} catch {
			return undefined;
		}
	};
	for (const p of found.npm) if (version(join(packageDir(p, platform), "package.json")) !== to) behind.push(p);
	for (const p of found.brew) {
		const ta = join(kegPackageDir(join(p, "opt", BREW_FORMULA)), "package.json");
		if (!existsSync(ta) || version(ta) !== to || existsSync(join(p, "Cellar", OLD_FORMULA))) behind.push(`${p} (brew)`);
	}
	return behind;
}

/** Global npm installs to update: the running one first, then every other ta on PATH. */
export function installs(env: NodeJS.ProcessEnv = process.env, running: string = runningInstall()): string[] {
	return allInstalls(env, running).npm;
}

/** npm prefixes and Homebrew prefixes with ta: the running one first, then PATH. */
export function allInstalls(env: NodeJS.ProcessEnv = process.env, running: string = runningInstall()): { npm: string[]; brew: string[] } {
	const npm: string[] = [];
	const brew: string[] = [];
	const add = (path: string) => {
		const b = brewOf(path);
		if (b) {
			if (!brew.includes(b.prefix)) brew.push(b.prefix);
			return;
		}
		const p = prefixOf(path);
		if (p && !npm.includes(p)) npm.push(p);
	};
	add(running);
	// A prefix that also has a Homebrew keg (opt/ta or opt/tim-agent) is a brew install even when its
	// bin/ta points at an npm copy: a tab on pre-0.8.66 code ran /update with npm and took the links back.
	const withKeg = (p: string) => {
		try {
			const opt = optDir(p);
			if (opt && brewOf(realpathSync(opt)) && !brew.includes(p)) brew.push(p);
		} catch {}
	};
	for (const d of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
		const bin = join(d, "ta");
		if (!existsSync(bin)) continue;
		try {
			// npm: …/<package>/dist/cli.js -> …/<package>. Homebrew: …/Cellar/<formula>/<v>/bin/ta.
			const real = realpathSync(bin);
			add(brewOf(real) ? real : dirname(dirname(real)));
		} catch {}
	}
	if (process.platform !== "win32") for (const p of [...npm]) withKeg(p);
	return { npm, brew };
}

function run(cmd: string, args: string[], opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { cwd: opts.cwd, timeout: opts.timeout ?? 180_000, env: { ...process.env, GH_PROMPT_DISABLED: "1", ...opts.env }, maxBuffer: 8 << 20, shell: /\.cmd$/i.test(cmd) }, (err, stdout, stderr) => {
			if (err) reject(new Error(`${cmd} ${args[0] ?? ""}: ${(stderr || err.message).trim().split("\n").slice(-3).join(" ")}`));
			else resolve(stdout);
		});
	});
}

/** npm for a prefix: its own node + npm-cli.js when present (PATH may point at another node), else npm on PATH. */
export function npmFor(prefix: string, platform: string = process.platform, execPath: string = process.execPath): { cmd: string; args: string[] } {
	const cli = join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
	const node = join(prefix, "bin", "node");
	if (existsSync(cli)) return { cmd: existsSync(node) ? node : execPath, args: [cli] };
	if (platform === "win32") {
		// Windows: "npm" is npm.cmd, which execFile cannot start (ENOENT). Run npm's own
		// npm-cli.js with this node: it sits next to node.exe (installer) or in the prefix.
		for (const c of [join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"), join(prefix, "node_modules", "npm", "bin", "npm-cli.js")]) if (existsSync(c)) return { cmd: execPath, args: [c] };
		return { cmd: "npm.cmd", args: [] };
	}
	return { cmd: "npm", args: [] };
}

/**
 * npm ignores a package's npm-shrinkwrap.json when the package itself is installed from a
 * tarball file (it resolves the ^ ranges afresh). `npm ci` inside the installed package does
 * follow it: the dependency tree becomes exactly the one CI audited. No install scripts.
 * Releases before the shrinkwrap shipped have none: then nothing to do.
 */
export async function pinDependencies(npm: { cmd: string; args: string[] }, pkgDir: string): Promise<void> {
	if (!existsSync(join(pkgDir, "npm-shrinkwrap.json"))) return;
	await run(npm.cmd, [...npm.args, "ci", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: pkgDir, timeout: 600_000 });
}

/**
 * pi's custom update command: TA_SELF_UPDATE_COMMAND / PI_SELF_UPDATE_COMMAND (split on spaces),
 * else settings.json "selfUpdateCommand" (an argv array, data-folder settings only).
 * Placeholders: {packageName}, {version}, {installSpec}.
 */
export function selfUpdateCommand(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
	const v = env.TA_SELF_UPDATE_COMMAND || env.PI_SELF_UPDATE_COMMAND;
	if (v?.trim()) return v.trim().split(/\s+/);
	try {
		const dir = env.TA_AGENT_DIR || env.PI_CODING_AGENT_DIR || join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".pi", "agent");
		const f = join(dir, "settings.json");
		if (!existsSync(f)) return undefined;
		const c = parseJson<{ selfUpdateCommand?: unknown }>(readFileSync(f, "utf8")).selfUpdateCommand;
		return Array.isArray(c) && c.length && c.every((x) => typeof x === "string") ? (c as string[]) : undefined;
	} catch {
		return undefined;
	}
}

export interface UpdateResult {
	from: string;
	to: string;
	/** Prefixes installed into. */
	installed: string[];
	/** Prefix -> error, for installs that failed. */
	failed: Record<string, string>;
}

/**
 * The release tarball and its .sha256 into `dir`: anonymously over HTTPS from the public repo
 * (no login needed), else through `gh` (a private repo, or GitHub's API limit reached).
 * Tries ta-X.Y.Z.tgz, then the name before the package rename, tim-agent-X.Y.Z.tgz.
 */
export async function downloadRelease(tag: string, to: string, dir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	for (const name of PKG_NAMES) {
		const file = `${name}-${to}.tgz`;
		try {
			for (const f of [file, `${file}.sha256`]) {
				const r = await fetch(`https://github.com/${REPO}/releases/download/${tag}/${f}`, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
				if (!r.ok) throw new Error(`HTTP ${r.status}`);
				writeFileSync(join(dir, f), Buffer.from(await r.arrayBuffer()));
			}
			return;
		} catch {
			rmSync(join(dir, file), { force: true });
		}
	}
	await run("gh", ["release", "download", tag, "-R", REPO, "-p", "ta-*.tgz", "-p", "ta-*.tgz.sha256", "-p", "tim-agent-*.tgz", "-p", "tim-agent-*.tgz.sha256", "-D", dir], { env });
}

/**
 * Install the latest release (or `force`: reinstall even when current).
 * Returns undefined when already up to date. Throws when it cannot fetch the release.
 */
export async function selfUpdate(current: string, o: { force?: boolean; log?: (m: string) => void; env?: NodeJS.ProcessEnv; /** the shell command: this process may go from the old keg */ exiting?: boolean } = {}): Promise<UpdateResult | undefined> {
	const env = o.env ?? process.env;
	const log = o.log ?? (() => {});
	const tag = await latestRelease(env, undefined, undefined, true);
	if (!tag) throw new Error(`could not find the latest release of ${REPO} (network, or GitHub's API limit: try again later or log in with gh)`);
	const to = tag.replace(/^v/, "");
	const found = allInstalls(env);
	// Up to date only when every install on this machine is: the copy running can be current while
	// another one is behind (the second of two installs, or a Homebrew install still on the old
	// tim-agent formula). Those are updated, the current ones are left alone.
	// pi's custom update command (TA_/PI_SELF_UPDATE_COMMAND, settings "selfUpdateCommand"): a
	// wrapper or another package manager (Nix, mise, Guix) owns the install; ta only runs it.
	const custom = selfUpdateCommand(env);
	if (custom) {
		if (to === current && !o.force) return undefined;
		const argv = custom.map((a) => a.replaceAll("{packageName}", "ta").replaceAll("{version}", to).replaceAll("{installSpec}", `ta@${to}`));
		log(`running ${argv.join(" ")}`);
		const result: UpdateResult = { from: current, to, installed: [], failed: {} };
		try {
			await run(argv[0]!, argv.slice(1), { timeout: 900_000 });
			result.installed.push(`(custom) ${argv[0]}`);
		} catch (e) {
			result.failed[`(custom) ${argv[0]}`] = (e as Error).message.split("\n")[0] ?? "failed";
		}
		return result;
	}
	if (to === current && !o.force && installsBehind(found, to).length === 0) return undefined;
	const result: UpdateResult = { from: current, to, installed: [], failed: {} };
	// Homebrew: the tap holds each release; upgrade through brew (never npm into its keg).
	// brew's own cleanup is off (it would delete the keg running tabs load from); old kegs no
	// process uses are removed by cleanupKegs, here and after a tab reopens on the new keg.
	// Without --force only installs that are behind are touched (see installsBehind).
	const behind = new Set(o.force ? [...found.npm, ...found.brew.map((p) => `${p} (brew)`)] : installsBehind(found, to));
	for (const prefix of found.brew) {
		if (!behind.has(`${prefix} (brew)`)) continue;
		log(`brew upgrade in ${prefix}…`);
		try {
			const brew = join(prefix, "bin", "brew");
			const benv = { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" };
			const taps = (await run(brew, ["tap"], { env: benv })).split("\n").map((t) => t.trim());
			if (!taps.includes(BREW_TAP)) await run(brew, ["tap", BREW_TAP], { env: benv, timeout: 300_000 });
			const tap = (await run(brew, ["--repository", BREW_TAP], { env: benv })).trim();
			await run("git", ["-C", tap, "pull", "-q", "--ff-only"]);
			// Still on the old formula (tim-agent): install ta next to it. Nothing moves under running
			// tabs (they keep loading from Cellar/tim-agent); the old formula goes once they are gone.
			const fresh = !existsSync(join(prefix, "opt", BREW_FORMULA));
			if (fresh) log(`moving the Homebrew install to ${BREW_TAP}/${BREW_FORMULA} (the old tim-agent formula is removed once no tab runs it)…`);
			const verb = fresh ? "install" : o.force ? "reinstall" : "upgrade";
			await run(brew, [verb, `${BREW_TAP}/${BREW_FORMULA}`], { env: benv, timeout: 900_000 }).catch(async (e: Error) => {
				// Installed, but `brew link` failed because the old formula or npm owns bin/ta: linked below.
				if (!/could not link|Could not symlink/i.test(e.message)) throw e;
			});
			// ta / tim-agent belong to the ta formula (the old formula or an npm install may have them).
			await run(brew, ["link", "--overwrite", BREW_FORMULA], { env: benv });
			const pkg = parseJson(readFileSync(join(kegPackageDir(join(prefix, "opt", BREW_FORMULA)), "package.json"), "utf8")) as { version: string };
			if (pkg.version !== to) throw new Error(`brew installed ${pkg.version} (the tap may not have ${to} yet)`);
			result.installed.push(`${prefix} (brew)`);
			const gone = cleanupKegs(prefix, undefined, o.exiting ? process.pid : undefined);
			if (gone.length) log(`removed old Homebrew versions: ${gone.join(", ")}`);
			const retired = await retireOldFormula(prefix, { ignorePid: o.exiting ? process.pid : undefined }).catch((e: Error) => `failed: ${e.message}`);
			if (retired === "removed") log("removed the old tim-agent formula");
			else if (retired === "kept") log("the old tim-agent formula stays until the tabs running it restart (the next update removes it)");
			else if (retired.startsWith("failed")) log(`old tim-agent formula: ${retired}`);
		} catch (e) {
			result.failed[`${prefix} (brew)`] = (e as Error).message;
		}
	}
	if (!found.npm.length && !found.brew.length) throw new Error("no npm or Homebrew install of ta found (running from a checkout?)");
	const npmBehind = found.npm.filter((p) => behind.has(p));
	if (!npmBehind.length) return result;
	const dir = mkdtempSync(join(tmpdir(), "ta-update-"));
	try {
		log(`downloading ${tag}…`);
		// ta-X.Y.Z.tgz since the package rename, tim-agent-X.Y.Z.tgz before.
		await downloadRelease(tag, to, dir, env);
		const tgz = PKG_NAMES.map((n) => join(dir, `${n}-${to}.tgz`)).find((f) => existsSync(f)) ?? join(dir, `ta-${to}.tgz`);
		if (!existsSync(tgz)) throw new Error(`release ${tag} has no ta-${to}.tgz`);
		const newName = tarballPackageName(tgz) ?? PKG_NAMES[0];
		const sumFile = `${tgz}.sha256`;
		if (existsSync(sumFile)) {
			const want = readFileSync(sumFile, "utf8").trim().split(/\s+/)[0];
			const got = createHash("sha256").update(readFileSync(tgz)).digest("hex");
			if (want !== got) throw new Error(`checksum mismatch for ${tgz.split(/[\\/]/).pop()}`);
		} else log("no .sha256 in the release; installing unchecked");
		for (const prefix of npmBehind) {
			log(`installing into ${prefix}…`);
			const npm = npmFor(prefix);
			const takenOver = binTakenOver(prefix);
			// The package changed name (tim-agent -> ta): npm refuses to take over an old install's bin
			// links without --force. The old package stays next to the new one (running tabs load from
			// it) and is removed by retireOldPackage once nothing does.
			const renaming = !existsSync(join(packageDir(prefix, process.platform, newName), "package.json")) && existsSync(join(packageDir(prefix), "package.json"));
			const links = takenOver ? ["--no-bin-links"] : renaming ? ["--force"] : [];
			const restoreLinks = takenOver ? keepBinLinks(prefix) : () => {};
			let aside: string | undefined;
			try {
				aside = renaming ? undefined : moveAsideForUpdate(prefix);
				try {
					await run(npm.cmd, [...npm.args, "i", "-g", "--prefix", prefix, "--no-fund", "--no-audit", "--ignore-scripts", ...links, tgz], { cwd: dir });
				} finally {
					restoreLinks();
				}
				const installedDir = packageDir(prefix, process.platform, newName);
				await pinDependencies(npm, installedDir);
				const pkg = parseJson(readFileSync(join(installedDir, "package.json"), "utf8")) as { version: string };
				if (pkg.version !== to) throw new Error(`installed version is ${pkg.version}`);
				result.installed.push(prefix);
				const gone = retireOldPackage(prefix, newName, { ignorePid: o.exiting ? process.pid : undefined });
				if (gone === "removed") log(`removed the old tim-agent package in ${prefix}`);
				else if (gone === "kept") log(`the old tim-agent package in ${prefix} stays until the tabs running it restart`);
			} catch (e) {
				result.failed[prefix] = (e as Error).message;
				// Failed after moving the old package aside: put it back, so ta still runs.
				if (aside && !existsSync(join(packageDir(prefix), "package.json"))) {
					try {
						rmSync(packageDir(prefix), { recursive: true, force: true });
						renameSync(aside, packageDir(prefix));
					} catch {}
				}
			}
		}
		return result;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
