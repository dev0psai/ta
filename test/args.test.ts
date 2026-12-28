import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/args.ts";

test("print, model and session flags", () => {
	const a = parseArgs(["-p", "fix it", "-m", "glm-5.3", "--session", "01a2"]);
	assert.equal(a.print, "fix it");
	assert.equal(a.model, "glm-5.3");
	assert.equal(a.session, "01a2");
});

test("help and version", () => {
	assert.equal(parseArgs(["--help"]).help, true);
	assert.equal(parseArgs(["-v"]).version, true);
});

test("missing value is an error", () => {
	assert.throws(() => parseArgs(["-p"]), /needs a value/);
});

test("unknown option is an error; unknown --flags wait for extensions (pi.registerFlag)", () => {
	assert.throws(() => parseArgs(["-Z"]), /unknown option/);
	assert.deepEqual(parseArgs(["--plan", "--tag=blue", "--mode-x", "fast", "do it now"]).extFlags, { plan: true, tag: "blue", "mode-x": "fast" });
});

test("-y is --yes, --compact is separate", async () => {
	const { parseArgs } = await import("../src/args.ts");
	const a = parseArgs(["-y"]);
	assert.equal(a.yes, true);
	assert.notEqual(a.compact, true);
	const b = parseArgs(["--session", "abc", "--compact"]);
	assert.equal(b.compact, true);
	assert.equal(b.yes, false);
});
