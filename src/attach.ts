// Attachments for a prompt, as pi does them:
//  - `@path` arguments / tokens: text files are inlined in <file> blocks,
//    images become image content blocks;
//  - pasted images (Ctrl+V) arrive as raw bytes.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { imageMime } from "./tools.ts";

export type ImageBlock = { type: "image"; data: string; mimeType: string };

const MAX_TEXT = 200_000; // chars of one inlined text file

export function imageBlock(buf: Uint8Array): ImageBlock | undefined {
	const b = Buffer.from(buf);
	const mime = imageMime(b);
	return mime ? { type: "image", data: b.toString("base64"), mimeType: mime } : undefined;
}

/** Resolve "@path" (with ~) against cwd; undefined if it is not an existing file. */
function fileFor(token: string, cwd: string): string | undefined {
	const raw = token.slice(1).replace(/^~(?=\/|$)/, homedir());
	if (!raw) return undefined;
	const p = isAbsolute(raw) ? raw : resolve(cwd, raw);
	try {
		return existsSync(p) && statSync(p).isFile() ? p : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Expand @file references in a prompt. Only tokens that name an existing file
 * are taken (so "@someone" in prose stays as written). Text files are added as
 * <file path="..."> blocks after the prompt; images as image blocks.
 */
export function expandAttachments(text: string, cwd: string): { text: string; images: ImageBlock[]; files: string[] } {
	const images: ImageBlock[] = [];
	const blocks: string[] = [];
	const files: string[] = [];
	const seen = new Set<string>();
	for (const m of text.matchAll(/(^|\s)(@(?:"[^"]+"|\S+))/g)) {
		const token = m[2].replace(/^@"(.*)"$/, "@$1").replace(/[,;:.!?)]+$/, "");
		const p = fileFor(token, cwd);
		if (!p || seen.has(p)) continue;
		seen.add(p);
		const buf = readFileSync(p);
		const img = imageBlock(buf);
		if (img) images.push(img);
		else if (buf.subarray(0, 8000).includes(0)) blocks.push(`<file path="${p}">[binary file, ${buf.length} bytes - not inlined]</file>`);
		else {
			const t = buf.toString("utf8");
			blocks.push(`<file path="${p}">\n${t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}\n…[${t.length - MAX_TEXT} more chars; read the file for the rest]` : t}\n</file>`);
		}
		files.push(p);
	}
	return { text: blocks.length ? `${text}\n\n${blocks.join("\n\n")}` : text, images, files };
}
