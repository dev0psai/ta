import { test } from "node:test";
import assert from "node:assert/strict";
import { footerText, runningLines, timToolBlock, toolBody, toolLine } from "../src/tui.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("footer: model, thinking, context %, queue, quota; fits width", () => {
	const f = footerText({ model: "main", thinking: "high", used: 41_000, window: 524_288, queued: 2, quota: "▸cl 51" }, 200);
	assert.equal(strip(f), "main high · 41k/524k 8% · 2 queued │ ▸cl 51");
	assert.match(strip(footerText({ model: "m", thinking: "off", used: 2000, window: 262_000, queued: 0, quota: "", measured: false }, 200)), /^m · ~2k\/262k 1%$/);
	const narrow = footerText({ model: "main", thinking: "off", used: 10, window: 1000, queued: 0, quota: "" }, 8);
	assert.ok(strip(narrow).length <= 8);
});

test("tool line: first line of the command or the path", () => {
	assert.equal(toolLine("bash", { command: "ls\nrm -rf x" }), "bash ls");
	assert.equal(toolLine("read", { path: "src/a.ts" }), "read src/a.ts");
});

test("toolBody: bash keeps last 5 lines + Took", () => {
	const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
	const b = toolBody("bash", { command: "seq 8" }, "1\n2\n3\n4\n5\n6\n7\n8\n", { isError: false, ms: 1234, width: 80 }).map(strip);
	assert.deepEqual(b, ["", "... (3 earlier lines)", "4", "5", "6", "7", "8", "", "Took 1.2s"]);
});

test("toolBody: read shows first 10, edit shows -/+ diff, error shows red text", () => {
	const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
	const r = toolBody("read", { path: "f" }, Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n"), { isError: false, ms: 0, width: 80 }).map(strip);
	assert.equal(r[1], "l0");
	assert.equal(r[11], "... (2 more lines)");
	const e = toolBody("edit", { path: "f", old_text: "a", new_text: "b\nc" }, "edited f", { isError: false, ms: 0, width: 80 }).map(strip);
	assert.deepEqual(e.slice(0, 4), ["", "-a", "+b", "+c"]);
	const x = toolBody("bash", { command: "false" }, "exit code 1\nboom", { isError: true, ms: 0, width: 80 }).map(strip);
	assert.deepEqual(x.slice(0, 3), ["", "exit code 1", "boom"]);
});

test("toolBody: long lines are cut to the width", () => {
	const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
	const b = toolBody("bash", {}, "x".repeat(300), { isError: false, ms: 0, width: 40 }).map(strip);
	assert.ok(b[1].length <= 40, `len ${b[1].length}`);
});

test("toolBody: bash hides a trailing [exit 0] but keeps non-zero exit lines", () => {
	const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
	const ok = toolBody("bash", {}, "a\nb\n\n[exit 0]", { isError: false, ms: 0, width: 80 }).map(strip);
	assert.deepEqual(ok, ["", "a", "b", "", "Took 0.0s"]);
	const bad = toolBody("bash", {}, "a\n\n[exit 2]", { isError: false, ms: 0, width: 80 }).map(strip);
	assert.ok(bad.includes("[exit 2]"));
});

test("tim layout: status mark, label and time on one line, output on a rail", () => {
	const body = toolBody("bash", {}, "a\nb\n[exit 0]", { isError: false, ms: 1500, width: 80 });
	assert.equal(strip(timToolBlock("bash ls", body, false)), "● bash ls · 1.5s\n│ a\n│ b");
	assert.match(strip(timToolBlock("bash x", toolBody("bash", {}, "boom", { isError: true, ms: 0, width: 80 }), true)), /^✗ bash x · 0\.0s\n│ boom$/);
});

test("/model lists models inline, filtered by what was typed", async () => {
	const { modelCommands } = await import("../src/tui.ts");
	const [m, other] = modelCommands([{ name: "model" }, { name: "quit" }], () => ["main", "qwen-auto", "qwen-fast"], () => "main") as Array<{ name: string; getArgumentCompletions?: (p: string) => Array<{ value: string; description?: string }> | null }>;
	assert.equal(other.getArgumentCompletions, undefined);
	assert.deepEqual(m.getArgumentCompletions!("")!.map((i) => i.value), ["main", "qwen-auto", "qwen-fast"]);
	assert.equal(m.getArgumentCompletions!("")![0].description, "current");
	assert.deepEqual(m.getArgumentCompletions!("litellm/qw")!.map((i) => i.value), ["qwen-auto", "qwen-fast"]);
	assert.equal(m.getArgumentCompletions!("zzz"), null);
	assert.equal(m.getArgumentCompletions!("qwen-auto"), null, "exact name: Enter submits");
});

test("running tool: elapsed time and last 3 output lines (progress bars collapsed)", () => {
	assert.deepEqual(runningLines("", 4200, 80), { elapsed: "4s", tail: [] });
	const r = runningLines("a\nb\n\nc\n10%\r50%\r90%\n\x1b[32mok\x1b[0m\n", 125_000, 80);
	assert.equal(r.elapsed, "2m05s");
	assert.deepEqual(r.tail, ["c", "90%", "ok"]);
});

test("Windows: mouse reporting is re-sent after terminal start (ConPTY drops the early one)", async () => {
	const { windowsMouseResend } = await import("../src/tui.ts");
	assert.equal(windowsMouseResend({}, "darwin"), "", "macOS: nothing extra");
	assert.equal(windowsMouseResend({}, "linux"), "", "Linux: nothing extra");
	const win = windowsMouseResend({}, "win32");
	assert.match(win, /\x1b\[\?1000h/);
	assert.match(win, /\x1b\[\?1006h/, "SGR encoding");
	assert.match(win, /\x1b\[\?1003h/, "all motion outside multiplexers");
	assert.doesNotMatch(windowsMouseResend({ TMUX: "x" }, "win32"), /\?1003h/, "multiplexers: button motion only, like pi-tui");
});

test("key releases (kitty flag 2) do not fire shortcuts a second time (Ctrl+V pasted twice)", async () => {
	const { isKeyRelease, matchesKey } = await import("@earendil-works/pi-tui");
	const press = "\x1b[118;5u", release = "\x1b[118;5:3u";
	assert.ok(matchesKey(press, "ctrl+v") && matchesKey(release, "ctrl+v"), "both match the binding");
	assert.ok(!isKeyRelease(press) && isKeyRelease(release), "only the release is a release");
	const src = (await import("node:fs")).readFileSync(new URL("../src/tui.ts", import.meta.url), "utf8");
	// The global input listener (the one that drops key releases): no binding is checked before it.
	const at = src.indexOf("isKeyRelease(data)");
	const start = src.lastIndexOf("tui.addInputListener(", at);
	const listener = src.slice(start);
	assert.ok(listener.indexOf("isKeyRelease(data)") < listener.indexOf("isAction(data"), "releases dropped before any binding");
});

test("showError is defined before the transcript replay that calls it (0.9.9 crashed on resume)", async () => {
	const src = (await import("node:fs")).readFileSync(new URL("../src/tui.ts", import.meta.url), "utf8");
	const def = src.indexOf("const showError = (msg: string) => {");
	const firstUse = src.indexOf("showError(m.errorMessage");
	assert.ok(def > 0 && firstUse > 0, "both present");
	assert.ok(def < firstUse, "a resumed session with an old error message is replayed before input handling runs");
});
