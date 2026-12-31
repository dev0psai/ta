// pi's ls / find / grep: off by default, on by name; .gitignore respected; with and without ripgrep.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { globMatcher, makeSearchTools } from "../src/search-tools.ts";

function project() {
	const d = mkdtempSync(join(tmpdir(), "ta-search-"));
	mkdirSync(join(d, "src", "deep"), { recursive: true });
	mkdirSync(join(d, "node_modules", "x"), { recursive: true });
	mkdirSync(join(d, "out"), { recursive: true });
	writeFileSync(join(d, ".gitignore"), "out/\n*.log\n");
	writeFileSync(join(d, "src", "a.ts"), "export const alpha = 1;\n// TODO first\nconst x = 2;\n");
	writeFileSync(join(d, "src", "deep", "b.ts"), "export function beta() {}\n// todo second\n");
	writeFileSync(join(d, "src", "c.js"), "alpha();\n");
	writeFileSync(join(d, "README.md"), "# readme alpha\n");
	writeFileSync(join(d, "debug.log"), "alpha in a log\n");
	writeFileSync(join(d, "out", "gen.ts"), "alpha generated\n");
	writeFileSync(join(d, "node_modules", "x", "i.ts"), "alpha dep\n");
	writeFileSync(join(d, ".env.example"), "KEY=alpha\n");
	return d;
}
const run = async (tools: ReturnType<typeof makeSearchTools>, name: string, args: object) =>
	((await tools.find((t) => t.name === name)!.execute("t", args as never, undefined as never, undefined as never)) as { content: Array<{ text: string }> }).content[0].text;

test("globs: name-only at any depth, path globs anchored, ** and {a,b}", () => {
	assert.ok(globMatcher("*.ts")("src/deep/b.ts"));
	assert.ok(!globMatcher("src/*.ts")("src/deep/b.ts"));
	assert.ok(globMatcher("src/**/*.ts")("src/deep/b.ts"));
	assert.ok(globMatcher("src/**/*.ts")("src/a.ts"));
	assert.ok(globMatcher("*.{ts,js}")("src/c.js"));
	assert.ok(!globMatcher("!*.ts")("x.ts"));
});

for (const mode of ["fallback", "ripgrep"]) {
	test(`ls / find / grep (${mode})`, async (t) => {
		if (mode === "fallback") process.env.TA_NO_RG = "1";
		else delete process.env.TA_NO_RG;
		const d = project();
		const tools = makeSearchTools(d);
		if (mode === "ripgrep") {
			const { execFileSync } = await import("node:child_process");
			try {
				execFileSync(process.platform === "win32" ? "where" : "which", ["rg"], { stdio: "ignore" });
			} catch {
				t.skip("ripgrep not installed");
				return;
			}
		}
		try {
			const ls = await run(tools, "ls", {});
			assert.deepEqual(ls.split("\n"), [".env.example", ".gitignore", "README.md", "debug.log", "node_modules/", "out/", "src/"]);
			assert.match(await run(tools, "ls", { path: "nope" }), /path not found/);
			const ts = (await run(tools, "find", { pattern: "*.ts" })).split("\n").sort();
			assert.deepEqual(ts, ["src/a.ts", "src/deep/b.ts"], "gitignored out/ and node_modules/ are skipped");
			assert.deepEqual((await run(tools, "find", { pattern: "src/*.ts" })).split("\n"), ["src/a.ts"]);
			assert.equal(await run(tools, "find", { pattern: "*.py" }), "No files found");
			const g = await run(tools, "grep", { pattern: "alpha" });
			assert.match(g, /src\/a\.ts:1:export const alpha = 1;/);
			assert.match(g, /README\.md:1:# readme alpha/);
			assert.match(g, /\.env\.example:1:KEY=alpha/, "dotfiles searched");
			assert.doesNotMatch(g, /debug\.log|out\/gen|node_modules/, ".gitignore respected");
			assert.match(await run(tools, "grep", { pattern: "todo", ignoreCase: true, glob: "*.ts" }), /a\.ts:2:\/\/ TODO first[\s\S]*b\.ts:2:\/\/ todo second/);
			assert.doesNotMatch(await run(tools, "grep", { pattern: "todo", glob: "*.ts" }), /TODO first/);
			assert.match(await run(tools, "grep", { pattern: "alpha = 1", context: 1, path: "src" }), /a\.ts:1:export const alpha = 1;\na\.ts-2-\/\/ TODO first/);
			assert.match(await run(tools, "grep", { pattern: "alpha(", literal: true }), /c\.js:1:alpha\(\);/);
			assert.match(await run(tools, "grep", { pattern: "alpha", limit: 1 }), /limit 1 reached/);
			assert.equal(await run(tools, "grep", { pattern: "zzz-nothing" }), "No matches found");
		} finally {
			delete process.env.TA_NO_RG;
		}
	});
}

test("search tools are off by default and on by name (--tools / defaultTools)", async () => {
	const { Runtime } = await import("../src/run.ts");
	const dir = mkdtempSync(join(tmpdir(), "ta-search-rt-"));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "m" }] } } }));
	const env = { TA_AGENT_DIR: dir, TA_CONFIG_DIR: join(dir, "cfg"), TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_BUILTIN_PROVIDERS: "", PI_OFFLINE: "1" } as NodeJS.ProcessEnv;
	const names = async (o: object) => (await Runtime.create({ cwd: dir, noSession: true, noMcp: true, env, log: () => {}, ...o })).agent.state.tools.map((t) => t.name).sort();
	assert.deepEqual(await names({}), ["bash", "edit", "read", "write"].concat(((await names({})).filter((n) => !["bash", "edit", "read", "write"].includes(n)))).sort());
	assert.ok(!(await names({})).some((n) => ["ls", "find", "grep"].includes(n)), "off by default");
	assert.deepEqual(await names({ tools: "read,grep,find,ls" }), ["find", "grep", "ls", "read"]);
	assert.ok((await names({ tools: "+grep" })).includes("grep") && (await names({ tools: "+grep" })).includes("bash"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultTools: ["+find"] }));
	assert.ok((await names({})).includes("find"));
});

test("powershell tool (Windows): opt-in, runs PowerShell, exit status kept", { skip: process.platform !== "win32" }, async () => {
	const { makeTools } = await import("../src/tools.ts");
	const d = mkdtempSync(join(tmpdir(), "ta-ps-"));
	const ps = makeTools(d).find((t) => t.name === "powershell");
	assert.ok(ps, "powershell tool exists on Windows");
	const r = (await ps!.execute("t", { command: "Write-Output ('a' + 'b'); $PSVersionTable.PSVersion.Major" } as never, undefined as never, undefined as never)) as { content: Array<{ text: string }>; isError?: boolean };
	assert.match(r.content[0].text, /^ab\r?\n\d+/);
	assert.match(r.content[0].text, /\[exit 0\]/);
	const bad = (await ps!.execute("t", { command: "exit 3" } as never, undefined as never, undefined as never)) as { content: Array<{ text: string }>; isError?: boolean };
	assert.match(bad.content[0].text, /\[exit 3\]/);
	assert.equal(bad.isError, true);
	// git's stderr through 2>&1 must not turn success into failure (PowerShell 5.1).
	const ok = (await ps!.execute("t", { command: "cmd /c 'echo note 1>&2' 2>&1 | Select-Object -Last 1" } as never, undefined as never, undefined as never)) as { content: Array<{ text: string }> };
	assert.match(ok.content[0].text, /\[exit 0\]/);
});
