// Structured agent events for tsm (the mobile app's live view).
//
// Inside a tsm pane (TSM + TSM_PANE + OSC7577_TOKEN set), the full-screen UI
// keeps one connection to tsm's socket: `tsm.agent.attach` with the pane token,
// then JSON lines both ways on the same socket.
//
//   ta -> tsm   {"type":"event","event":{...pi wire record...}}   (the records of --mode json/rpc)
//               {"type":"hello","sessionId","sessionPath","cwd","model","version"}
//   tsm -> ta   {"type":"command","id","command":{"type":"prompt"|"steer"|"follow_up"|"abort", "message"?}}
//               also get_state, set_model {model}, set_thinking {level}, compact {instructions?}, new_session,
//               set_name {name} (the phone's session options; no picker UI)
//   ta -> tsm   {"type":"command_result","id","ok","error"?,"result"?}
//               {"type":"event","event":{"type":"state",...}} when model, thinking, name or session change
//
// The terminal stays the source of truth: a prompt from the phone goes through
// the same path as typing (it shows in the transcript), so the two never diverge.
// Reconnects with backoff (tsm restarts hand panes over; the socket comes back).
// Off with TA_TSM_EVENTS=0.

import net from "node:net";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { wireEvent } from "./rpc.ts";

export type TsmCommand = { type: string; message?: string; images?: Array<{ type: "image"; data: string; mimeType: string }>; model?: string; level?: string; name?: string; instructions?: string };
/** A command's answer: nothing, or a payload sent back as command_result.result. */
export type TsmCommandHandler = (c: TsmCommand) => Promise<unknown> | unknown;

/** Big tool results are trimmed for the wire: the phone shows a preview, the transcript has the rest. */
const MAX_TEXT = 16_000;

function trimDeep(v: unknown, depth = 0): unknown {
	if (typeof v === "string") return v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}\n… (${v.length - MAX_TEXT} more characters)` : v;
	if (depth > 8 || v === null || typeof v !== "object") return v;
	if (Array.isArray(v)) return v.map((x) => trimDeep(x, depth + 1));
	const o: Record<string, unknown> = {};
	for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
		// Images travel as their own records (the phone fetches them); base64 blobs stay out of the stream.
		if (k === "data" && typeof x === "string" && x.length > 2048 && (v as { type?: string }).type === "image") {
			o[k] = undefined;
			o.omitted = x.length;
			continue;
		}
		o[k] = trimDeep(x, depth + 1);
	}
	return o;
}

/** Wire record for the phone: the event shape, minus per-token noise and huge blobs. */
export function phoneRecord(e: AgentEvent): Record<string, unknown> | undefined {
	const r = wireEvent(e);
	if (!r) return undefined;
	// agent_end carries every message of the run again: the phone already has them.
	if (r.type === "agent_end") return { type: "agent_end" };
	return trimDeep(r) as Record<string, unknown>;
}

export class TsmEvents {
	readonly enabled: boolean;
	private endpoint = "";
	private pane = "";
	private token = "";
	private sock?: net.Socket;
	private connected = false;
	private queue: string[] = [];
	private closed = false;
	private backoff = 500;
	private retry?: NodeJS.Timeout;
	private hello?: Record<string, unknown>;
	onCommand?: TsmCommandHandler;

	/** The pane token this channel was opened with (for a relaunch of ta in the same pane). */
	paneToken(): string | undefined {
		return this.token || undefined;
	}

	constructor(env: NodeJS.ProcessEnv = process.env) {
		this.endpoint = env.TSM ?? "";
		this.pane = env.TSM_PANE ?? "";
		this.token = env.OSC7577_TOKEN ?? "";
		this.enabled = !!this.endpoint && !!this.pane && !!this.token && env.TA_TSM_EVENTS !== "0";
		if (this.enabled) this.connect();
	}

	private connect(): void {
		if (this.closed) return;
		const s = net.createConnection(this.endpoint);
		this.sock = s;
		let buf = "";
		let attached = false;
		s.setNoDelay?.(true);
		s.on("connect", () => {
			s.write(`${JSON.stringify({ id: "ta-attach", method: "tsm.agent.attach", params: { pane: this.pane, token: this.token } })}\n`);
		});
		s.on("data", (d) => {
			buf += d.toString("utf8");
			let nl: number;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				let m: Record<string, unknown>;
				try {
					m = JSON.parse(line) as Record<string, unknown>;
				} catch {
					continue;
				}
				if (!attached) {
					if (m.id === "ta-attach" && !m.error) {
						attached = true;
						this.connected = true;
						this.backoff = 500;
						if (this.hello) s.write(`${JSON.stringify(this.hello)}\n`);
						for (const q of this.queue.splice(0)) s.write(q);
					} else if (m.id === "ta-attach") {
						// Old tsm (no tsm.agent.attach) or a wrong token: stop trying.
						this.closed = true;
						s.destroy();
					}
					continue;
				}
				if (m.type === "command") void this.runCommand(String(m.id ?? ""), (m.command ?? {}) as TsmCommand);
			}
		});
		const down = () => {
			if (this.sock !== s) return;
			this.connected = false;
			this.sock = undefined;
			if (this.closed) return;
			this.retry = setTimeout(() => this.connect(), this.backoff);
			this.retry.unref?.();
			this.backoff = Math.min(this.backoff * 2, 10_000);
		};
		s.on("error", down);
		s.on("close", down);
		s.unref?.();
	}

	private async runCommand(id: string, c: TsmCommand): Promise<void> {
		let ok = true;
		let error: string | undefined;
		let result: unknown;
		try {
			if (!this.onCommand) throw new Error("not ready");
			result = await this.onCommand(c);
		} catch (e) {
			ok = false;
			error = (e as Error).message;
		}
		this.write({ type: "command_result", id, ok, ...(error ? { error } : {}), ...(result !== undefined ? { result } : {}) });
	}

	private write(rec: Record<string, unknown>): void {
		if (!this.enabled || this.closed) return;
		const line = `${JSON.stringify(rec)}\n`;
		if (this.connected && this.sock) this.sock.write(line);
		else {
			// Offline (tsm restarting): keep the latest events, drop the oldest.
			this.queue.push(line);
			if (this.queue.length > 500) this.queue.splice(0, this.queue.length - 500);
		}
	}

	/** Which session this pane runs (sent again after every reconnect). */
	session(info: { sessionId: string; sessionPath: string; cwd: string; model?: string; version?: string; name?: string; images?: boolean }): void {
		this.hello = { type: "hello", ...info };
		if (this.connected && this.sock) this.sock.write(`${JSON.stringify(this.hello)}\n`);
	}

	event(e: AgentEvent): void {
		if (!this.enabled) return;
		// Per-token thinking deltas are noise on a phone; text deltas stream.
		if (e.type === "message_update") {
			const d = e.assistantMessageEvent as { type?: string };
			if (d.type === "thinking_delta" || d.type === "toolcall_delta") return;
		}
		const r = phoneRecord(e);
		if (r) this.write({ type: "event", event: r });
	}

	/** Records that are not agent events (a user message typed in the terminal, state). */
	raw(rec: Record<string, unknown>): void {
		this.write({ type: "event", event: rec });
	}

	close(): void {
		this.closed = true;
		if (this.retry) clearTimeout(this.retry);
		this.sock?.destroy();
	}
}
