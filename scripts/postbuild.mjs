// Cross-platform post-build. dist/cli.js is a tiny entry (like pi's bundle entry): it turns on
// Node's compile cache *before* any of ta's modules are imported (ESM imports run first, so the
// cache cannot be enabled from inside cli-main.js), then imports the real CLI.
import { chmodSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
const dist = new URL("../dist/", import.meta.url);
const main = new URL("cli-main.js", dist), entry = new URL("cli.js", dist);
const src = readFileSync(entry, "utf8");
if (!src.startsWith("#!/usr/bin/env -S node --max-semi-space-size=1\n")) {
	console.error("dist/cli.js lost its shebang");
	process.exit(1);
}
renameSync(entry, main);
writeFileSync(
	entry,
	`#!/usr/bin/env -S node --max-semi-space-size=1
// Entry: compile cache first, then the CLI (dist/cli-main.js). See scripts/postbuild.mjs.
import { enableCompileCache } from "node:module";
try { enableCompileCache?.(); } catch {}
await import("./cli-main.js");
`,
);
if (process.platform !== "win32") chmodSync(entry, 0o755);
