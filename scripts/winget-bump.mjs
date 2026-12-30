#!/usr/bin/env node
// Point packaging/winget at a released version: version fields, installer URL and its SHA256
// (read from the release's ta-X.Y.Z-setup.exe). Usage: node scripts/winget-bump.mjs 0.9.21
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const v = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(v ?? "")) {
	console.error("usage: node scripts/winget-bump.mjs X.Y.Z");
	process.exit(2);
}
const url = `https://github.com/dev0psai/ta/releases/download/v${v}/ta-${v}-setup.exe`;
const res = await fetch(url);
if (!res.ok) {
	console.error(`${url}: HTTP ${res.status}`);
	process.exit(1);
}
const sha = createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex").toUpperCase();
const dir = join(import.meta.dirname, "..", "packaging", "winget");
for (const f of ["DevOpsAI.ta.yaml", "DevOpsAI.ta.locale.en-US.yaml", "DevOpsAI.ta.installer.yaml"]) {
	const p = join(dir, f);
	const s = readFileSync(p, "utf8")
		.replace(/^(\s*PackageVersion:) .*$/m, `$1 ${v}`)
		.replace(/^(\s*DisplayVersion:) .*$/m, `$1 ${v}`)
		.replace(/^(\s*InstallerUrl:) .*$/m, `$1 ${url}`)
		.replace(/^(\s*InstallerSha256:) .*$/m, `$1 ${sha}`);
	writeFileSync(p, s);
}
console.log(`winget manifest -> ${v} (${sha})`);
