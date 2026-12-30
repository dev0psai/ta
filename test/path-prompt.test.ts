// A prompt that starts with a file path (dragged into the terminal) is a prompt, not "/command",
// and an image path in it is attached like @file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandAttachments, leadingPath } from "../src/attach.ts";

// 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// Unix only: a Windows path never starts with "/" (no clash with slash commands), and "\\" is its
// separator, not an escape.
const unix = process.platform !== "win32";

test("leadingPath: an existing file at the start is a path; commands and missing paths are not", { skip: !unix }, () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-path-"));
	const img = join(dir, "photo_2026-12-30_21-12-00.jpg");
	writeFileSync(img, PNG);
	const spaced = join(dir, "My Photo.png");
	writeFileSync(spaced, PNG);
	assert.equal(leadingPath(`${img} what is on this photo?`, dir), img);
	assert.equal(leadingPath(`${spaced.replace(/ /g, "\\ ")} describe it`, dir), spaced, "backslash-escaped spaces (macOS drag and drop)");
	assert.equal(leadingPath(`'${spaced}' describe it`, dir), spaced, "quoted path");
	assert.equal(leadingPath(`${dir} list it`, dir), dir, "a folder counts too");
	assert.equal(leadingPath("/model main", dir), undefined, "a command stays a command");
	assert.equal(leadingPath("/nonexistent/file.jpg hi", dir), undefined);
});

test("expandAttachments: a bare image path is attached as an image", { skip: !unix }, () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-path-"));
	const img = join(dir, "My Photo.png");
	writeFileSync(img, PNG);
	const r = expandAttachments(`${img.replace(/ /g, "\\ ")} what is this?`, dir);
	assert.equal(r.images.length, 1);
	assert.equal(r.images[0].mimeType, "image/png");
	assert.deepEqual(r.files, [img]);
	const none = expandAttachments("/model main", dir);
	assert.equal(none.images.length, 0);
});
