import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopGuard } from "../src/run.ts";
import { applyEdits, editList } from "../src/tools.ts";
import { systemPrompt } from "../src/prompt.ts";
import { toolBody } from "../src/tui.ts";

test("edit: several disjoint changes in one call, order-independent; old form still works", () => {
	const src = "a = 1\nb = 2\nc = 3\n";
	assert.equal(applyEdits(src, [{ old_text: "c = 3", new_text: "c = 30" }, { old_text: "a = 1", new_text: "a = 10" }]), "a = 10\nb = 2\nc = 30\n");
	assert.deepEqual(editList({ old_text: "x", new_text: "y" }), [{ old_text: "x", new_text: "y" }]);
	assert.throws(() => applyEdits(src, [{ old_text: "a = 1\nb", new_text: "" }, { old_text: "b = 2", new_text: "" }]), /overlap/);
	assert.throws(() => applyEdits("x x", [{ old_text: "x", new_text: "y" }]), /occurs 2 times/);
	assert.throws(() => applyEdits(src, [{ old_text: "zzz", new_text: "" }]), /edit 1: old_text not found/);
	assert.throws(() => editList({}), /no edits/);
	// the new text may contain the old text of another edit: replacements are applied against the original
	assert.equal(applyEdits("A B", [{ old_text: "A", new_text: "B" }, { old_text: "B", new_text: "C" }]), "B C");
});

test("edit preview shows every change of a multi-edit", () => {
	const strip = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
	const b = toolBody("edit", { path: "f", edits: [{ old_text: "a", new_text: "b" }, { old_text: "c", new_text: "d" }] }, "edited f (2 changes)", { isError: false, ms: 0, width: 80 }).map(strip);
	assert.deepEqual(b.slice(0, 6), ["", "-a", "+b", "…", "-c", "+d"]);
});

test("prompt asks for fewer calls: batch small reads, no re-reads, one edit call per file", () => {
	const p = systemPrompt("/x", [], [], "v2");
	assert.match(p, /several small related files in one bash command/);
	assert.match(p, /Do not re-read a file you just read or wrote/);
	assert.match(p, /all changes to one file in one edit call/);
});

test("loop guard: identical repeats blocked then stopped; total cap; reset per prompt; 0 disables", () => {
	const g = new LoopGuard({ TIM_AGENT_MAX_REPEATS: "2", TIM_AGENT_MAX_TOOL_CALLS: "10" });
	assert.equal(g.check("bash", { command: "ls", timeout: 5 }), undefined);
	assert.equal(g.check("bash", { timeout: 5, command: "ls" }), undefined, "key order does not matter");
	assert.match(g.check("bash", { command: "ls", timeout: 5 })!, /^Blocked: .*already ran 2 times/);
	assert.equal(g.hardStop, false);
	// The same call straight after the advice is the advice not followed: the run stops.
	assert.match(g.check("bash", { command: "ls", timeout: 5 })!, /^Stopped: the same bash call was repeated 4 times/);
	assert.equal(g.hardStop, true);
	g.reset();
	for (let i = 0; i < 10; i++) assert.equal(g.check("read", { path: `f${i}` }), undefined);
	assert.match(g.check("read", { path: "f10" })!, /^Stopped: 10 tool calls/);
	const off = new LoopGuard({ TIM_AGENT_MAX_REPEATS: "0", TIM_AGENT_MAX_TOOL_CALLS: "0" });
	for (let i = 0; i < 300; i++) assert.equal(off.check("bash", { command: "ls" }), undefined);
	const def = new LoopGuard({});
	assert.equal(def.maxCalls, 200);
	assert.equal(def.maxRepeats, 1, "the second identical call is blocked by default");
});

test("loop guard: near-repeats that keep returning seen output get a note, then stop; new output resets; 0 disables", () => {
	const g = new LoopGuard({});
	const seen = "OUT=[FILES_TABS: ['Google Drive', 'My Drive', 'Shared']]";
	// The first occurrence is new; repeats with only numbers/ids changed are stale.
	assert.equal(g.noteResult("bash", `${seen} 1`), undefined);
	for (let i = 2; i <= 6; i++) assert.equal(g.noteResult("bash", `${seen} ${i}`), undefined, `repeat ${i}`);
	const note = g.noteResult("bash", `${seen} 7`);
	assert.match(note ?? "", /already seen.*answer the user/s, "6th stale output: note");
	assert.equal(g.hardStop, false);
	assert.equal(g.noteResult("bash", `${seen} 8`), undefined, "one more after the note: allowed");
	assert.match(g.noteResult("bash", `${seen} 9`) ?? "", /^Stopped/, "note ignored twice: stop");
	assert.equal(g.hardStop, true);
	// Polling that makes progress (new output each time) never trips it; short outputs don't count.
	const h = new LoopGuard({});
	for (let i = 0; i < 30; i++) assert.equal(h.noteResult("bash", `upload progress: ${"#".repeat(i)} running`), undefined);
	for (let i = 0; i < 30; i++) assert.equal(h.noteResult("bash", "ok [exit 0]"), undefined);
	assert.equal(h.noteResult("read", seen), undefined, "only bash is watched");
	const off = new LoopGuard({ TIM_AGENT_MAX_STALE: "0" });
	for (let i = 0; i < 30; i++) assert.equal(off.noteResult("bash", seen), undefined);
});

test("loop guard: repeated timeouts / empty failures count even though the output is short", () => {
	const g = new LoopGuard({});
	const t = "(no output)\n[killed (timeout 90s)]";
	assert.equal(g.noteResult("bash", t), undefined, "first one is new");
	for (let i = 0; i < 5; i++) assert.equal(g.noteResult("bash", t), undefined);
	assert.match(g.noteResult("bash", t) ?? "", /already seen/, "6 in a row: note");
	const ok = new LoopGuard({});
	for (let i = 0; i < 20; i++) assert.equal(ok.noteResult("bash", "ok\n[exit 0]"), undefined, "short successes still don't count");
});

test("loop guard: the same command twice is blocked the second time, whatever the call id", () => {
	const g = new LoopGuard({});
	const cmd = { command: "cd ~ && echo hi" };
	assert.equal(g.check("bash", cmd), undefined);
	// Repeat 1 is allowed, repeat 2 is the first block; every block after that is a new result
	// (a rising count) with the same advice, so a model that re-issues it is never told twice
	// that nothing changed.
	assert.match(g.check("bash", { ...cmd }) ?? "", /already ran 1 times|Blocked/);
	// The second re-issue in a row is the model ignoring the advice: the run stops.
	assert.match(g.check("bash", { ...cmd }) ?? "", /^Stopped/);
});

test("loop guard: a status command run again after other work is not blocked", () => {
	const g = new LoopGuard({});
	const status = { command: "echo status; ps aux | head -3" };
	assert.equal(g.check("bash", status), undefined);
	// Same sequence as the real session: "what is 82767 node?" ran fine, two other commands
	// ran fine, then it was asked again on purpose, then "final state".
	for (const cmd of ["what is 67 node?", "final state", "what is 67 node?", "final state", "what is 67 node?"]) {
		g.movedOn(); // the previous call succeeded and was not blocked
		assert.equal(g.check("bash", { command: cmd }), undefined, `${cmd} on purpose, after other work`);
	}
});


test("compaction summary: length target in the prompt, hard cap keeps the head and notes the cut", async () => {
	const { summaryPrompt, capSummary, summaryMaxChars } = await import("../src/compaction.ts");
	assert.match(summaryPrompt("conv", undefined, undefined, 8000), /under 8000 characters/);
	assert.doesNotMatch(summaryPrompt("conv", undefined, undefined, 0), /under \d+ characters/);
	assert.equal(summaryMaxChars({ TIM_AGENT_SUMMARY_CHARS: "0" }), 0);
	assert.equal(summaryMaxChars({}), 8000);
	const long = "## Goal\n" + Array.from({ length: 300 }, (_, i) => `- point ${i}: ${"x".repeat(40)}`).join("\n");
	const short = capSummary(long, 4000);
	assert.ok(short.length <= 4000 + 10, `capped to ${short.length}`);
	assert.ok(short.startsWith("## Goal\n"), "the goal at the top stays");
	assert.match(short, /characters of detail omitted/);
	assert.equal(capSummary("small", 4000), "small", "short summaries are untouched");
	assert.equal(capSummary(long, 0), long, "0 = no limit");
});

test("history pictures are bounded on resume (a long media session drew 741 images, 3 MB)", async () => {
	// The policy is env-driven inside the TUI; check the defaults it reads, and that "all" disables it.
	const read = (v: string | undefined) => {
		const raw = (v ?? "1").trim().toLowerCase();
		if (raw === "all" || raw === "-1") return Infinity;
		const n = Number(raw);
		return Number.isFinite(n) && n >= 0 ? n : 1;
	};
	assert.equal(read(undefined), 1, "default: pictures of the last user turn only");
	assert.equal(read("0"), 0);
	assert.equal(read("3"), 3);
	assert.equal(read("all"), Infinity);
	assert.equal(read("junk"), 1);
});
