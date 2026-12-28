// herdr pane integration over its socket API, the same calls pi's
// herdr-agent-state extension makes: pane.report_agent_session (which session
// file this pane runs) and pane.report_agent (working / blocked / idle), with
// resume_argv so herdr can bring the session back after a restart.
// herdr 0.9.x does not read OSC 7501, so under herdr this is how status shows.
// Active only when HERDR_ENV=1 with HERDR_SOCKET_PATH and HERDR_PANE_ID set.

import { appendFileSync } from "node:fs";
import net from "node:net";

export type HerdrState = "working" | "blocked" | "idle";

export class HerdrReporter {
	readonly enabled: boolean;
	private endpoint?: string;
	private pane?: string;
	private seq = Date.now() * 1000;
	private sessionPath?: string;
	private resume?: string[];
	private chain: Promise<void> = Promise.resolve();
	private last?: string;
	private source = "herdr:tim-agent";

	constructor(env: NodeJS.ProcessEnv = process.env) {
		const sock = env.HERDR_SOCKET_PATH;
		this.pane = env.HERDR_PANE_ID;
		this.enabled = env.HERDR_ENV === "1" && !!sock && !!this.pane && env.TIM_AGENT_HERDR !== "0";
		if (sock) this.endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${sock}` : sock;
	}

	private send(method: string, params: Record<string, unknown>): Promise<void> {
		if (!this.enabled) return Promise.resolve();
		if (process.env.TIM_AGENT_HERDR_LOG) {
			try {
				appendFileSync(process.env.TIM_AGENT_HERDR_LOG, `${new Date().toISOString()} ${method} ${JSON.stringify(params).slice(0, 160)}\n`);
			} catch {}
		}
		const body = `${JSON.stringify({ id: `${this.source}:${Date.now()}:${Math.random().toString(36).slice(2)}`, method, params: { pane_id: this.pane, source: this.source, agent: "tim-agent", seq: ++this.seq, ...params } })}\n`;
		const attempt = (ms: number) =>
			new Promise<boolean>((resolve) => {
				let done = false;
				const s = net.createConnection(this.endpoint!);
				const fin = (ok: boolean) => {
					if (done) return;
					done = true;
					clearTimeout(t);
					s.destroy();
					resolve(ok);
				};
				const t = setTimeout(() => fin(false), ms);
				t.unref?.();
				s.on("error", () => fin(false));
				s.on("connect", () => s.write(body));
				s.on("data", () => fin(true));
				s.on("end", () => fin(false));
			});
		// Ordered delivery: a late "working" must never overwrite "idle".
		this.chain = this.chain.then(async () => {
			if (!(await attempt(500))) await attempt(1500);
		});
		return this.chain;
	}

	/**
	 * herdr keeps agent_session only for its built-in agents (herdr:pi and
	 * friends), so the session id also goes out as metadata tokens, which
	 * herdr shows on the pane for any agent: tokens.session (uuid) and
	 * tokens.session_file (file name). pi-sessiond and the dial read those.
	 */
	session(path: string, resumeArgv: string[]): Promise<void> {
		this.sessionPath = path;
		this.resume = resumeArgv;
		const file = path.split(/[\\/]/).pop() ?? "";
		const id = file.replace(/\.jsonl$/i, "").split("_").pop() ?? "";
		void this.send("pane.report_agent_session", { agent_session_path: path });
		return this.send("pane.report_metadata", { tokens: { session: id.slice(0, 80), session_file: file.slice(0, 80) } });
	}

	state(state: HerdrState, message?: string): Promise<void> {
		const key = `${state}:${message ?? ""}`;
		if (key === this.last) return this.chain;
		this.last = key;
		return this.send("pane.report_agent", {
			state,
			message,
			...(this.sessionPath ? { agent_session_path: this.sessionPath } : {}),
			...(this.resume ? { resume_argv: this.resume } : {}),
		});
	}

	/** Deliberate quit: herdr should not resume this pane. */
	release(): Promise<void> {
		return this.send("pane.release_agent", {});
	}

	flush(): Promise<void> {
		return this.chain;
	}
}

/**
 * Session files that pi has open in herdr panes on this machine, from herdr's
 * agent.list (pi's herdr-agent-state reports agent_session for every pane).
 * Empty when herdr is not running or does not answer within `ms`.
 */
export function piSessionsInHerdr(env: NodeJS.ProcessEnv = process.env, ms = 1500): Promise<Array<{ path: string; pane: string }>> {
	const sock = env.HERDR_SOCKET_PATH;
	if (!sock) return Promise.resolve([]);
	const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${sock}` : sock;
	return new Promise((resolve) => {
		let buf = "";
		let done = false;
		const s = net.createConnection(endpoint);
		const fin = (v: Array<{ path: string; pane: string }>) => {
			if (done) return;
			done = true;
			clearTimeout(t);
			s.destroy();
			resolve(v);
		};
		const t = setTimeout(() => fin([]), ms);
		t.unref?.();
		s.on("error", () => fin([]));
		s.on("connect", () => s.write(`${JSON.stringify({ id: `tim-agent:list:${Date.now()}`, method: "agent.list", params: {} })}\n`));
		s.on("data", (d) => {
			buf += d;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			try {
				const agents = (JSON.parse(buf.slice(0, nl)).result?.agents ?? []) as Array<{ agent?: string; pane_id?: string; agent_session?: { value?: string } }>;
				fin(agents.filter((a) => a.agent === "pi" && a.agent_session?.value).map((a) => ({ path: a.agent_session!.value!, pane: a.pane_id ?? "?" })));
			} catch {
				fin([]);
			}
		});
	});
}
