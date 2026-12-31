// /bug: a report a user can post as a public GitHub issue (or save to a file). Diagnostics are
// collected automatically, secrets and home paths are redacted, and the user sees exactly what
// will be posted before anything leaves the machine.
import { homedir } from "node:os";
import { REPO } from "./update.ts";

/** Replace things that must never be posted: known secret shapes, bearer tokens, the home path. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env, secrets: string[] = []): string {
	let s = text;
	for (const sec of secrets) {
		if (sec && sec.length >= 8) s = s.split(sec).join("[key]");
	}
	const patterns: RegExp[] = [
		/\bsk-[A-Za-z0-9_-]{12,}/g,
		/\bgh[pousr]_[A-Za-z0-9]{16,}/g,
		/\bgithub_pat_[A-Za-z0-9_]{20,}/g,
		/\bxai-[A-Za-z0-9_-]{12,}/g,
		/\bAIza[0-9A-Za-z_-]{25,}/g,
		/\bgsk_[A-Za-z0-9]{20,}/g,
		/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
		/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
		/\b((?:api[_-]?key|apikey|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi,
		/(\/\/)[^/\s:@]+:[^/\s@]+@/g,
	];
	for (const re of patterns) s = s.replace(re, (m, p1?: string) => (p1 !== undefined && typeof p1 === "string" ? `${p1}[redacted]` : "[redacted]"));
	const home = env.HOME || env.USERPROFILE || homedir();
	if (home && home.length > 1) s = s.split(home).join("~");
	return s;
}

/**
 * Does an error message look like a bug in ta (or a broken install) rather than something the user
 * or the model can fix? Unknown errors count as strange: better one extra /bug hint than a silent
 * failure. Known user/environment cases (auth, quota, context overflow, network, aborts) do not.
 */
export function isStrangeError(message: string): boolean {
	const m = (message ?? "").toLowerCase();
	if (!m.trim()) return false;
	const known = [
		// Configuration and file-system problems are the user's files, not ta's code. A missing
		// *module* is the exception: that is a broken install or a deleted keg, a ta problem.
		/(?!.*cannot find module).*(invalid json|unexpected token .*json|expected property name|no providers defined|no usable provider|provider .* not found|enoent|eacces|eperm|enotdir)/,
		/\b(400|401|403|404|408|409|413|422|429)\b/,
		/context.?(length|window)|too many tokens|maximum context|prompt is too long|max_tokens|token limit|exceeds? .*(limit|maximum)/,
		/rate.?limit|quota|insufficient|credit|billing|payment|usage limit|too many requests/,
		/econnrefused|econnreset|etimedout|enotfound|eai_again|ehostunreach|enetunreach|ecconn|fetch failed|network|socket hang up|connection (error|closed|reset|refused)|timed out|timeout/,
		/abort|cancel/,
		/api.?key|unauthorized|not logged in|auth login|authentication/,
		/no such model|model .* not found|unknown model|provider .* not found|provider .* is not configured|not found in .*models\.json/,
		/already open in another|session .* is open/,
		/no session|session .* not found/,
	];
	return !known.some((re) => re.test(m));
}

export interface BugReportInput {
	version: string;
	description?: string;
	lastError?: string;
	model?: string;
	provider?: string;
	thinking?: string;
	plugins?: string[];
	transcript?: string;
	env?: NodeJS.ProcessEnv;
	secrets?: string[];
	node?: string;
	platform?: string;
	arch?: string;
}

/** Markdown report: what happened, environment, last error, recent transcript (all redacted). */
export function buildBugReport(o: BugReportInput): string {
	const env = o.env ?? process.env;
	const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);
	const desc = (o.description || "(describe the problem here)").trim();
	const envLines = [
		`- ta ${o.version}, node ${o.node ?? process.version}, ${o.platform ?? process.platform}/${o.arch ?? process.arch}`,
		o.model || o.provider ? `- model: ${[o.provider, o.model].filter(Boolean).join("/")}${o.thinking ? `, thinking: ${o.thinking}` : ""}` : undefined,
		o.plugins?.length ? `- plugins: ${o.plugins.join(", ")}` : undefined,
		`- terminal: TERM=${env.TERM ?? "?"}${env.TMUX ? ", tmux" : ""}${env.TSM_PANE ? ", tsm" : ""}`,
	].filter(Boolean);
	const parts = [`### What happened\n${desc}`, `### Environment\n${envLines.join("\n")}`];
	if (o.lastError?.trim()) parts.push(`### Last error\n\`\`\`\n${cut(o.lastError.trim(), 1500)}\n\`\`\``);
	if (o.transcript?.trim()) parts.push(`### Recent transcript\n\`\`\`\n${cut(o.transcript.trim(), 3000)}\n\`\`\``);
	return redact(parts.join("\n\n"), env, o.secrets ?? []);
}

/** Plain-text tail of the last messages of a session, for the report (roles, text only). */
export function transcriptTail(messages: unknown[], maxMessages = 8, perMessage = 400): string {
	const out: string[] = [];
	for (const msg of messages.slice(-maxMessages)) {
		const m = msg as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
		if (m.role === "system") continue; // the system prompt is not part of the problem
		let text = "";
		if (typeof m.content === "string") text = m.content;
		else if (Array.isArray(m.content)) {
			text = m.content
				.map((b) => {
					const x = b as { type?: string; text?: string; name?: string };
					if (x.type === "text") return x.text ?? "";
					if (x.type === "toolCall" || x.type === "tool_use") return `[tool ${x.name ?? "?"}]`;
					return "";
				})
				.filter(Boolean)
				.join("\n");
		}
		if (m.stopReason === "error") text = `${text}\nerror: ${m.errorMessage ?? "unknown"}`.trim();
		if (!text.trim()) continue;
		out.push(`${(m.role ?? "?").toUpperCase()}: ${text.length > perMessage ? `${text.slice(0, perMessage)}…` : text}`);
	}
	return out.join("\n\n");
}

/** Title for the GitHub issue. */
export function bugTitle(description: string, version: string): string {
	const line = (description || "").trim().split("\n")[0].slice(0, 80);
	return line || `bug report from ta ${version}`;
}

/** Where a saved report goes when it cannot be posted (no gh). */
export function reportFile(cwd: string, stamp: string): string {
	return `${cwd}/ta-bug-report-${stamp}.md`;
}

export { REPO };
