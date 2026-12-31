// Machine modes on stdout, one JSON object per line (strict LF framing):
//
//   --mode json   session header, then the run's events, then exit.
//   --mode rpc    long-lived: commands on stdin, { type:"response" } records and
//                 the same events on stdout. The subset of commands that maps to
//                 ta (see RPC_COMMANDS). No @file arguments in rpc mode.
//
// Event shapes: agent_start, turn_start, message_start/
// update/end (update is delta-only: no cumulative message / partial), turn_end,
// tool_execution_*, agent_end, agent_settled, compaction_*, auto_retry_*.

import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Runtime } from "./run.ts";
import { homeProvider } from "./home.ts";
import { SessionStore } from "./session.ts";
import { sessionsRoot } from "./config.ts";

export type Emit = (record: Record<string, unknown>) => void;

/** stdout writer with LF framing; diagnostics never go here. */
export function jsonlWriter(out: NodeJS.WritableStream = process.stdout): Emit {
	return (r) => out.write(`${JSON.stringify(r)}\n`);
}

/** Agent event -> wire record (message_update without cumulative fields). */
export function wireEvent(e: AgentEvent): Record<string, unknown> | undefined {
	switch (e.type) {
		case "message_update": {
			const { partial: _p, ...ev } = (e.assistantMessageEvent ?? {}) as Record<string, unknown>;
			const usage = (e.message as { usage?: unknown } | undefined)?.usage;
			return { type: "message_update", ...(usage ? { usage } : {}), assistantMessageEvent: ev };
		}
		case "agent_end":
			return { type: "agent_end", messages: e.messages, willRetry: false };
		case "tool_execution_update": {
			const { partialResult, ...rest } = e as unknown as Record<string, unknown>;
			return { ...rest, partialResult };
		}
		default:
			return e as unknown as Record<string, unknown>;
	}
}

/** Runtime options that route events to the emitter (used for both modes). */
export function machineHooks(emit: Emit) {
	return {
		onEvent: (e: AgentEvent) => {
			const r = wireEvent(e);
			if (r) emit(r);
		},
		onCompaction: (e: { phase: string; tokensBefore?: number; tokensAfter?: number; error?: string }) =>
			emit(e.phase === "start" ? { type: "compaction_start", reason: "threshold" } : e.phase === "done" ? { type: "compaction_end", tokensBefore: e.tokensBefore, tokensAfter: e.tokensAfter, aborted: false } : { type: "compaction_end", aborted: false, errorMessage: e.error }),
		onRetry: (e: { attempt: number; max: number; delayMs: number; error: string }) => emit({ type: "auto_retry_start", attempt: e.attempt, maxAttempts: e.max, delayMs: e.delayMs, errorMessage: e.error }),
	};
}

function modelObject(rt: Runtime, ref = rt.modelId) {
	if (ref === rt.modelId) return { ...(rt.agent.state.model as unknown as Record<string, unknown>) };
	const { provider, spec } = rt.resolveRef(ref);
	return { provider, id: spec.id, name: spec.name ?? spec.id, ...(spec.contextWindow ? { contextWindow: spec.contextWindow } : {}) };
}

function text(m: AgentMessage | undefined): string {
	const c = (m as { content?: unknown } | undefined)?.content;
	return typeof c === "string" ? c : ((c as Array<{ type: string; text?: string }>) ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

export const RPC_COMMANDS = [
	"prompt",
	"steer",
	"follow_up",
	"abort",
	"clear_queue",
	"new_session",
	"get_state",
	"get_messages",
	"set_model",
	"cycle_model",
	"get_available_models",
	"set_thinking_level",
	"cycle_thinking_level",
	"get_available_thinking_levels",
	"set_steering_mode",
	"set_follow_up_mode",
	"compact",
	"get_session_stats",
	"get_last_assistant_text",
	"set_session_name",
	"get_commands",
	"export_html",
	"get_entries",
	"bash",
	"abort_bash",
	// pi 1.10: compaction and retry switches, session tree and navigation.
	"set_auto_compaction",
	"set_auto_retry",
	"abort_retry",
	"switch_session",
	"fork",
	"clone",
	"get_fork_messages",
	"get_tree",
] as const;

/** The running rpc `bash` command, for abort_bash. */
let bashAbort: AbortController | undefined;
let bashRun: ReturnType<Runtime["userBash"]> | undefined;

/**
 * Handle one rpc command. Returns the response record (without id). `prompt`
 * returns as soon as the prompt is accepted; the run keeps streaming events.
 */
export async function rpcCommand(
	rt: Runtime,
	cmd: Record<string, unknown>,
	ctx: {
		emit: Emit;
		running: () => boolean;
		startRun: (p: Promise<unknown>) => void;
		newSession: () => Promise<Runtime>;
		exportHtml: (path?: string) => string;
		/** Switch to another session (pi: switch_session, fork, clone); cancelled: true when an extension vetoed. */
		switchTo?: (o: { sessionFile?: string; sessionStore?: SessionStore }, reason: "resume" | "fork", position?: "at" | "before") => Promise<{ cancelled: boolean; text: string }>;
	},
): Promise<Record<string, unknown>> {
	const type = String(cmd.type ?? "");
	const ok = (data?: unknown) => ({ type: "response", command: type, success: true, ...(data !== undefined ? { data } : {}) });
	const fail = (error: string) => ({ type: "response", command: type, success: false, error });
	const images = (Array.isArray(cmd.images) ? cmd.images : []) as Array<{ type: "image"; data: string; mimeType: string }>;
	const msg = (role: "user") => ({ role, content: images.length ? [{ type: "text", text: String(cmd.message ?? "") }, ...images] : String(cmd.message ?? ""), timestamp: Date.now() }) as AgentMessage;
	switch (type) {
		case "prompt": {
			const message = String(cmd.message ?? "");
			// Extension commands run immediately, even while streaming (pi).
			const ext = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(message.trim());
			if (ext && rt.plugins?.commands.has(ext[1])) {
				await rt.plugins.runCommand(ext[1], ext[2] ?? "");
				return ok({ disposition: "handled" });
			}
			if (ctx.running()) {
				const how = cmd.streamingBehavior;
				if (how === "steer") rt.agent.steer(msg("user"));
				else if (how === "followUp") rt.agent.followUp(msg("user"));
				else return fail("agent is streaming: set streamingBehavior to steer or followUp");
				return ok({ disposition: "queued" });
			}
			// A bash command still running goes first: its output belongs to this prompt (pi).
			if (bashRun) await bashRun.catch(() => {});
			ctx.startRun(rt.prompt(message, images));
			return ok({ disposition: "started" });
		}
		case "steer":
			rt.agent.steer(msg("user"));
			return ok();
		case "follow_up":
			rt.agent.followUp(msg("user"));
			return ok();
		case "abort":
			rt.abort();
			return ok();
		// pi rpc bash: run a command now; its output reaches the model with the next prompt.
		case "bash": {
			const command = String(cmd.command ?? "");
			if (!command.trim()) throw new Error("bash: command is required");
			if (ctx.running()) throw new Error("bash: the agent is busy");
			bashAbort = new AbortController();
			const id = typeof cmd.id === "string" ? cmd.id : undefined;
			try {
				bashRun = rt.userBash(command, cmd.excludeFromContext === true, {
					signal: bashAbort.signal,
					onOutput: (chunk) => ctx.emit({ type: "bash_execution_update", ...(id ? { id } : {}), chunk }),
				});
				const b = await bashRun;
				return ok({ output: b.output, exitCode: b.exitCode, cancelled: b.cancelled, truncated: b.truncated, ...(b.fullOutputPath ? { fullOutputPath: b.fullOutputPath } : {}) });
			} finally {
				bashAbort = undefined;
				bashRun = undefined;
			}
		}
		case "abort_bash":
			bashAbort?.abort();
			return ok();
		case "clear_queue": {
			const q = rt.agent.peekQueuedMessages();
			rt.agent.clearAllQueues();
			return ok({ cleared: q.length });
		}
		case "new_session":
			await ctx.newSession();
			return ok({ cancelled: false });
		case "get_state":
			return ok({
				model: modelObject(rt),
				thinkingLevel: rt.agent.state.thinkingLevel,
				isStreaming: ctx.running(),
				isCompacting: false,
				steeringMode: rt.agent.steeringMode,
				followUpMode: rt.agent.followUpMode,
				sessionFile: rt.session.ephemeral ? undefined : rt.session.path,
				sessionId: rt.session.id,
				sessionName: rt.session.settings().name,
				autoCompactionEnabled: rt.compaction.enabled,
				messageCount: rt.agent.state.messages.length,
				pendingMessageCount: rt.agent.peekQueuedMessages().length,
			});
		case "get_messages":
			return ok({ messages: rt.agent.state.messages });
		case "set_model": {
			// pi: { provider, modelId }. A bare { model: "provider/id" } is accepted too.
			const id = String(cmd.modelId ?? cmd.model ?? "").trim();
			if (!id) return fail("set_model: modelId required");
			const prov = typeof cmd.provider === "string" && cmd.provider !== homeProvider() ? `${cmd.provider}/` : "";
			try {
				await rt.selectModel(prov && !id.startsWith(prov) ? prov + id : id);
				return ok(modelObject(rt));
			} catch (e) {
				return fail(`Model not found: ${prov ? String(cmd.provider) : homeProvider()}/${id} (${(e as Error).message})`);
			}
		}
		case "cycle_model": {
			const ids = rt.modelIds();
			const next = ids[(ids.indexOf(rt.modelId) + 1) % ids.length];
			await rt.selectModel(next);
			return ok({ model: modelObject(rt), thinkingLevel: rt.agent.state.thinkingLevel, isScoped: false });
		}
		case "get_available_models":
			return ok({ models: rt.modelIds().map((id) => modelObject(rt, id)) });
		case "set_thinking_level":
			try {
				rt.setThinking(String(cmd.level));
				return ok();
			} catch (e) {
				return fail((e as Error).message);
			}
		case "cycle_thinking_level": {
			const l = rt.cycleThinking();
			return ok(l ? { level: l } : null);
		}
		case "get_available_thinking_levels":
			return ok({ levels: rt.thinkingLevels() });
		case "set_steering_mode":
			rt.agent.steeringMode = cmd.mode === "all" ? "all" : "one-at-a-time";
			return ok();
		case "set_follow_up_mode":
			rt.agent.followUpMode = cmd.mode === "all" ? "all" : "one-at-a-time";
			return ok();
		case "compact": {
			const before = rt.contextTokens();
			const did = await rt.maybeCompact(undefined, { force: true, focus: typeof cmd.customInstructions === "string" ? cmd.customInstructions : undefined });
			return did ? ok({ tokensBefore: before, tokensAfter: rt.contextTokens() }) : fail("nothing to compact");
		}
		case "get_session_stats": {
			const msgs = rt.agent.state.messages as Array<{ role: string; content?: unknown; usage?: Record<string, number> }>;
			const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
			let calls = 0;
			for (const m of msgs) {
				if (m.role === "assistant") {
					for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) t[k] += m.usage?.[k] ?? 0;
					calls += (Array.isArray(m.content) ? m.content : []).filter((c: { type: string }) => c.type === "toolCall").length;
				}
			}
			t.total = t.input + t.output + t.cacheRead + t.cacheWrite;
			const w = rt.agent.state.model.contextWindow;
			const used = rt.contextTokens();
			return ok({
				sessionFile: rt.session.ephemeral ? undefined : rt.session.path,
				sessionId: rt.session.id,
				userMessages: msgs.filter((m) => m.role === "user").length,
				assistantMessages: msgs.filter((m) => m.role === "assistant").length,
				toolCalls: calls,
				toolResults: msgs.filter((m) => m.role === "toolResult").length,
				totalMessages: msgs.length,
				tokens: t,
				cost: 0,
				contextUsage: { tokens: used, contextWindow: w, percent: w ? Math.round((used / w) * 1000) / 10 : 0 },
			});
		}
		case "get_last_assistant_text": {
			const last = [...rt.agent.state.messages].reverse().find((m) => m.role === "assistant" && text(m));
			return ok({ text: last ? text(last) : null });
		}
		case "set_session_name":
			rt.rename(String(cmd.name ?? ""));
			return ok();
		case "get_commands":
			return ok({
				commands: [
					...[...(rt.plugins?.commands.values() ?? [])].map((c) => ({ name: c.name, description: c.description, source: "extension" })),
					...rt.templates.map((t) => ({ name: t.name, description: t.description, source: "prompt" })),
					...rt.skills.map((s) => ({ name: `skill:${s.name}`, description: s.description, source: "skill" })),
				],
			});
		case "export_html":
			return ok({ path: ctx.exportHtml(typeof cmd.outputPath === "string" ? cmd.outputPath : undefined) });
		case "get_entries": {
			// since: an entry id cursor; entries strictly after it (pi).
			const all = rt.session.getEntries();
			if (typeof cmd.since === "string") {
				const i = all.findIndex((e) => e.id === cmd.since);
				if (i < 0) return fail(`since: no entry ${cmd.since}`);
				return ok({ entries: all.slice(i + 1), leafId: rt.session.leafId });
			}
			return ok({ entries: all, leafId: rt.session.leafId });
		}
		case "get_tree": {
			// The session as a tree: {entry, children, label?, labelTimestamp?}[]; several roots
			// when navigation created them or a parent chain is broken.
			const entries = rt.session.getEntries();
			const labels = rt.session.labels() as Map<string, { label?: string; timestamp?: string } | string>;
			const byParent = new Map<string | null, typeof entries>();
			for (const e of entries) {
				const k = (e as { parentId?: string | null }).parentId ?? null;
				byParent.set(k, [...(byParent.get(k) ?? []), e]);
			}
			const kids = (id: string | null): unknown[] => (byParent.get(id) ?? []).map((e) => {
				const l = labels.get(e.id);
				const lv = typeof l === "string" ? { label: l } : l?.label !== undefined ? { label: l.label, labelTimestamp: l.timestamp } : {};
				return { entry: e, children: kids(e.id), ...lv };
			});
			return ok({ tree: kids(null), leafId: rt.session.leafId });
		}
		case "get_fork_messages": {
			// User messages on the active branch, oldest first (pi: entryId + text).
			const onPath = rt.session.branchIds();
			const text = (e: { message?: { content?: unknown } }) => {
				const c = e.message?.content;
				return typeof c === "string" ? c : ((c as Array<{ type: string; text?: string }> | undefined) ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
			};
			return ok({ messages: rt.session.getEntries().filter((e) => e.type === "message" && (e as unknown as { message: { role: string } }).message.role === "user" && onPath.has(e.id)).map((e) => ({ entryId: e.id, text: text(e as never) })) });
		}
		case "switch_session": {
			if (typeof cmd.sessionPath !== "string") return fail("switch_session: sessionPath required");
			const r = await ctx.switchTo?.({ sessionFile: cmd.sessionPath }, "resume");
			return ok({ cancelled: r?.cancelled ?? false });
		}
		case "fork": {
			if (typeof cmd.entryId !== "string") return fail("fork: entryId required");
			const e = rt.session.getEntry(cmd.entryId);
			if (!e) return fail(`fork: no entry ${cmd.entryId}`);
			const text = ((e as { message?: { content?: unknown } }).message?.content as Array<{ type: string; text?: string }> | string | undefined);
			const r = await ctx.switchTo?.({ sessionStore: SessionStore.copyBranch(rt.session, sessionsRoot(process.env, rt.cwd), rt.cwd, (e as { parentId?: string | null }).parentId ?? null) }, "fork", "before");
			return ok({ text: typeof text === "string" ? text : ((text ?? [])).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"), cancelled: r?.cancelled ?? false });
		}
		case "clone": {
			const r = await ctx.switchTo?.({ sessionStore: SessionStore.copyBranch(rt.session, sessionsRoot(process.env, rt.cwd), rt.cwd) }, "fork", "at");
			return ok({ cancelled: r?.cancelled ?? false });
		}
		case "set_auto_compaction": {
			if (typeof cmd.enabled !== "boolean") return fail("set_auto_compaction: enabled (boolean) required");
			rt.compaction.enabled = cmd.enabled;
			return ok({});
		}
		case "set_auto_retry": {
			if (typeof cmd.enabled !== "boolean") return fail("set_auto_retry: enabled (boolean) required");
			rt.autoRetry = cmd.enabled;
			return ok({});
		}
		case "abort_retry":
			rt.abortRetry();
			return ok({});
		default:
			return fail(`Unknown command: ${type}`);
	}
}
