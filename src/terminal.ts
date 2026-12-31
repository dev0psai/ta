// Terminal protocols (OSC 7501 status, OSC 7577 resume) for herdr, Rex and herdr-core.
//
// OSC 7501 (program status): working / blocked / done / error / idle.
//   Sent only when the terminal answered the support query, or when
//   TA_PROGRAM_STATUS=1 forces it (PI_PROGRAM_STATUS also works).
// OSC 7577 (program resume): the command that brings this session back,
//   reported only when the terminal set OSC7577_TOKEN.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { HerdrReporter } from "./herdr.ts";

const ESC = "\x1b";
const ST = `${ESC}\\`;

export type Status = "idle" | "working" | "blocked" | "done" | "error";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/** Value charset of OSC 7501 is [A-Za-z0-9_.,+/=-]; messages are base64. */
export function statusSequence(state: Status, opts: { kind?: string; msg?: string; app?: string } = {}): string {
	const pairs = [`state=${state}`, `app=${opts.app ?? "ta"}`];
	if (opts.kind) pairs.push(`kind=${opts.kind}`);
	if (opts.msg) pairs.push(`msg=${b64(opts.msg.split("\n")[0].slice(0, 200))}`);
	return `${ESC}]7501;${pairs.join(":")}${ST}`;
}

/**
 * tsm's relaunch request (tsm 0.5.81+, OSC 7577 `relaunch=`): on this process's next exit, within
 * a minute, tsm starts `argv` in the same pane and folder with the pane's env and token plus `env`.
 * Windows has no execve; without this an /update'd ta stays alive as the new one's waiting parent.
 */
export function relaunchSequence(token: string, argv: string[], env: Record<string, string> = {}): string {
	const keys = [`relaunch=${argv.map(b64).join(",")}`];
	if (Object.keys(env).length) keys.push(`env=${b64(JSON.stringify(env))}`);
	const body = keys.join(":");
	const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
	return `${ESC}]7577;${body}:mac=${mac}${ST}`;
}

/** The pane's tsm can relaunch an agent in place (TERM_PROGRAM=tsm, version 0.5.81 or newer). */
export function tsmCanRelaunch(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.TERM_PROGRAM !== "tsm" || !env.TERM_PROGRAM_VERSION) return false;
	const [a = 0, b = 0, c = 0] = env.TERM_PROGRAM_VERSION.split(".").map((x) => Number.parseInt(x, 10) || 0);
	return a > 0 || b > 5 || (b === 5 && c >= 81);
}

/**
 * OSC 7577 report (Program Resume Protocol): pid, time, argv|clear, cwd, then
 * mac = sha256(<body before ":mac="> + ":" + token) as hex. Plain SHA-256,
 * not HMAC, per the spec. The token itself is never sent.
 */
export function resumeSequence(
	token: string,
	argv: string[] | null,
	opts: { pid?: number; time?: number; cwd?: string } = {},
): string {
	const pid = opts.pid ?? process.pid;
	const time = opts.time ?? Math.floor(Date.now() / 1000);
	const keys = [`pid=${pid}`, `time=${time}`];
	if (argv && argv.length) {
		keys.push(`argv=${argv.map(b64).join(",")}`);
		if (opts.cwd) keys.push(`cwd=${b64(opts.cwd)}`);
	} else keys.push("clear=1");
	const body = keys.join(":");
	const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
	return `${ESC}]7577;${body}:mac=${mac}${ST}`;
}

export class TerminalReporter {
	private static token0?: string;
	/**
	 * The pane's resume token this process started with. It is removed from process.env (children
	 * must not inherit it), so a relaunch of ta itself (/update) has to pass it on explicitly:
	 * without it the reopened ta loses tsm's agent channel and OSC 7577 resume reporting.
	 */
	static paneToken(): string | undefined {
		return TerminalReporter.token0;
	}
	/** herdr socket reporting (herdr 0.9 ignores OSC 7501). */
	readonly herdr: HerdrReporter;
	/** Set by the runtime once the session file exists. */
	session?: { path: () => string; resume: () => string[] };
	private enabled: boolean;
	private token: string | undefined;
	private last = "";
	private out: NodeJS.WriteStream;

	constructor(out: NodeJS.WriteStream = process.stdout, env: NodeJS.ProcessEnv = process.env, mode: "tui" | "print" = "tui") {
		this.out = out;
		// Only the full-screen UI owns the pane (the herdr-agent-state rule).
		// A headless run started inside a pane (a bash tool call, a test, a
		// script) inherits HERDR_PANE_ID but must not report into it: it would
		// mark the parent idle mid-turn and replace its session token.
		this.herdr = new HerdrReporter(mode === "tui" ? env : { ...env, TA_HERDR: "0" });
		const forced = env.TA_PROGRAM_STATUS ?? env.PI_PROGRAM_STATUS;
		// herdr, Rex and hc all accept 7501; without a query round-trip we enable
		// it under those terminals and on an explicit opt-in.
		const known = env.HERDR_ENV === "1" || !!env.REX_BLOCK || !!env.HC_TERMINAL_ID || !!env.OSC7577_TOKEN;
		this.enabled = out.isTTY === true && (forced === "1" || (forced !== "0" && known));
		// Kept per process: a session switch (/new, /resume) builds a new reporter.
		this.token = env.OSC7577_TOKEN ?? TerminalReporter.token0;
		TerminalReporter.token0 = this.token;
		// Like pi: child processes must not inherit the resume token.
		delete env.OSC7577_TOKEN;
	}

	/** OSC 9;4 tab progress (Ghostty, Windows Terminal, iTerm2, WezTerm): spinner while working. */
	progress = false;
	private progressOn = false;

	status(state: Status, opts: { kind?: string; msg?: string } = {}): void {
		if (this.progress && this.out.isTTY) {
			const on = state === "working";
			if (on !== this.progressOn) {
				this.progressOn = on;
				// 3 = indeterminate, 0 = clear; 2 = error state for a failed run.
				this.out.write(on ? "\x1b]9;4;3;0\x07" : state === "error" ? "\x1b]9;4;2;100\x07" : "\x1b]9;4;0;0\x07");
			}
		}
		if (this.herdr.enabled) {
			const path = this.session?.path();
			if (path && existsSync(path)) {
				if (this.reportedPath !== path) {
					this.reportedPath = path;
					void this.herdr.session(path, this.session!.resume());
				}
			}
			// herdr has no "done"/"error": both are idle there (it marks done itself).
			// The working message is what it is doing ("bash npm test"); herdr and tsm show it.
			void this.herdr.state(state === "working" ? "working" : state === "blocked" ? "blocked" : "idle", state === "blocked" || state === "working" ? opts.msg : undefined);
		}
		if (!this.enabled) return;
		const seq = statusSequence(state, opts);
		if (seq === this.last) return;
		this.last = seq;
		this.out.write(seq);
	}

	private reportedPath?: string;

	/** Report how to bring this session back (argv), or clear it (null). */
	resume(argv: string[] | null, cwd = process.cwd()): void {
		if (argv === null && this.herdr.enabled) void this.herdr.release();
		if (!this.token || !this.out.isTTY) return;
		this.out.write(resumeSequence(this.token, argv, { cwd }));
	}
}
