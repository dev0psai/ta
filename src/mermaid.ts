// pi's Mermaid rendering: ```mermaid blocks in user/assistant text and summaries become
// Unicode diagrams (lovely-mermaid, the library pi uses). Setting markdown.mermaid:
// "off" | "final" | "streaming" (default streaming). Display only.

import { getCapabilities, Marked } from "@earendil-works/pi-tui";
import { render, toAnsi } from "lovely-mermaid";
import type { Theme } from "./theme.ts";

const parser = new Marked();

const isMermaid = (t: { type: string; lang?: string }) => t.type === "code" && t.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";

/** One diagram row as inline code, so Markdown keeps its spacing (pi's codeSpan). */
function codeSpan(line: string): string {
	const content = line || "\u00a0";
	const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (m) => m[0].length));
	const fence = "`".repeat(longest + 1);
	const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
	return `${fence}${pad}${content}${pad}${fence}`;
}

function themed(art: ReturnType<typeof render> & object, theme: Theme): string[] {
	const fg = (token: string) => {
		const a = theme.fg(token, "x");
		const m = /^\x1b\[([0-9;]+)m/.exec(a);
		return m ? m[1] : "39";
	};
	const links = getCapabilities().hyperlinks;
	const display = {
		...art,
		styled: art.styled.map((row) =>
			row.map((span) => {
				if (span.href === undefined || (links && span.role === "text")) return span;
				const { href: _h, ...rest } = span;
				return rest as typeof span;
			}),
		),
	};
	return toAnsi(display as never, { border: fg("borderMuted"), text: fg("text"), edge: fg("accent"), edgeLabel: fg("text"), title: `1;${fg("accent")}` });
}

export function mermaidMode(ps: Record<string, unknown>): "off" | "final" | "streaming" {
	const m = (ps.markdown as { mermaid?: string } | undefined)?.mermaid;
	return m === "off" || m === "final" ? m : "streaming";
}

/** Replace top-level ```mermaid blocks with diagrams that fit availableWidth. */
export function renderMermaid(markdown: string, o: { mode: "off" | "final" | "streaming"; messageType: string; isStreaming: boolean; availableWidth: number; theme?: Theme }): string {
	if (o.mode === "off" || !["user", "assistant", "summary"].includes(o.messageType) || (o.isStreaming && o.mode !== "streaming")) return markdown;
	if (!markdown.includes("```mermaid") && !markdown.includes("~~~mermaid")) return markdown;
	return parser
		.lexer(markdown)
		.map((token) => {
			if (!isMermaid(token as never)) return token.raw;
			let art: ReturnType<typeof render>;
			try {
				art = render((token as { text: string }).text);
			} catch {
				return token.raw;
			}
			if (!art) return token.raw;
			const warn = (w: string) => `${token.raw}\n${codeSpan(o.theme ? o.theme.fg("warning", w) : w)}  \n`;
			if (!o.isStreaming && art.warnings.length) return warn(`Mermaid diagram not rendered: ${art.warnings[0]}${art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : ""}`);
			if (art.width > o.availableWidth) return o.isStreaming ? token.raw : warn(`Mermaid diagram not rendered: needs ${art.width} columns, ${o.availableWidth} available`);
			const lines = o.theme ? themed(art, o.theme) : art.plain;
			return `${lines.map(codeSpan).join("  \n")}\n`;
		})
		.join("");
}
