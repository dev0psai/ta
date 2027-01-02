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

/** What one phone message may carry: the relay takes 900,000 characters per sealed message. */
export const PHONE_MAX_IMAGES = 4;
export const PHONE_MAX_IMAGE_CHARS = 600_000;

/** The pictures of a phone command, checked; the type comes from the bytes, not from the sender. */
export function phoneImages(v: unknown): ImageBlock[] {
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v)) throw new Error("images must be a list");
	if (v.length > PHONE_MAX_IMAGES) throw new Error(`at most ${PHONE_MAX_IMAGES} images per message`);
	const data = v.map((x) => (x as { data?: unknown } | null)?.data);
	if (data.some((d) => typeof d !== "string" || !d)) throw new Error("an image has no data");
	if ((data as string[]).reduce((n, d) => n + d.length, 0) > PHONE_MAX_IMAGE_CHARS) throw new Error(`images too big: at most ${PHONE_MAX_IMAGE_CHARS} base64 characters in total`);
	return (data as string[]).map((d) => {
		const img = imageBlock(Buffer.from(d, "base64"));
		if (!img || !["image/jpeg", "image/png", "image/webp"].includes(img.mimeType)) throw new Error("images must be JPEG, PNG or WebP");
		return img;
	});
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
 * The leading path of a prompt that starts with one (a file dragged into the terminal: macOS
 * terminals paste "/Users/me/My\\ Photo.jpg" with backslash escapes, others quote it). Returns the
 * unescaped path when it names an existing file or folder, else undefined.
 */
export function leadingPath(text: string, cwd: string): string | undefined {
	const t = text.trimStart();
	let raw: string | undefined;
	const q = /^(['"])(.+?)\1/.exec(t);
	if (q) raw = q[2];
	else {
		const m = /^((?:\\.|[^\s\\])+)/.exec(t);
		raw = m?.[1].replace(/\\(.)/g, "$1");
	}
	if (!raw || !/^(\/|~\/)/.test(raw)) return undefined;
	const p = raw.replace(/^~(?=\/)/, homedir());
	const abs = isAbsolute(p) ? p : resolve(cwd, p);
	try {
		return existsSync(abs) ? abs : undefined;
	} catch {
		return undefined;
	}
}

/** Paths of existing image files written bare in a prompt (dragged in, pasted), with escapes undone. */
function bareImagePaths(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/(?:^|\s)(['"]?)((?:\/|~\/)(?:\\.|[^\s\\'"])+)\1/g)) {
		const p = m[2].replace(/\\(.)/g, "$1").replace(/^~(?=\/)/, homedir()).replace(/[,;:!?)]+$/, "");
		if (!/\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(p)) continue;
		try {
			if (existsSync(p) && statSync(p).isFile()) out.push(p);
		} catch {}
	}
	return out;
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
	// Image files written as a bare path (dragged into the terminal) are attached too, like @file:
	// the model cannot open a local image from a path in text.
	for (const p of bareImagePaths(text)) {
		if (seen.has(p)) continue;
		seen.add(p);
		const img = imageBlock(readFileSync(p));
		if (!img) continue;
		images.push(img);
		files.push(p);
	}
	return { text: blocks.length ? `${text}\n\n${blocks.join("\n\n")}` : text, images, files };
}
