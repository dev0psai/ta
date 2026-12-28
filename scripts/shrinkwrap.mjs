// Used by `npm run pack:release` (CI). The tarball ships npm-shrinkwrap.json (a copy of package-lock.json) so every
// install (npm i -g, tim-agent update, the brew formula, the Windows installer) gets exactly the
// dependency tree CI audited, not a fresh resolution of ^ ranges. The repo itself keeps only
// package-lock.json; --remove deletes the copy after packing.
import { copyFileSync, existsSync, rmSync } from "node:fs";
const lock = new URL("../package-lock.json", import.meta.url);
const wrap = new URL("../npm-shrinkwrap.json", import.meta.url);
if (process.argv.includes("--remove")) rmSync(wrap, { force: true });
else {
	if (!existsSync(lock)) throw new Error("package-lock.json missing: run npm install first");
	copyFileSync(lock, wrap);
}
