// Windows inside tsm: ConPTY drops APC, so Kitty graphics are wrapped as OSC 7578;k;<base64>.
import { test } from "node:test";
import assert from "node:assert/strict";
import { wrapKittyForConpty } from "../src/tui.ts";

test("Kitty APCs become OSC 7578;k;<base64 of the body>, other text untouched", () => {
	const png = "iVBORw0KGgoAAAANSUhEUg";
	const out = wrapKittyForConpty(`a\x1b_Ga=T,f=100,i=5,m=1;${png}\x1b\\b\x1b_Gm=0;QUFB\x1b\\c`);
	const parts = [...out.matchAll(/\x1b\]7578;k;([A-Za-z0-9+/=]+)\x07/g)].map((m) => Buffer.from(m[1], "base64").toString("latin1"));
	assert.deepEqual(parts, [`Ga=T,f=100,i=5,m=1;${png}`, "Gm=0;QUFB"]);
	assert.equal(out.replace(/\x1b\]7578;k;[A-Za-z0-9+/=]+\x07/g, ""), "abc", "text around kept");
	assert.doesNotMatch(out, /\x1b_/, "no APC left");
});

test("text without pictures passes through unchanged", () => {
	const s = "\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07";
	assert.equal(wrapKittyForConpty(s), s);
});

test("a picture right after a cursor move carries that cell (ConPTY can reorder the move)", () => {
	const out = wrapKittyForConpty("\x1b[12;3H\x1b_Ga=p,i=7,c=10,r=4\x1b\\");
	const m = /\x1b\[12;3H\x1b\]7578;k@12,3;([A-Za-z0-9+/=]+)\x07/.exec(out);
	assert.ok(m, JSON.stringify(out));
	assert.equal(Buffer.from(m![1], "base64").toString("latin1"), "Ga=p,i=7,c=10,r=4");
});
