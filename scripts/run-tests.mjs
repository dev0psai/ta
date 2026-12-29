// npm test: runs the tests with the environment of the shell they are started from minus what
// points ta at a real setup (the data folder, a pane, a parent ta's session): tests build their own.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
const env = { ...process.env };
for (const k of Object.keys(env)) {
	if (/^(TA_|TIM_AGENT_|PI_CODING_AGENT_|HERDR_|TSM_PANE$|TSM$|OSC7577_TOKEN$)/.test(k)) delete env[k];
}
const files = readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
const r = spawnSync(process.execPath, ["--test", "--experimental-strip-types", ...files, ...process.argv.slice(2)], { stdio: "inherit", env });
process.exit(r.status ?? 1);
