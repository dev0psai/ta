// read must attach images (not dump bytes as text) and refuse other binaries;
// the TUI preview must never print raw binary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTools, imageMime } from "../src/tools.ts";
import { looksBinary, toolBody } from "../src/tui.ts";

const dir = mkdtempSync(join(tmpdir(), "ta-read-"));
const read = makeTools(dir).find((t) => t.name === "read")!;
// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("read: PNG becomes an image block", async () => {
	writeFileSync(join(dir, "a.png"), PNG);
	const r = (await read.execute("x", { path: "a.png" })) as { content: Array<{ type: string; mimeType?: string; data?: string; text?: string }> };
	assert.equal(r.content[0].text, "Read image file [image/png]");
	assert.equal(r.content[1].type, "image");
	assert.equal(r.content[1].mimeType, "image/png");
	assert.equal(Buffer.from(r.content[1].data!, "base64").length, PNG.length);
});

test("read: JPEG magic detected", () => {
	assert.equal(imageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), "image/jpeg");
	assert.equal(imageMime(Buffer.from("hello world")), undefined);
});

test("read: other binary is refused, text still works", async () => {
	writeFileSync(join(dir, "b.bin"), Buffer.from([1, 2, 0, 3, 0, 0, 255]));
	const r = (await read.execute("x", { path: "b.bin" })) as { content: Array<{ text: string }> };
	assert.match(r.content[0].text, /^\[binary file, 7 bytes/);
	writeFileSync(join(dir, "t.txt"), "one\ntwo\n");
	const t = (await read.execute("x", { path: "t.txt" })) as { content: Array<{ text: string }> };
	assert.match(t.content[0].text, /^one\ntwo/);
});

test("tool preview: binary output is summarised, control bytes never reach the screen", () => {
	const junk = PNG.toString("utf8").repeat(20);
	assert.ok(looksBinary(junk));
	assert.ok(!looksBinary("normal output\nwith lines"));
	const body = toolBody("bash", { command: "cat x.png" }, junk, { isError: false, ms: 10, width: 80 }).join("\n");
	assert.match(body, /binary output/);
	const mixed = toolBody("bash", { command: "x" }, "ok line\x1b[2J\x07end", { isError: false, ms: 10, width: 80 }).join("\n");
	assert.ok(!mixed.includes("\x1b[2J") && !mixed.includes("\x07"));
});
