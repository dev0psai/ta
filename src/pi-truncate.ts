// pi's tool-output truncation helpers (core/tools/truncate): the values extensions import from
// "@earendil-works/pi-coding-agent" to cap what their own tools return. Same limits and result
// shape as pi's.
export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const GREP_MAX_LINE_LENGTH = 500; // Max chars per grep match line

function splitLinesForCounting(content: string): string[] {
	if (content.length === 0) return [];
	const lines = content.split("\n");
	if (content.endsWith("\n")) lines.pop();
	return lines;
}
const isBlankLine = (line: string) => line.trim().length === 0;

/** Format bytes as human-readable size. */
export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export interface TruncationResult {
	content: string;
	truncated: boolean;
	truncatedBy: "lines" | "bytes" | null;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	lastLinePartial: boolean;
	firstLineExceedsLimit: boolean;
	maxLines: number;
	maxBytes: number;
}

function result(content: string, o: { truncated: boolean; truncatedBy: "lines" | "bytes" | null; totalLines: number; totalBytes: number; lastLinePartial?: boolean; firstLineExceedsLimit?: boolean; maxLines: number; maxBytes: number }): TruncationResult {
	return { content, truncated: o.truncated, truncatedBy: o.truncatedBy, totalLines: o.totalLines, totalBytes: o.totalBytes, outputLines: content.length ? content.split("\n").length : 0, outputBytes: Buffer.byteLength(content, "utf-8"), lastLinePartial: o.lastLinePartial ?? false, firstLineExceedsLimit: o.firstLineExceedsLimit ?? false, maxLines: o.maxLines, maxBytes: o.maxBytes };
}

/** Keep the first N lines/bytes (file reads). Never returns partial lines. */
export function truncateHead(content: string, options: { maxLines?: number; maxBytes?: number } = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;
	if (totalLines <= maxLines && totalBytes <= maxBytes) return result(content, { truncated: false, truncatedBy: null, totalLines, totalBytes, maxLines, maxBytes });
	if (lines.length > 0) {
		const firstLineBytes = Buffer.byteLength(lines[0]!, "utf-8");
		if (firstLineBytes > maxBytes) return result("", { truncated: true, truncatedBy: "bytes", totalLines, totalBytes, firstLineExceedsLimit: true, maxLines, maxBytes });
	}
	const kept: string[] = [];
	let bytes = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	for (let i = 0; i < lines.length && kept.length < maxLines; i++) {
		const lineBytes = Buffer.byteLength(lines[i]!, "utf-8") + (i > 0 ? 1 : 0);
		if (bytes + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}
		kept.push(lines[i]!);
		bytes += lineBytes;
	}
	if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = "lines";
	return result(kept.join("\n"), { truncated: true, truncatedBy, totalLines, totalBytes, maxLines, maxBytes });
}

/** Keep the last N lines/bytes (command output). May return a partial first line. */
export function truncateTail(content: string, options: { maxLines?: number; maxBytes?: number } = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;
	if (totalLines <= maxLines && totalBytes <= maxBytes) return result(content, { truncated: false, truncatedBy: null, totalLines, totalBytes, maxLines, maxBytes });
	const kept: string[] = [];
	let bytes = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;
	for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
		const line = lines[i]!;
		const lineBytes = Buffer.byteLength(line, "utf-8") + (kept.length > 0 ? 1 : 0);
		if (bytes + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			const remaining = maxBytes - bytes - (kept.length > 0 ? 1 : 0);
			if (kept.length === 0 || (!isBlankLine(line) && kept.every(isBlankLine) && remaining > 0)) {
				const part = truncateToBytesFromEnd(line, remaining);
				kept.unshift(part);
				bytes += lineBytes - Buffer.byteLength(line, "utf-8") + Buffer.byteLength(part, "utf-8");
				lastLinePartial = true;
			}
			break;
		}
		kept.unshift(line);
		bytes += lineBytes;
	}
	if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = "lines";
	return result(kept.join("\n"), { truncated: true, truncatedBy, totalLines, totalBytes, lastLinePartial, maxLines, maxBytes });
}

function truncateToBytesFromEnd(str: string, maxBytes: number): string {
	const buf = Buffer.from(str, "utf-8");
	if (buf.length <= maxBytes) return str;
	// Keep whole UTF-8 characters: a lead byte is followed by 10xxxxxx continuation bytes.
	let end = buf.length;
	let kept = 0;
	while (end > 0 && kept < maxBytes) {
		end--;
		while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
		kept++;
	}
	return buf.subarray(end).toString("utf-8");
}

/** One line cut to a character limit, with an ellipsis when it was longer. */
export function truncateLine(line: string, maxChars: number = GREP_MAX_LINE_LENGTH): string {
	return line.length <= maxChars ? line : `${line.slice(0, maxChars)}…`;
}
