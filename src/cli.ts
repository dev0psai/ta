#!/usr/bin/env -S node --max-semi-space-size=1
// --max-semi-space-size=1: V8's default young generation (16-32 MB semi-spaces) mostly holds
// garbage for an interactive agent; 1 MB cuts RSS ~30% (59 MB session: 475 -> 335 MB), startup
// +0.05 s. Same flag tsm's server uses. env -S works on macOS/Linux; Windows uses npm's shim.
// ta CLI: headless (-p) and a plain interactive loop.

import "./env-names.ts"; // first: TA_* -> TA_*, ~/.config/ta
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { type Args as BaseArgs, HELP, parseArgs } from "./args.ts";

type Args = BaseArgs & { sessionStore?: SessionStore };
import { Runtime } from "./run.ts";
import { runTui } from "./tui.ts";
import { REPO, watchUpdates } from "./update.ts";
import { expandAttachments } from "./attach.ts";
import { listSessions } from "./commands.ts";
import { agentDir, loadCatalog, modelsPath, piSettings, refOf, sessionsRoot } from "./config.ts";
import { thinkingUnexpressed, toModel } from "./model.ts";
import { cwdDirName, findSessionFile, SessionStore } from "./session.ts";
import { jsonlWriter, machineHooks, rpcCommand } from "./rpc.ts";
import * as pkgs from "./packages.ts";
import { exportSession } from "./commands.ts";
import { isStrangeError } from "./bugreport.ts";
import { parseJson } from "./jsonfile.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const tty = process.stderr.isTTY === true;
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const red = (s: string) => (tty ? `\x1b[31m${s}\x1b[0m` : s);

function version(): string {
	const pkg = parseJson(readFileSync(join(HERE, "..", "package.json"), "utf8")) as { version: string };
	return pkg.version;
}

/** Progress on stderr; stdout carries only the answer (headless) or the chat. */
function activity(stream: NodeJS.WriteStream, interactive: boolean) {
	return (e: AgentEvent) => {
		if (e.type === "tool_execution_start") {
			const a = e.args as Record<string, unknown>;
			const what = e.toolName === "bash" ? String(a.command ?? "") : String(a.path ?? "");
			stream.write(dim(`  ${e.toolName} ${what.split("\n")[0].slice(0, 160)}\n`));
		} else if (e.type === "message_update" && interactive) {
			const d = e.assistantMessageEvent as { type: string; delta?: string };
			if (d.type === "text_delta" && d.delta) process.stdout.write(d.delta);
		} else if (e.type === "message_end" && interactive && e.message.role === "assistant") {
			const m = e.message as { content: Array<{ type: string }>; stopReason?: string; errorMessage?: string };
			if (m.content.some((c) => c.type === "text")) process.stdout.write("\n");
			if (m.stopReason === "error") stream.write(red(`error: ${m.errorMessage}\n`));
		}
	};
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/** One status line per compaction, on stderr. */
const onCompaction = (e: { phase: string; tokensBefore?: number; tokensAfter?: number; messages?: number; error?: string }) => {
	const k = (n?: number) => `${Math.round((n ?? 0) / 1000)}k`;
	if (e.phase === "start") process.stderr.write(dim(`compacting ${e.messages} messages (${k(e.tokensBefore)} tokens)…\n`));
	else if (e.phase === "done") process.stderr.write(dim(`compacted ${k(e.tokensBefore)} → ${k(e.tokensAfter)} tokens\n`));
	else process.stderr.write(red(`compaction failed: ${e.error}\n`));
};
const onRetry = (e: { attempt: number; max: number; delayMs: number; error: string }) =>
	process.stderr.write(dim(`retrying ${e.attempt}/${e.max} in ${Math.round(e.delayMs / 1000)}s: ${e.error}\n`));

/** Options every mode shares, from the flags (session choice, tools, prompt, feature switches). */
export function runOptions(args: Args) {
	return {
		onNotice: (m: string) => process.stderr.write(`ta: ${m}\n`),
		cwd: process.cwd(),
		model: args.model,
		thinking: args.thinking,
		session: args.session,
		sessionStore: args.sessionStore,
		name: args.name,
		yes: args.yes,
		noSession: args.noSession,
		tools: args.tools,
		excludeTools: args.excludeTools,
		appendSystemPrompt: args.appendSystemPrompt,
		systemPrompt: args.systemPrompt,
		noTools: args.noTools,
		noBuiltinTools: args.noBuiltinTools,
		extensions: args.extensions,
		extFlags: args.extFlags,
		skillPaths: args.skills,
		promptTemplates: args.promptTemplates,
		noPromptTemplates: args.noPromptTemplates,
		apiKey: args.apiKey,
		sessionId: args.sessionId,
		noMcp: args.noMcp,
		noExtensions: args.noExtensions,
		noSkills: args.noSkills,
		noContextFiles: args.noContextFiles,
	};
}

/**
 * --continue / --fork: turn them into a concrete session before anything opens.
 * --continue takes this folder's newest session (a fresh one if there is none).
 */
function resolveSessionFlags(args: Args): void {
	const root = sessionsRoot();
	if (args.continue && !args.session) {
		const last = listSessions(root, process.cwd(), { dirName: cwdDirName(process.cwd()), limit: 1 })[0];
		if (last) args.session = last.id;
	}
	if (args.fork) {
		const file = findSessionFile(root, args.fork);
		if (!file) throw new Error(`session ${args.fork} not found`);
		args.sessionStore = SessionStore.copyBranch(SessionStore.open(file), root, process.cwd());
		args.session = undefined;
	}
}

/** --export <file> [output]: a session file (path or id) to HTML, then exit (pi). */
function exportFile(file: string, output?: string): number {
	const path = existsSync(file) ? resolve(file) : findSessionFile(sessionsRoot(), file);
	if (!path) {
		process.stderr.write(`ta: session ${file} not found\n`);
		return 1;
	}
	const s = SessionStore.open(path);
	const target = exportSession({ cwd: process.cwd(), id: s.id, name: s.settings().name, sessionPath: path, branch: s.branch(), target: output ?? basename(path).replace(/\.jsonl$/, ".html") });
	process.stdout.write(`${target}\n`);
	return 0;
}

/**
 * Read one line from the terminal. `secret` hides the input (an API key, a token). No readline while
 * reading: an open readline interface leaves the tty in cooked mode, so a "hidden" answer would still
 * echo (and land in the pane's scrollback). Non-TTY input (pipes, tests) is read as a plain line.
 */
async function askLine(prompt: string, secret = false): Promise<string | undefined> {
	const stdin = process.stdin;
	if (!stdin.isTTY) {
		const { createInterface } = await import("node:readline/promises");
		const rl = createInterface({ input: stdin });
		const v = (await rl.question("")).trim();
		rl.close();
		return v || undefined;
	}
	process.stdout.write(prompt);
	stdin.setRawMode(true);
	stdin.resume();
	return await new Promise<string | undefined>((resolve) => {
		let buf = "";
		const finish = (v: string | undefined) => {
			stdin.off("data", onData);
			if (stdin.isTTY) stdin.setRawMode(false);
			stdin.pause();
			process.stdout.write("\n");
			resolve(v);
		};
		const onData = (d: Buffer) => {
			for (const ch of d.toString("utf8")) {
				if (ch === "\r" || ch === "\n") return finish(buf.trim() || undefined);
				if (ch === "\u0003" || ch === "\u001b") return finish(undefined); // Ctrl+C / Esc
				if (ch === "\u007f" || ch === "\b") {
					if (buf) {
						buf = buf.slice(0, -1);
						if (!secret) process.stdout.write("\b \b");
					}
					continue;
				}
				if (ch >= " ") {
					buf += ch;
					if (!secret) process.stdout.write(ch);
				}
			}
		};
		stdin.on("data", onData);
	});
}

/** --list-models [search]: every usable provider in models.json, plus what the LiteLLM proxy serves. */
async function listModels(search: string | true): Promise<number> {
	const path = modelsPath(process.env);
	if (!existsSync(path)) {
		// No models.json: a clean machine (nothing to list yet) or a machine that only signed in
		// (pi-ai providers in auth.json, or a llama.cpp server from /login llama.cpp).
		const { signedInBuiltins } = await import("./run.ts");
		const signedIn: Array<{ id: string; models: Array<{ id: string; contextWindow?: number }> }> = await signedInBuiltins(process.env).catch(() => []);
		const llama = await (await import("./llama.ts")).llamaProvider(process.env).catch(() => undefined);
		if (llama) signedIn.push({ id: "llama.cpp", models: llama.models });
		if (!signedIn.length) {
			process.stdout.write(`no models.json at ${path}\nadd a provider to it (README, "First run"), or sign in with:\n  ta auth login            (lists the providers)\n  ta auth login <provider>  e.g. anthropic, openai-codex, google\n`);
			return 1;
		}
		const q = search === true ? "" : search.toLowerCase();
		process.stdout.write(`no models.json at ${path}; signed in (auth.json):\n`);
		for (const b of signedIn) {
			const rows = b.models.filter((m) => !q || `${b.id}/${m.id}`.toLowerCase().includes(q));
			for (const m of rows) process.stdout.write(`  ${b.id}/${m.id}${m.contextWindow ? `  ${Math.round(m.contextWindow / 1000)}k` : ""}\n`);
		}
		return 0;
	}
	const cat = loadCatalog(path);
	const q = search === true ? "" : search.toLowerCase();
	const match = (ref: string) => !q || ref.toLowerCase().includes(q);
	for (const [id, p] of Object.entries(cat.providers)) {
		const rows = p.models.filter((m) => match(refOf(id, m.id)));
		if (!rows.length) continue;
		// "thinking not sent": a reasoning model whose level never reaches the server (see thinkingUnexpressed).
		const noThink = (m: (typeof rows)[number]) => !!thinkingUnexpressed(toModel(p, m, id) as never);
		process.stdout.write(`${id} (${p.api}, ${p.baseUrl}):\n${rows.map((m) => `  ${refOf(id, m.id)}${m.contextWindow ? `  ${Math.round(m.contextWindow / 1000)}k` : ""}${noThink(m) ? "  (thinking level not sent: set compat.thinkingFormat)" : ""}`).join("\n")}\n`);
	}
	for (const s of cat.skipped) process.stdout.write(dim(`(skipped ${s.id}: ${s.reason})\n`));
	const p = cat.providers.litellm;
	try {
		const { Runtime: R } = await import("./run.ts");
		const rt = await R.create({ ...runOptions({ ...parseArgs([]), noSession: true, noExtensions: true, noMcp: true }), mode: "print" });
		const extra = (await rt.routerModels()).filter((id) => !p.models.some((m) => m.id === id)).filter(match);
		if (extra.length) process.stdout.write(`proxy only:\n${extra.map((id) => `  ${id}`).join("\n")}\n`);
	} catch (e) {
		process.stderr.write(dim(`(proxy model list unavailable: ${(e as Error).message})\n`));
	}
	return 0;
}

/** Messages given on the command line, with @file attachments. */
function startupMessages(args: Args): Array<{ text: string; images: ReturnType<typeof expandAttachments>["images"] }> {
	const files = args.rest.filter((r) => r.startsWith("@"));
	const msgs = args.rest.filter((r) => !r.startsWith("@"));
	if (!files.length && !msgs.length) return [];
	const out = (msgs.length ? msgs : [""]).map((m) => ({ text: m, images: [] as ReturnType<typeof expandAttachments>["images"] }));
	// Files attach to the first message (pi).
	const att = expandAttachments(`${out[0].text} ${files.join(" ")}`.trim(), process.cwd());
	out[0] = { text: att.text.replace(/^\s*(@\S+\s*)+/, "").trim() || att.text, images: att.images };
	return out;
}

/** --mode json: session header, then every event of the run, then exit. */
async function jsonMode(args: Args): Promise<number> {
	const emit = jsonlWriter();
	const raw = args.print === "-" ? await readStdin() : [args.print, ...args.rest.filter((r) => !r.startsWith("@"))].filter(Boolean).join(" ");
	const att = expandAttachments([raw, ...args.rest.filter((r) => r.startsWith("@"))].filter(Boolean).join(" "), process.cwd());
	const rt = await Runtime.create({ ...runOptions(args), ...machineHooks(emit), log: (m) => process.env.TA_DEBUG && process.stderr.write(`${m}\n`), mode: "print" });
	emit(rt.session.header as unknown as Record<string, unknown>);
	await rt.prompt(att.text, att.images);
	emit({ type: "agent_settled", aborted: (rt.agent.state.messages.at(-1) as { stopReason?: string } | undefined)?.stopReason === "aborted" });
	await rt.shutdown();
	const last = rt.agent.state.messages.at(-1) as { stopReason?: string } | undefined;
	return last?.stopReason === "error" ? 1 : 0;
}

/** --mode rpc: commands on stdin (LF-framed JSON), responses and events on stdout. */
async function rpcMode(args: Args): Promise<number> {
	if (args.rest.some((r) => r.startsWith("@"))) {
		process.stderr.write("ta: rpc mode does not take @file arguments; send them in a prompt command\n");
		return 2;
	}
	const emit = jsonlWriter();
	const opts = { ...runOptions(args), ...machineHooks(emit), log: (m: string) => process.env.TA_DEBUG && process.stderr.write(`${m}\n`), mode: "print" as const };
	let rt = await Runtime.create(opts);
	let run: Promise<unknown> | undefined;
	const running = () => run !== undefined;
	const startRun = (p: Promise<unknown>) => {
		run = p
			.catch((e) => emit({ type: "extension_error", error: (e as Error).message }))
			.finally(() => {
				run = undefined;
				emit({ type: "agent_settled", aborted: (rt.agent.state.messages.at(-1) as { stopReason?: string } | undefined)?.stopReason === "aborted" });
			});
	};
	const handle = async (line: string) => {
		let cmd: Record<string, unknown>;
		try {
			cmd = JSON.parse(line);
		} catch (e) {
			emit({ type: "response", command: "parse", success: false, error: `Failed to parse command: ${(e as Error).message}` });
			return;
		}
		const id = typeof cmd.id === "string" ? { id: cmd.id } : {};
		try {
			const r = await rpcCommand(rt, cmd, {
				emit,
				running,
				startRun,
				newSession: async () => {
					await rt.close();
					rt = await Runtime.create({ ...opts, session: undefined, sessionStore: undefined });
					return rt;
				},
				exportHtml: (path) => exportSession({ cwd: process.cwd(), id: rt.session.id, name: rt.session.settings().name, sessionPath: rt.session.path, branch: rt.session.branch(), target: path }),
				// switch_session / fork / clone: session_before_switch / session_before_fork may cancel
				// (as in the TUI), then this process continues in the other session.
				switchTo: async (o, reason, position) => {
					if (running()) throw new Error("a prompt is running; abort it first");
					const prev = rt;
					if (prev.plugins) {
						const ev = reason === "fork" ? "session_before_fork" : "session_before_switch";
						const payload = reason === "fork" ? { entryId: prev.session.leafId, position: position ?? "at" } : { reason, targetSessionFile: o.sessionFile };
						if ((await prev.plugins.emit(ev, payload)).some((r) => (r as { cancel?: boolean } | undefined)?.cancel)) {
							o.sessionStore?.discard();
							return { cancelled: true, text: "" };
						}
					}
					await prev.close({ reason, targetSessionFile: o.sessionStore?.path ?? o.sessionFile });
					rt = await Runtime.create({ ...opts, session: o.sessionFile, sessionStore: o.sessionStore, startReason: reason, previousSessionFile: prev.session.path });
					return { cancelled: false, text: "" };
				},
			});
			emit({ ...id, ...r });
		} catch (e) {
			emit({ ...id, type: "response", command: String(cmd.type ?? ""), success: false, error: (e as Error).message });
		}
	};
	// Split on LF only (not readline: U+2028/2029 are valid inside JSON strings).
	let buf = "";
	const pending: Promise<void>[] = [];
	for await (const chunk of process.stdin) {
		buf += chunk.toString("utf8");
		let i: number;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i).replace(/\r$/, "");
			buf = buf.slice(i + 1);
			if (line.trim()) pending.push(handle(line));
		}
	}
	if (buf.trim()) pending.push(handle(buf));
	// stdin closed: orderly shutdown once queued commands and the running prompt finish.
	await Promise.all(pending);
	if (run) await run;
	await rt.shutdown();
	return 0;
}

async function headless(args: Args): Promise<number> {
	const raw = args.print === "-" ? await readStdin() : (args.print ?? "");
	const att = expandAttachments([raw, ...args.rest].filter(Boolean).join(" "), process.cwd());
	const task = att.text;
	const rt = await Runtime.create({
		...runOptions(args),
		onEvent: activity(process.stderr, false),
		log: (m) => process.env.TA_DEBUG && process.stderr.write(dim(`${m}\n`)),
		onCompaction,
		onRetry,
		mode: "print",
	});
	if (args.compact) {
		// `-p "<focus>" --compact`: compact the resumed session, no prompt.
		const ok = await rt.maybeCompact(undefined, { force: true, focus: task.trim() || undefined });
		process.stderr.write(dim(`session ${rt.session.id} (${ok ? "compacted" : "nothing to compact"})\n`));
		return ok ? 0 : 1;
	}
	const answer = await rt.prompt(task, att.images);
	process.stdout.write(`${answer}\n`);
	await rt.shutdown();
	process.stderr.write(dim(`session ${rt.session.id} (${rt.modelId})\n`));
	const last = rt.agent.state.messages.at(-1) as { stopReason?: string; errorMessage?: string } | undefined;
	// Show the provider's error, as pi does (quota, auth, unknown model...).
	if (last?.stopReason === "error") process.stderr.write(`${last.errorMessage ?? "request failed"}\n`);
	return last?.stopReason === "error" ? 1 : 0;
}

async function interactive(args: Args): Promise<number> {
	const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
	// Queue lines: rl.question drops input typed (or piped) while no question is pending.
	const lines: string[] = [];
	const waiters: Array<(l: string | null) => void> = [];
	let closed = false;
	rl.on("line", (l) => (waiters.length ? waiters.shift()!(l) : lines.push(l)));
	rl.on("close", () => {
		closed = true;
		while (waiters.length) waiters.shift()!(null);
	});
	const ask = (prompt: string): Promise<string | null> => {
		if (lines.length) return Promise.resolve(lines.shift()!);
		if (closed) return Promise.resolve(null);
		rl.setPrompt(prompt);
		rl.prompt();
		return new Promise((r) => waiters.push(r));
	};
	const confirm = async (q: string) => /^y(es)?$/i.test(((await ask(`${q} [y/N] `)) ?? "").trim());
	let rt = await Runtime.create({
		...runOptions(args),
		confirm,
		onEvent: activity(process.stderr, true),
		onCompaction,
		onRetry,
		mode: "print",
		ownsPane: true,
	});
	process.stderr.write(dim(`ta ${version()} · ${rt.modelId} · session ${rt.session.id.slice(0, 8)} · /quit to exit\n`));
	rt.reporter.status("idle");
	watchUpdates(version(), (u) => process.stderr.write(`\x1b[33m${u.notice}\x1b[39m\n`));
	// Esc/Ctrl-C during a run aborts the run instead of exiting.
	let running = false;
	process.on("SIGINT", () => {
		if (running) rt.abort();
		else {
			rt.reporter.resume(null);
			process.exit(0);
		}
	});
	for (;;) {
		const got = await ask("› ");
		if (got === null) break; // stdin closed
		const line = got.trim();
		if (!line) continue;
		if (line === "/quit" || line === "/exit") break;
		if (line.startsWith("/name ")) {
			rt.session.setName(line.slice(6).trim());
			continue;
		}
		if (line === "/session") {
			process.stderr.write(`${rt.session.id}  ${rt.session.path}\n`);
			continue;
		}
		if (line === "/compact" || line.startsWith("/compact ")) {
			running = true;
			rt.reporter.status("working", { msg: "compacting" });
			const ok = await rt.maybeCompact(undefined, { force: true, focus: line.slice(8).trim() || undefined });
			rt.reporter.status("idle");
			running = false;
			if (!ok) process.stderr.write(dim("nothing to compact\n"));
			continue;
		}
		if (line === "/context") {
			const w = rt.agent.state.model.contextWindow;
			const t = rt.contextTokens();
			process.stderr.write(dim(`${Math.round(t / 1000)}k / ${Math.round(w / 1000)}k tokens · compacts above ${Math.round((w - rt.compaction.reserveTokens) / 1000)}k\n`));
			continue;
		}
		if (line.startsWith("/model ")) {
			rt.setModel(line.slice(7).trim());
			process.stderr.write(dim(`model ${rt.modelId}\n`));
			continue;
		}
		running = true;
		try {
			await rt.prompt(line);
		} catch (e) {
			process.stderr.write(red(`error: ${(e as Error).message}\n`));
		} finally {
			running = false;
		}
	}
	// A deliberate quit: the terminal should not resume this session.
	rt.reporter.resume(null);
	rl.close();
	return 0;
}

/** Package commands: ta install|remove|list. */
function packageCommand(argv: string[]): number | undefined {
	const [sub, ...rest] = argv;
	if (!["install", "remove", "uninstall", "list"].includes(sub ?? "")) return undefined;
	const P = pkgs;
	if (sub === "list") {
		const src = P.listSources();
		process.stdout.write(src.length ? `${src.map((s) => `${s}  →  ${P.specFor(s)}`).join("\n")}\n` : "no packages installed (ta install npm:<name> | git:<repo> | <path>)\n");
		return 0;
	}
	const source = rest.find((r) => !r.startsWith("-"));
	if (!source) {
		process.stderr.write(`usage: ta ${sub} <npm:name[@ver] | git:host/path[@ref] | https://… | path>\n`);
		return 2;
	}
	try {
		const spec = sub === "install" ? P.install(source) : P.remove(source);
		process.stdout.write(`${sub === "install" ? "installed and enabled" : "removed"}: ${source} (${spec})\n`);
		return 0;
	} catch (e) {
		const err = e as Error & { stderr?: string };
		process.stderr.write(`ta ${sub}: ${(err.stderr || err.message).trim()}\n`);
		return 1;
	}
}

/**
 * Flags that are process-wide settings become env variables before anything reads them,
 * so every module (and every process a tool starts) sees the same value, as in pi.
 */
export function applyProcessFlags(args: Args, env: NodeJS.ProcessEnv = process.env): void {
	// --agent-dir wins over every variable naming the data folder (and reaches child processes).
	if (args.agentDir) env.TA_AGENT_DIR = env.PI_CODING_AGENT_DIR = resolve(args.agentDir.replace(/^~(?=$|\/)/, homedir()));
	if (args.agentDir) delete env.TA_PI_DIR;
	if (args.sessionDir) env.TA_SESSION_DIR = resolve(args.sessionDir.replace(/^~(?=$|\/)/, homedir()));
	if (args.offline) env.PI_OFFLINE = "1";
	if (args.approve !== undefined) env.TA_TRUST = args.approve ? "1" : "0";
	if (args.useTheme) env.TA_THEME = args.useTheme;
	if (args.themes.length) env.TA_THEME_PATHS = args.themes.map((t) => resolve(t.replace(/^~(?=$|\/)/, homedir()))).join(delimiter);
	if (args.noThemes) env.TA_NO_THEMES = "1";
	if (args.verbose) env.TA_VERBOSE = "1";
	if (args.models) env.TA_SCOPED_MODELS = args.models;
	// terminal.* settings feed the overrides pi-tui reads (env wins).
	const t = (piSettings(env).terminal ?? {}) as { hyperlinks?: boolean | string; trueColor?: boolean | string; images?: string | false };
	const tri = (v: unknown) => (v === true ? "1" : v === false ? "0" : v === "auto" ? "auto" : undefined);
	if (env.PI_HYPERLINKS === undefined && tri(t.hyperlinks)) env.PI_HYPERLINKS = tri(t.hyperlinks);
	if (env.PI_TRUE_COLOR === undefined && tri(t.trueColor)) env.PI_TRUE_COLOR = tri(t.trueColor);
	if (env.PI_IMAGE_PROTOCOL === undefined && t.images !== undefined) env.PI_IMAGE_PROTOCOL = t.images === false ? "none" : String(t.images);
}

async function main(argv: string[]): Promise<number> {
	// --agent-dir works with subcommands too (pi): take it out before the package commands look.
	const ad = argv.indexOf("--agent-dir");
	if (ad >= 0 && argv[ad + 1]) {
		process.env.TA_AGENT_DIR = process.env.PI_CODING_AGENT_DIR = resolve(argv[ad + 1].replace(/^~(?=$|\/)/, homedir()));
		delete process.env.TA_PI_DIR;
		argv = [...argv.slice(0, ad), ...argv.slice(ad + 2)];
	}
	const pc = packageCommand(argv);
	if (pc !== undefined) return pc;
	if (argv[0] === "mcp") return (await import("./mcp-cli.ts")).mcpCommand(argv.slice(1));
	if (argv[0] === "config") return (await import("./config-cli.ts")).configCommand(argv.slice(1));
	if (argv[0] === "auth") {
		// auth login <provider> [--api-key] | logout <provider> | list: auth.json in the data folder.
		const a = await import("./auth.ts");
		const [verb, id] = [argv[1], argv.slice(2).find((x) => !x.startsWith("-"))];
		try {
			if (verb === "logout" && id) {
				process.stdout.write((await a.logoutProvider(id)) ? `${id}: signed out\n` : `${id}: nothing stored\n`);
				return 0;
			}
			if (verb === "login" && id && argv.includes("--key-stdin")) {
				// Scripts and secret managers: `ta-secret google | ta auth login google --key-stdin`.
				// The key is read from stdin (never an argument, so it is not in ps or shell history).
				const chunks: Buffer[] = [];
				for await (const c of process.stdin) chunks.push(c as Buffer);
				const key = Buffer.concat(chunks).toString("utf8").trim();
				if (!key) throw new Error("--key-stdin: no key on stdin");
				const name = await a.loginProvider(
					id,
					{
						say: () => {},
						ask: async (_m, secret) => {
							if (!secret) throw new Error(`--key-stdin: this provider asks more than an API key; run \`ta auth login ${id}\` in a terminal`);
							return key;
						},
						choose: async () => {
							throw new Error(`--key-stdin: this provider needs a choice; run \`ta auth login ${id}\` in a terminal`);
						},
						open: () => {},
					},
					{ apiKey: true },
				);
				process.stdout.write(`${name}: signed in (${a.authPath()})\n`);
				return 0;
			}
			if (verb === "login" && id) {
				if (!process.stdin.isTTY) throw new Error("login needs an interactive terminal (or pipe a key: ta auth login <provider> --key-stdin)");
				{
					const name = await a.loginProvider(id, {
						say: (t) => process.stdout.write(`${t}\n`),
						ask: async (m, secret) => await askLine(`${m} `, !!secret),
						choose: async (m, opts) => {
							opts.forEach((o, i) => process.stdout.write(`  ${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ""}\n`));
							const v = Number((await askLine(`${m} [1-${opts.length}] `)) ?? "");
							return opts[v - 1]?.id;
						},
						open: (url) => {
							if (argv.includes("--no-browser")) return;
							const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
							spawn(cmd, process.platform === "win32" ? ["/c", "start", "", url] : [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
						},
					}, { apiKey: argv.includes("--api-key") });
					process.stdout.write(`${name}: signed in (${a.authPath()})\n`);
				}
				return 0;
			}
			const list = await a.loginChoices();
			process.stdout.write(`${list.map((p) => `${p.signedIn ? "●" : "○"} ${p.id.padEnd(28)} ${p.name}${p.signedIn ? ` (${p.signedIn})` : ""}`).join("\n")}\n\nusage: ta auth login <provider> [--api-key] [--no-browser] [--key-stdin] | logout <provider>\n`);
			return 0;
		} catch (e) {
			process.stderr.write(red(`ta auth: ${(e as Error).message}\n`));
			return 1;
		}
	}
	if (argv[0] === "update") {
		// update: install the latest release into every ta install on PATH.
		const { selfUpdate } = await import("./selfupdate.ts");
		try {
			const r = await selfUpdate(version(), { force: argv.includes("--force"), exiting: true, log: (m) => process.stderr.write(dim(`${m}\n`)) });
			if (!r) {
				process.stdout.write(`ta ${version()} is the latest release (--force reinstalls)\n`);
				return 0;
			}
			for (const [p, err] of Object.entries(r.failed)) process.stderr.write(red(`${p}: ${err}\n`));
			if (r.installed.length) process.stdout.write(`ta ${r.from} → ${r.to}: ${r.installed.join(", ")}\n`);
			return Object.keys(r.failed).length ? 1 : 0;
		} catch (e) {
			process.stderr.write(`ta update: ${(e as Error).message}\n`);
			return 1;
		}
	}
	let args: Args;
	try {
		args = parseArgs(argv);
	} catch (e) {
		process.stderr.write(`ta: ${(e as Error).message}\n`);
		return 2;
	}
	applyProcessFlags(args);
	await import("./http.ts").then((m) => m.configureHttp()).catch((e) => process.stderr.write(`ta: http settings: ${(e as Error).message}\n`));
	if (args.tuiMode) process.env.TA_TUI_MODE = args.tuiMode;
	if (args.version) {
		process.stdout.write(`ta ${version()}\n`);
		return 0;
	}
	if (args.help) {
		process.stdout.write(HELP);
		return 0;
	}
	try {
		if (args.listModels) return await listModels(args.listModels);
		if (args.export) return exportFile(args.export.file, args.export.output);
		resolveSessionFlags(args);
		if (args.mode === "rpc") return await rpcMode(args);
		if (args.mode === "json") return await jsonMode(args);
		if (args.print !== undefined || args.compact) return await headless(args);
		// Full-screen UI on a real terminal; the line loop for pipes and TA_UI=plain.
		if (process.stdin.isTTY && process.stdout.isTTY && process.env.TA_UI !== "plain") {
			return await runTui({ ...runOptions(args), startup: startupMessages(args), resumePicker: args.resume && !args.session && !args.sessionStore }, version());
		}
		return await interactive(args);
	} catch (e) {
		const msg = (e as Error).message ?? String(e);
		process.stderr.write(`ta: ${msg}\n`);
		// A crash that is not a known user/environment error may be a ta bug: say where to report it.
		if (isStrangeError(msg)) process.stderr.write(`this looks like a bug in ta: run /bug in a session, or open https://github.com/${REPO}/issues/new\n`);
		return 1;
	}
}

// Last-resort handlers: an exception outside any await would otherwise print a bare stack.
const crash = (e: unknown) => {
	const msg = (e as Error)?.message ?? String(e);
	process.stderr.write(`ta: internal error: ${msg}\n`);
	if (isStrangeError(msg)) process.stderr.write(`this looks like a bug in ta: run /bug in a session, or open https://github.com/${REPO}/issues/new\n`);
	process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

main(process.argv.slice(2)).then((code) => {
	process.exitCode = code;
	// pi-tui keeps stdin/timers referenced after stop(); exit explicitly.
	setTimeout(() => process.exit(code), 50).unref();
});
