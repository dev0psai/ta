#!/usr/bin/env node
// Release gate: what ships (the npm tarball, also the Homebrew tap's archive) must hold no
// secrets and nothing private. Run on an unpacked tarball:
//   node scripts/check-package.mjs <dir with package/>   (CI: after npm pack, before publishing)
// Checks:
//   1. only the expected files (dist/, voice/, README.md, LICENSE, package.json, npm-shrinkwrap.json);
//   2. no install-time scripts in package.json (preinstall/install/postinstall/prepare);
//   3. no private strings: home paths, private IPs, emails, private names (PRIVATE_WORDS);
//   4. no comments left in dist/ (tsconfig removeComments: comments named machines and tabs).
// gitleaks (secret patterns) and npm audit run as separate steps.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(process.argv[2] ?? ".", "package");
const problems = [];
const files = [];
const walk = (d) => {
	for (const f of readdirSync(d)) {
		const p = join(d, f);
		if (statSync(p).isDirectory()) walk(p);
		else files.push(relative(root, p).split("\\").join("/"));
	}
};
walk(root);

// 1. files
const allowed = /^(dist\/[\w.-]+\.js|voice\/[\w.-]+\.(ts|sh|cmd|ps1|md)|README\.md|LICENSE|package\.json|npm-shrinkwrap\.json)$/;
for (const f of files) if (!allowed.test(f)) problems.push(`unexpected file: ${f}`);

// 2. install scripts
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const s of ["preinstall", "install", "postinstall", "prepare", "prepack", "postpack"]) if (pkg.scripts?.[s]) problems.push(`package.json has a "${s}" script`);

// 3. private strings. Exceptions are exact strings that are public on purpose.
const deny = [
	[/\/Users\/[a-z][\w.-]*/i, "macOS home path"],
	[/\/home\/[a-z][\w.-]*/, "Linux home path"],
	[/[A-Z]:\\\\?Users\\\\?[A-Za-z][\w.-]*/, "Windows home path"],
	[/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, "Tailscale IP"],
	[/\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/, "private IP"],
	[/[\w.+-]+@(gmail|outlook|hotmail|icloud|yahoo|proton)\.\w+/i, "personal email"],
	[/workers\.dev/i, "personal service URL"],
];
// Words that must never ship (host, account and workplace names) are not written here, since this
// file is public: they come from the environment, one per line or comma-separated, in
// PRIVATE_WORDS (CI: a repository secret of the same name). Unset: this check is skipped.
const words = (process.env.PRIVATE_WORDS ?? "").split(/[\n,]/).map((w) => w.trim()).filter(Boolean);
if (words.length) deny.push([new RegExp(`\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i"), "private word"]);
else console.log("package check: PRIVATE_WORDS not set, private-word check skipped");
for (const f of files) {
	if (f === "LICENSE") continue; // the copyright holder's name is the point of it
	if (f === "npm-shrinkwrap.json") continue; // registry URLs and hashes only (scanned by gitleaks/OSV)
	const text = readFileSync(join(root, f), "utf8");
	text.split("\n").forEach((line, i) => {
		for (const [re, what] of deny) {
			const m = line.match(re);
			if (m) problems.push(`${f}:${i + 1}: ${what}: ${m[0]}`);
		}
	});
}

// 4. comments in dist (a // or /* at a line start). The shebang and the entry's own lines stay.
for (const f of files.filter((f) => f.startsWith("dist/"))) {
	const lines = readFileSync(join(root, f), "utf8").split("\n");
	const n = lines.filter((l, i) => !(i === 0 && l.startsWith("#!")) && /^\s*(\/\/|\/\*)/.test(l)).length;
	if (n > (f === "dist/cli.js" ? 1 : 0)) problems.push(`${f}: ${n} comment lines (build with removeComments)`);
}

if (problems.length) {
	console.error(`package check: ${problems.length} problem(s)\n  ${problems.join("\n  ")}`);
	process.exit(1);
}
console.log(`package check: ok (${files.length} files, ${pkg.name} ${pkg.version})`);
