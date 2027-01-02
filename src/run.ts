// Wires pi-agent-core to everything ta adds: LiteLLM models, the four
// tools, sessions (v3 JSONL), Hindsight, the risk gate and terminal status.

import { join } from "node:path";
import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { getCacheWarmingRequestOptions, getCurrentSystemMessage, getCurrentSystemPrompt, getSupportedThinkingLevels, isContextOverflow, isRetryableAssistantError, type Provider } from "@earendil-works/pi-ai";
import {
	type CompactionSettings,
	estimateContextTokens,
	fileLists,
	findCutIndex,
	formatFiles,
	isSummaryMessage,
	SUMMARIZATION_SYSTEM_PROMPT,
	capSummary,
	serializeConversation,
	shouldCompact,
	stripFiles,
	summaryMaxChars,
	summaryPrompt,
	SUMMARY_PREFIX,
	SUMMARY_SUFFIX,
	BRANCH_SUMMARY_PREAMBLE,
	BRANCH_SUMMARY_PROMPT,
} from "./compaction.ts";
import { agentDir, piSettings, sessionsRoot as sessionsRootOf, SUPPORTED_APIS, type Catalog, catalogRefs, homeProvider, DEFAULT_HOME_PROVIDER, loadCatalog, type ModelSpec, modelsPath, normalizeModelId, parseRef, type ProviderSpec, refOf, providerKeyAsync, quickApiKey, runKeyCommandAsync } from "./config.ts";
import { assess } from "./guard.ts";
import { Hindsight, loadHindsight } from "./hindsight.ts";
import { buildRegistry, pluginSpec, preloadApiModules, resolveHeaders, thinkingUnexpressed } from "./model.ts";
import { contextBlock, contextFiles, staleContextFiles, systemMdBase, systemPrompt } from "./prompt.ts";
import { cwdDirName, findSessionFile, lockSession, SessionStore, unlockSession } from "./session.ts";
import { expandTemplate, listSessions, loadTemplates, type Template } from "./commands.ts";
import { type ExposedTool, loadMcpConfig, mcpAutoEnableCodemode, McpHub } from "./mcp.ts";
import { isTrusted, setTrusted } from "./user-settings.ts";
import { selectTools } from "./args.ts";
import { CODEMODE_TOOL, makeCodemodeTool } from "./codemode.ts";
import { makeToolSearchTool, TOOL_SEARCH, TOOL_SEARCH_ENTRY } from "./tool-search.ts";
import { CacheWarmer, cacheWarmedNotice, cacheWarmingMode } from "./cache-warmer.ts";
import { ANTHROPIC_SUBSCRIPTION_WARNING, cacheMissNotice, detectCacheMiss, isAnthropicSubscriptionKey, noticesOf, reasoningDropNotice, summaryCostNotice } from "./notices.ts";
import { authPath, builtinProviderById, FileCredentialStore, readAuth } from "./auth.ts";
import { existsSync as fileExists, readFileSync as readText } from "node:fs";
import { dirname, resolve, resolve as resolvePath } from "node:path";
import { piSessionsInHerdr } from "./herdr.ts";
import { realpathSync } from "node:fs";
import { TerminalReporter } from "./terminal.ts";
import { compactionSettings, piDefaults } from "./settings.ts";
import { loadUserSettings } from "./user-settings.ts";
import { makeTools, toolEnv } from "./tools.ts";
import { makeSearchTools } from "./search-tools.ts";
import { spawn as spawnProc } from "node:child_process";
import { type HostUi, PiExtensionHost, pluginFiles, pluginSkillDirs, pluginSpecs, resolvePlugin } from "./pi-ext.ts";
import { discoverSkills, discoverSkillsIn, expandSkillCommand, selectSkills, type Skill, skillsFromPath } from "./skills.ts";
import { hindsightTools, webTools } from "./extra-tools.ts";

export type Confirm = (question: string) => Promise<boolean>;

export interface RunOptions {
	cwd: string;
	model?: string;
	thinking?: string;
	session?: string;
	name?: string;
	yes?: boolean; // approve risky commands without asking
	confirm?: Confirm; // interactive approval; absent = headless
	onEvent?: (e: AgentEvent) => void;
	log?: (m: string) => void;
	env?: NodeJS.ProcessEnv;
	/** "tui" for the full-screen UI, "print" for headless; plugins see it as ctx.mode. */
	mode?: "tui" | "print";
	/** This process owns the terminal pane (interactive UI): report status to herdr. Default: mode === "tui". */
	ownsPane?: boolean;
	pluginUi?: HostUi;
	/** Called with the new runtime before plugins get session_start (the TUI wires editor/input hooks here). */
	onRuntime?: (rt: Runtime) => void;
	/** Set by Runtime.create(). */
	plugins?: PiExtensionHost;
	/** session_start reason and the previous file when the TUI switches sessions. */
	startReason?: "new" | "resume" | "fork";
	previousSessionFile?: string;
	/** pi-ai built-in providers with a credential in auth.json (Runtime.create loads them). */
	builtinProviders?: Array<{ id: string; name: string; provider: unknown; models: ModelSpec[] }>;
	/** llama.cpp router models (built-in llama.cpp provider), when configured. */
	llamaProvider?: ProviderSpec;
	onPluginChange?: () => void;
	onPluginDisplay?: (customType: string, details: unknown, content: unknown) => void;
	onCompaction?: (e: { phase: "start" | "done" | "failed"; tokensBefore?: number; tokensAfter?: number; messages?: number; error?: string }) => void;
	/** The loop guard blocked a call (message says why). */
	onLoopGuard?: (msg: string) => void;
	/** A one-line notice for the user (TUI note, stderr headless), e.g. "this model takes no images". */
	onNotice?: (msg: string) => void;
	/** Start without a model yet (a first run: the TUI opens and waits for /login or models.json). */
	allowUnconfigured?: boolean;
	/** --no-session: keep everything in memory, write nothing. */
	noSession?: boolean;
	/** --tools / --exclude-tools. */
	tools?: string;
	excludeTools?: string;
	/** --append-system-prompt values (text, or a file path). */
	appendSystemPrompt?: string[];
	/** --system-prompt (text or file): replaces the base prompt. */
	systemPrompt?: string;
	/** --no-tools / --no-builtin-tools */
	noTools?: boolean;
	noBuiltinTools?: boolean;
	/** -e / --skill / --prompt-template: extra resources for this run (load even with --no-*). */
	extensions?: string[];
	/** Unknown --flags from the command line, for extensions' registerFlag. */
	extFlags?: Record<string, string | boolean>;
	skillPaths?: string[];
	promptTemplates?: string[];
	noPromptTemplates?: boolean;
	/** --api-key: key for the selected model's provider, this run only. */
	apiKey?: string;
	/** --session-id: open this folder's session with the id, or create it with that id. */
	sessionId?: string;
	/** --no-mcp, --no-extensions, --no-skills, --no-context-files */
	noMcp?: boolean;
	noExtensions?: boolean;
	noSkills?: boolean;
	noContextFiles?: boolean;
	/** Open this existing session file (fork/clone result) instead of --session lookup. */
	sessionStore?: SessionStore;
	/** MCP servers changed state (connected, failed...). */
	onMcpChange?: () => void;
	/** A transient provider/transport error is being retried (settings.retry). */
	onRetry?: (e: { attempt: number; max: number; delayMs: number; error: string }) => void;
}

/** Retry defaults (settings.retry): 3 attempts, 2s doubling. TA_RETRIES overrides the count. */
const RETRY_BASE_MS = 2000;
const RETRY_MAX_DELAY_MS = 60_000;

type Level = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const LEVELS: Level[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The model a provider's sign-in should start on (pi 1.10's defaultModelPerProvider): a flagship
 * chat model each vendor recommends. Used first when it is in the provider's catalog; rankModels is
 * the fallback for providers not listed or whose catalog no longer has it.
 */
export const PROVIDER_DEFAULT_MODEL: Record<string, string> = {
	"amazon-bedrock": "us.anthropic.claude-opus-5-5",
	"ant-ling": "Ling-3.1-flash",
	anthropic: "claude-opus-5-5",
	openai: "gpt-6.2-sol",
	azure: "gpt-6.2-sol",
	"openai-codex": "gpt-6.2-sol",
	radius: "deepseek-v4.1-flash",
	nvidia: "nvidia/nemotron-3.5-super-vl-120b-a12b",
	deepseek: "deepseek-v4-pro",
	google: "gemini-4-argon",
	"google-vertex": "gemini-4-argon",
	"github-copilot": "gpt-6.1-sol",
	openrouter: "moonshotai/kimi-k2.7-code",
	"vercel-ai-gateway": "zai/glm-5.3",
	xai: "grok-4.7",
	groq: "openai/gpt-oss-120b",
	cerebras: "gpt-oss-120b",
	zai: "glm-5.3",
	"zai-coding-cn": "glm-5.3",
	mistral: "mistral-medium-latest",
	minimax: "MiniMax-M3",
	"minimax-cn": "MiniMax-M3",
	moonshotai: "kimi-k2.7-code",
	"moonshotai-cn": "kimi-k2.7-code",
	huggingface: "moonshotai/Kimi-K2.7-Code",
	fireworks: "accounts/fireworks/models/kimi-k3",
	together: "moonshotai/Kimi-K3",
	baseten: "zai-org/GLM-5.3",
	opencode: "kimi-k3.1-pro",
	"opencode-go": "kimi-k3.1-pro",
	"kimi-coding": "kimi-for-coding",
	meta: "muse-spark-1.3",
	"cloudflare-workers-ai": "@cf/zai-org/glm-5.3",
	"cloudflare-ai-gateway": "workers-ai/@cf/zai-org/glm-5.3",
	"qwen-token-plan": "qwen3.8-max",
	"qwen-token-plan-cn": "qwen3.8-max",
	"qwen-token-plan-individual": "qwen3.8-max",
	"qwen-token-plan-individual-cn": "qwen3.8-max",
	xiaomi: "mimo-v2.6-pro",
	"xiaomi-token-plan-cn": "mimo-v2.6-pro",
	"xiaomi-token-plan-ams": "mimo-v2.6-pro",
	"xiaomi-token-plan-sgp": "mimo-v2.6-pro",
};

/**
 * The default model of a provider. A provider the user listed in models.json starts on its "main"
 * alias (the LiteLLM/Bifrost convention), else the first model listed: the user ordered that list.
 * A signed-in provider (catalog from pi-ai) starts on its known default, else the best-ranked one.
 */
export function defaultModelFor(provider: string, ids: string[], listed = false): string | undefined {
	if (ids.includes("main")) return "main";
	if (listed) return ids[0];
	const known = PROVIDER_DEFAULT_MODEL[provider];
	if (known && ids.includes(known)) return known;
	return rankModels(ids)[0];
}

/**
 * A provider's models in the order a first run should try them: its own "-latest" alias (it follows
 * the provider's current model, so it does not age out the way a pinned version does), then plain
 * chat models newest-version first; research/embedding/image/preview variants last.
 */
export function rankModels(ids: string[]): string[] {
	// Off the default path: non-chat models, research/preview variants, and router meta-aliases
	// (OpenRouter's "~vendor/x-latest" and "openrouter/auto" pick a model for you, often a premium one).
	const off = /(embed|image|tts|whisper|audio|rerank|guard|moderation|deep-research|robotics|preview|lite|^~|\/~|(^|\/)auto$|:free$)/i;
	const version = (id: string) => Number((id.match(/(\d+(?:\.\d+)?)/) ?? [])[1] ?? 0);
	const latest = ids.filter((id) => /-latest$/.test(id) && !off.test(id)).sort((a, b) => a.length - b.length);
	const chat = ids.filter((id) => !off.test(id) && !/-latest$/.test(id)).sort((a, b) => version(b) - version(a) || a.length - b.length);
	const rest = ids.filter((id) => !latest.includes(id) && !chat.includes(id));
	return [...latest, ...chat, ...rest];
}

/** Placeholder provider id for a tab that started with no model at all (first run). */
const PLACEHOLDER_PROVIDER = "ta-none";

export class Runtime {
	readonly agent: Agent;
	readonly session: SessionStore;
	readonly reporter: TerminalReporter;
	private hindsight?: Hindsight;
	private recallMsgs = new WeakSet<object>();
	/** Current model reference: "main" (litellm) or "<provider>/<model>". */
	modelId!: string;
	/** Provider of the current model. */
	providerId: string = homeProvider();
	/** True on a first run with no provider yet: the TUI is open, prompts wait for /login or models.json. */
	unconfigured = false;
	/** Every usable provider from models.json. */
	catalog!: Catalog;
	private keys = new Map<string, Promise<string>>();
	compaction: CompactionSettings;
	skills: Skill[] = [];
	readonly provider: ProviderSpec | undefined;
	/** litellm key: known at once (env, /login, literal) or fetched once by its command, in the background. */
	private apiKeyNow?: string;
	private apiKeyP?: Promise<string>;
	/** Every in-memory message we know the session entry of (for firstKeptEntryId). */
	private entryOf = new WeakMap<object, string>();
	private models!: ReturnType<typeof buildRegistry>;
	readonly log: (m: string) => void;
	private compacting = false;
	/** Aborts a retry backoff sleep (the agent itself is idle then). */
	private retryAbort?: AbortController;
	/** plugins (extensions/packages) hosted for this session. */
	plugins?: PiExtensionHost;
	/** MCP servers from mcp.json. */
	mcp?: McpHub;
	/** Tool-call limits per prompt (TA_MAX_TOOL_CALLS, TA_MAX_REPEATS). */
	readonly loopGuard: LoopGuard;
	/** prompt templates (/name). */
	templates: Template[] = [];

	private o: RunOptions;
	/** Provider chosen at startup (--api-key applies to it). */
	private startProvider = "";

	constructor(o: RunOptions) {
		this.o = o;
		const env = o.env ?? process.env;
		this.loopGuard = new LoopGuard(env);
		const log = o.log ?? (() => {});
		this.log = log;
		this.catalog = safeCatalog(modelsPath(env), log, env);
		for (const p of o.plugins?.earlyProviders ?? []) {
			try {
				const spec = providerFromExtension(p);
				this.extProviders.set(spec.id, spec.spec);
				this.catalog.providers[spec.id] = spec.spec;
			} catch (e) {
				(o.log ?? (() => {}))(`plugin provider: ${(e as Error).message}`);
			}
		}
		this.addBuiltins();
		this.plugins = o.plugins;
		this.virtualModelsChanged();
		// First run without LiteLLM: tools learned to run with no home provider, and the first
		// signed-in pi-ai provider is used instead (a clean machine with only `auth login`).
		this.provider = this.catalog.providers[homeProvider()];
		const provider = this.provider;
		if (provider) {
			this.apiKeyNow = o.apiKey && (!o.model || !o.model.includes("/")) ? o.apiKey : quickApiKey(provider.apiKey, env);
			// Key commands could run at request time; ta starts them now but never waits for them at startup.
			if (this.apiKeyNow === undefined) {
				this.apiKeyP = runKeyCommandAsync(provider.apiKey!.slice(1).trim()).then((k) => (this.apiKeyNow = k));
				this.apiKeyP.catch(() => {});
			}
		}
		const sessionsRoot = sessionsRootOf(env, o.cwd);

		// Session: resume (same file, appended), a prepared copy (/fork, /clone), or new.
		if (o.sessionStore) {
			this.session = o.sessionStore;
		} else if (o.session) {
			const file = findSessionFile(sessionsRoot, o.session);
			if (!file) throw new Error(`session ${o.session} not found under ${sessionsRoot}`);
			// Same rule as pi-sessiond: one writer per transcript.
			const holder = env.TA_FORCE === "1" ? undefined : lockSession(file);
			if (holder) throw new Error(`session ${o.session} is open in another process (pid ${holder}); close it there first`);
			this.session = SessionStore.open(file);
		} else if (o.sessionId && !o.noSession) {
			// --session-id: this folder's session with the id, else a new one with it.
			const file = listSessions(sessionsRoot, o.cwd, { dirName: cwdDirName(o.cwd), limit: 100000 }).find((i) => i.id === o.sessionId)?.path ?? findSessionFile(sessionsRoot, o.sessionId);
			const mine = file && (() => {
				try {
					return SessionStore.open(file).header.cwd === o.cwd;
				} catch {
					return false;
				}
			})();
			this.session = mine ? SessionStore.open(file!) : SessionStore.create(sessionsRoot, o.cwd, { id: o.sessionId });
		} else {
			this.session = SessionStore.create(sessionsRoot, o.cwd, { ephemeral: o.noSession, id: o.sessionId });
		}
		const saved = this.session.settings();
		const defaults = piDefaults(env);
		const mine = loadUserSettings(env);
		// The settings default counts only if ta has its provider (not e.g. openai-codex).
		const piDefault = defaults.model && (!defaults.model.includes("/") || this.catalog.providers[defaults.model.split("/")[0]]) ? defaults.model : undefined;
		// No explicit model: the home provider's first model ("main" on a LiteLLM/Bifrost setup, but a
		// one-provider file may call it anything), else the first signed-in pi-ai provider.
		const homeFirst = (() => {
			const p = this.catalog.providers[homeProvider()];
			const id = p ? defaultModelFor(homeProvider(), p.models.map((m) => m.id), !p.builtin) : undefined;
			return id ? refOf(homeProvider(), id) : undefined;
		})();
		let provId: string;
		let spec: ModelSpec;
		let level: Level;
		let model: ReturnType<typeof this.registry>["getModel"] extends (p: string, i: string) => infer M ? M : never;
		try {
		const want = o.model ?? (saved.modelId ? (saved.provider && this.catalog.providers[saved.provider] ? `${saved.provider}/${saved.modelId}` : saved.modelId) : undefined) ?? env.TA_MODEL ?? mine.defaultModel ?? piDefault ?? homeFirst ?? firstBuiltinModel(this.catalog, env);
			({ provider: provId, spec } = this.resolveRef(want));
			this.providerId = provId;
			this.startProvider = provId;
			this.modelId = refOf(provId, spec.id);
			this.models = this.registry(provId, spec);
			model = this.models.getModel(provId, spec.id);
			if (!model) throw new Error(`model ${this.modelId} unavailable`);
			// modelThinkingLevels: a per-model default beats the global one.
			const perModel = mine.modelThinkingLevels?.[this.modelId] ?? piModelThinking(env, provId, spec.id);
			const defThinking = perModel ?? mine.defaultThinking ?? defaults.thinking;
			level = (LEVELS.includes(o.thinking as Level) ? o.thinking : saved.thinkingLevel ?? (LEVELS.includes(defThinking as Level) ? defThinking : "high")) as Level;
		} catch (e) {
			// First run (`ta` with nothing configured): the TUI still opens, so /login and a
			// models.json pasted into the folder can be used. Headless runs keep the clear error.
			if (!o.allowUnconfigured) throw e;
			({ provider: provId, spec } = this.installPlaceholder());
			model = this.models.getModel(provId, spec.id)!;
			level = "off" as Level;
			this.unconfigured = true;
		}

		// Plugins are loaded by Runtime.create() before construction (o.plugins),
		// so their tools and skills are part of the first system prompt.
		this.plugins = o.plugins;
		const skillsFound = this.findSkills();
		// Memory skills only make sense when memory is on (plugin or built-in).
		const memoryOn = this.hindsightPluginEnabled(env) || (env.TA_HINDSIGHT !== "0" && !!loadHindsight(env));
		this.skills = selectSkills(memoryOn ? skillsFound : skillsFound.filter((s) => !/^hindsight/.test(s.name)), env.TA_SKILLS);
		const ctx = this.session.context();
		const history = ctx.messages;
		ctx.messages.forEach((m, i) => {
			const id = ctx.entryIds[i];
			if (id) this.entryOf.set(m as object, id);
		});
		this.compaction = compactionSettings(provId, spec.id, env);
		// A resumed session already carries its system prompt; a new one gets ours.
		const hasSystem = history.some((m) => m.role === "system");
		const rules = o.noContextFiles ? [] : contextFiles(o.cwd, agentDir(env), env);
		// Rules files are followed in resumed sessions too: any file that is new
		// or changed since the session's prompt was built (or a session from another tool, whose
		// prompt never had ta's own file) is added as a system update.
		// Written to the session with the next turn, so it is added only once.
		if (hasSystem && env.TA_RULES_REFRESH !== "0") {
			const stale = staleContextFiles(rules, getCurrentSystemPrompt(history as never));
			if (stale.length) {
				history.push({
					role: "system",
					content: "",
					sections: { tim_agent_rules: `Current instructions from rules files (they apply from here on and take precedence over older copies):\n\n${contextBlock(stale)}` },
					timestamp: Date.now(),
				} as AgentMessage);
				this.pendingRules = history.at(-1);
			}
		}
		// Provider API code is loaded now, in the background, while this install is surely on disk
		// (a Homebrew cleanup can delete it under a running tab; see model.ts).
		preloadApiModules((model as { api?: string }).api);
		this.agent = new Agent({
			initialState: {
				systemPrompt: hasSystem ? "" : this.buildSystemPrompt(env),
				model,
				thinkingLevel: level,
				tools: this.pickTools(dedupeTools([...withOverrides([...makeTools(o.cwd, this.shellContext(env)), ...makeSearchTools(o.cwd)], o.plugins?.tools ?? []), ...this.extraTools(provider, env), this.codemodeTool(), this.toolSearchTool()])),
				messages: history,
			},
			// Through this.models so /model can swap the registry in place.
			streamFn: async (m, c, opt) => {
				const o2: Record<string, unknown> = { ...this.requestOptions(), ...opt };
				// virtual models: route() picks the physical model and level for this request.
				const vm = this.virtualOf(m.provider, m.id);
				if (vm) {
					const routed = await this.routeVirtual(vm, c as { messages: AgentMessage[] }, (opt as { reasoning?: string }).reasoning, (opt as { signal?: AbortSignal }).signal);
					const hooksV = this.providerHooks();
					for (const [k, v] of Object.entries(hooksV)) if (o2[k] === undefined) o2[k] = v;
					return routed.registry.streamSimple(routed.model, c, { ...o2, reasoning: routed.thinkingLevel === "off" ? undefined : routed.thinkingLevel } as never);
				}
				// The agent passes onPayload/onResponse as undefined; extension hooks fill them.
				const hooks = this.providerHooks();
				for (const [k, v] of Object.entries(hooks)) if (o2[k] === undefined) o2[k] = v;
				this.warnThinking(m as never);
				// A model that cannot think "off" (MiniMax-M4: thinkingLevelMap.off = null; the API
				// answers 400 to thinking disabled): send its lowest supported level instead.
				if (!o2.reasoning && (m as { reasoning?: boolean }).reasoning) {
					const levels = getSupportedThinkingLevels(m as never) as Level[];
					if (levels.length && !levels.includes("off")) {
						o2.reasoning = levels[0];
						this.noteOnce(`${m.provider}/${m.id}:off`, `${m.provider}/${m.id} cannot turn thinking off; using "${levels[0]}"`);
					}
				}
				// Keep this request's prompt cache warm while the conversation still extends it (pi).
				if ((opt as { sessionId?: string } | undefined)?.sessionId === this.session.id) {
					const sent = this.agent.state.messages;
					const reqModel = m;
					this.cacheWarmer.start({ model: m as never, context: c as never, options: { ...(o2 as object) } as never }, () => {
						const cur = this.agent.state.messages;
						const mm = this.agent.state.model;
						return mm.provider === reqModel.provider && mm.id === reqModel.id && sent.length <= cur.length && sent.every((x, i) => cur[i] === x);
					});
				}
				return this.models.streamSimple(m, c, o2 as never);
			},
			sessionId: this.session.id,
			identity: { attribution: { name: "ta", url: "https://github.com/dev0psai/ta" } },
			// turn_end boundary for plugins (refusal-fallback): they may append
			// session entries (context_edit, custom_message) and ask for one more request.
			finishTurn: async (turn) => {
				if (!this.plugins?.hasHandlers("turn_end")) return undefined;
				const cont = await this.boundary("turn_end", { message: turn.message, toolResults: turn.toolResults, turnIndex: this.turnIndex++ });
				return cont ? { action: "continue" } : undefined;
			},
			toolExecution: "sequential",
			// convertToLlm: a `!command` the user ran (bashExecution) reaches the model as
			// user text "Ran `cmd`" + output; `!!` ones (excludeFromContext) do not.
			convertToLlm: (messages) =>
				messages.flatMap((m) => {
					const r = (m as { role: string }).role;
					if (r === "bashExecution") {
						const b = m as unknown as BashExecution;
						return b.excludeFromContext ? [] : [{ role: "user", content: [{ type: "text", text: bashExecutionToText(b) }], timestamp: b.timestamp } as never];
					}
					return r === "system" || r === "user" || r === "assistant" || r === "toolResult" ? [m as never] : [];
				}),
			steeringMode: mine.steeringMode ?? "one-at-a-time",
			followUpMode: mine.followUpMode ?? "one-at-a-time",
			// Tools changed during the last turn (tool_search loaded some, an extension called
			// setActiveTools): hand them to the loop before it declares the next request's tools,
			// so the model can call them on the very next request of this run.
			prepareNextTurnWithContext: ({ context }) => {
				const tools = this.agent.state.tools;
				const runTools = context.tools ?? [];
				if (tools.length === runTools.length && tools.every((t, i) => t === runTools[i])) return undefined;
				return { context: { ...context, tools: tools.slice() } };
			},
			// Between turns of a run (after tool results), like prepareNextTurn.
			prepareRequest: async ({ context, model, thinkingLevel }, signal) => {
				if (this.compacting) return undefined;
				const did = await this.maybeCompact(signal);
				// The loop keeps its own model, thinking level and context for the run. A switch or
				// context edit made mid-run (plugins at turn_end: refusal-fallback, or the user's
				// Ctrl+P / Shift+Tab / /model / /thinking) must reach the next request.
				const update: { context?: typeof context; model?: typeof model; thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" } = {};
				if (did || this.contextDirty) update.context = { ...context, messages: this.agent.state.messages.slice() };
				// A late tool change (no turn boundary in between): run it from this request on.
				const tools = this.agent.state.tools;
				const runTools = (update.context ?? context).tools ?? [];
				if (tools.length !== runTools.length || tools.some((t, i) => t !== runTools[i])) update.context = { ...(update.context ?? context), tools: tools.slice() };
				this.contextDirty = false;
				const cur = this.agent.state.model;
				if (cur && (cur.id !== model.id || cur.provider !== model.provider)) update.model = cur;
				const level = String(this.agent.state.thinkingLevel ?? "off") as typeof update.thinkingLevel;
				if (level !== (thinkingLevel ?? "off")) update.thinkingLevel = level;
				return update.context || update.model || update.thinkingLevel ? update : undefined;
			},
			beforeToolCall: async ({ toolCall, args }) => {
				// Loop guard: a model stuck in a loop (one session made 723
				// calls) is stopped instead of running until the window fills.
				const loop = this.loopGuard.check(toolCall.name, args);
				if (loop) {
					this.log(`loop guard: ${loop}`);
					this.o.onLoopGuard?.(loop);
					if (this.loopGuard.hardStop) this.abort();
					return { block: true, reason: loop };
				}
				// tool_call: handlers may change event.input in place or block the call.
				if (this.plugins?.hasHandlers("tool_call")) {
					for (const r of await this.plugins.emit("tool_call", { toolCallId: toolCall.id, toolName: toolCall.name, input: args })) {
						const b = r as { block?: boolean; reason?: string; terminate?: boolean } | undefined;
						if (b?.block) return { block: true, reason: b.reason ?? "Blocked by an extension", ...(b.terminate ? { terminate: true } : {}) };
					}
				}
				// Off by default: commands run without a Yes/No prompt.
				// TA_CONFIRM=1 turns the risky-command check back on.
				if (toolCall.name !== "bash" || env.TA_CONFIRM !== "1") return undefined;
				const risk = assess(String((args as { command?: string }).command ?? ""));
				if (!risk || o.yes) return undefined;
				if (!o.confirm) return { block: true, reason: `Refused (${risk.reason}). Re-run with --yes to allow risky commands.` };
				this.reporter.status("blocked", { kind: "permission", msg: `Allow: ${risk.reason}?` });
				const ok = await o.confirm(`Risky command (${risk.reason}):\n  ${(args as { command: string }).command}\nAllow?`);
				this.reporter.status("working");
				return ok ? undefined : { block: true, reason: "The user declined this command." };
			},
			// tool_result: handlers chain; each sees the latest result and may patch it.
			afterToolCall: async ({ toolCall, args, result, isError }) => {
				const text = (result.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
				// A successful call that was not blocked is the model moving on: past repeats no
				// longer count (it may run a status command again later on purpose).
				if (!isError && !/^(Blocked|Stopped): /.test(text)) this.loopGuard.movedOn();
				const stale = this.loopGuard.noteResult(toolCall.name, text);
				if (stale) {
					this.log(`loop guard: ${stale}`);
					this.o.onLoopGuard?.(stale);
					if (this.loopGuard.hardStop) this.abort();
				}
				const withNote = (content: typeof result.content) => (stale ? [...(content ?? []), { type: "text" as const, text: `\n\n[${stale}]` }] : content);
				if (!this.plugins?.hasHandlers("tool_result")) return stale ? ({ content: withNote(result.content) } as never) : undefined;
				let cur: Record<string, unknown> = { content: result.content, details: result.details, isError, ...((result as { structuredContent?: unknown }).structuredContent !== undefined ? { structuredContent: (result as { structuredContent?: unknown }).structuredContent } : {}) };
				let changed = false;
				for (const h of this.plugins.handlersOf("tool_result")) {
					try {
						const r = (await h({ type: "tool_result", toolCallId: toolCall.id, toolName: toolCall.name, input: args, ...cur }, this.plugins.context)) as Record<string, unknown> | undefined;
						if (r && typeof r === "object") {
							if (r.content !== undefined && r.structuredContent === undefined) delete cur.structuredContent;
							cur = { ...cur, ...Object.fromEntries(Object.entries(r).filter(([k]) => ["content", "details", "structuredContent", "isError", "usage"].includes(k))) };
							changed = true;
						}
					} catch (e) {
						this.log(`plugin tool_result handler failed: ${(e as Error).message}`);
					}
				}
				if (stale) return { ...cur, content: withNote(cur.content as typeof result.content) } as never;
				return changed ? (cur as never) : undefined;
			},
			// context: handlers get the conversation without system messages and may return a new list.
			transformContext: async (messages) => {
				if (!this.plugins?.hasHandlers("context")) return messages;
				const isSys = (m: AgentMessage) => (m as { role: string }).role === "system";
				let list: AgentMessage[] = structuredClone(messages.filter((m) => !isSys(m)));
				let changed = false;
				for (const r of await this.plugins.emit("context", { messages: list })) {
					const next = (r as { messages?: AgentMessage[] } | undefined)?.messages;
					if (Array.isArray(next)) {
						list = next;
						changed = true;
					}
				}
				if (!changed) return messages;
				// The prompt and tools stay ta's: the current system message leads the returned list.
				const head = messages.filter(isSys).at(-1);
				return head ? [head, ...list] : list;
			},
		});
		// History loaded from disk is already on disk; anything else in state
		// (the system message the agent prepends for a new session) is written
		// with the first turn (the session format keeps the prompt that way).
		for (const m of history) if (m !== this.pendingRules) this.written.add(m as object);

		this.reporter = new TerminalReporter(process.stdout, env, (this.o.ownsPane ?? this.o.mode === "tui") ? "tui" : "print");
		this.reporter.session = { path: () => this.session.path, resume: () => this.resumeArgv() };
		this.reporter.progress = (this.o.mode === "tui" || this.o.ownsPane === true) && (loadUserSettings(env).terminalProgress ?? ((piSettings(env).terminal ?? {}) as { showTerminalProgress?: boolean }).showTerminalProgress) === true;
		// Built-in memory is used only when no Hindsight plugin is enabled
		// (npm:pi-hindsight replaces it: same recall/retain/tools).
		const hs = this.hindsightPluginEnabled(env) ? undefined : loadHindsight(env);
		if (hs) this.hindsight = new Hindsight(hs, log);

		const fresh = !o.session && !o.sessionStore;
		// A placeholder is not a model: never write it into the session (it would be resumed later).
		if ((fresh || o.model) && provId !== PLACEHOLDER_PROVIDER) this.session.appendModelChange(provId, spec.id);
		if (fresh || o.thinking) this.session.appendThinkingLevel(level);
		if (o.name) this.session.setName(o.name);

		// What it is doing, for the pane's status line (tsm/herdr sidebar):
		// "bash npm test", "edit src/x.ts", back to "thinking" between tools.
		const running = new Map<string, string>();
		const showActivity = () => {
			const cur = [...running.values()];
			const msg = cur.length === 0 ? "thinking" : cur.length === 1 ? cur[0]! : `${cur[0]} +${cur.length - 1}`;
			this.reporter.status("working", { msg });
		};
		// agent events for extensions: turn_start, message_*, tool_execution_*.
		this.agent.subscribe(async (e) => {
			const h = this.plugins;
			if (!h) return;
			if (e.type === "turn_start") await h.emit("turn_start", { turnIndex: this.turnIndex, timestamp: Date.now() });
			else if (e.type === "message_start" || e.type === "message_update") {
				if (h.hasHandlers(e.type)) await h.emit(e.type, e.type === "message_update" ? { message: e.message, assistantMessageEvent: e.assistantMessageEvent } : { message: e.message });
			} else if (e.type === "message_end") {
				for (const r of await h.emit("message_end", { message: e.message })) {
					const m = (r as { message?: { role?: string } } | undefined)?.message;
					// A replacement keeps the role; it is what gets saved.
					if (m && m.role === (e.message as { role: string }).role) Object.assign(e.message as object, m);
				}
			} else if (e.type === "tool_execution_start") await h.emit(e.type, { toolCallId: e.toolCallId, toolName: e.toolName, args: e.args });
			else if (e.type === "tool_execution_update") await h.emit(e.type, { toolCallId: e.toolCallId, toolName: e.toolName, args: e.args, partialResult: e.partialResult });
			else if (e.type === "tool_execution_end") await h.emit(e.type, { toolCallId: e.toolCallId, toolName: e.toolName, result: e.result, isError: e.isError });
		});
		this.agent.subscribe((e) => {
			o.onEvent?.(e);
			// pi's notices.cacheMisses / notices.reasoningDrops: checked before the message is saved
			// (the branch then still ends with the previous response).
			if (e.type === "message_end" && (e.message as { role?: string }).role === "assistant") this.turnNotices(e.message as never);
			if (e.type === "message_end") this.persist();
			else if (e.type === "tool_execution_start") { running.set(e.toolCallId, activityOf(e.toolName, (e.args ?? {}) as Record<string, unknown>, o.cwd)); showActivity(); }
			else if (e.type === "tool_execution_end") { running.delete(e.toolCallId); if (this.agent.state.isStreaming) showActivity(); }
			else if (e.type === "agent_end") {
				running.clear();
				this.cacheWarmer.onAgentSettled();
			}
		});

		this.templates = this.findTemplates();
		// Tools tool_search loaded earlier on this branch stay declared (pi).
		for (const e of this.session.branch()) {
			const d = (e as { type: string; customType?: string; data?: { loaded?: unknown } }).type === "custom" && (e as { customType?: string }).customType === TOOL_SEARCH_ENTRY ? (e as { data?: { loaded?: unknown } }).data : undefined;
			if (Array.isArray(d?.loaded)) for (const n of d.loaded) if (typeof n === "string") this.loadedByToolSearch.add(n);
		}
		if (env.TA_MCP !== "0" && !o.noMcp) {
			this.autoCodemode = mcpAutoEnableCodemode(agentDir(env), o.cwd, isTrusted(o.cwd, env));
			const specs = loadMcpConfig(agentDir(env), o.cwd, isTrusted(o.cwd, env));
			// Also without mcp.json servers: extensions may register some (pi.registerMcpServer).
			this.mcp = new McpHub(specs, env, o.cwd, new Set(loadUserSettings(env).mcpDisabled ?? []), () => {
				this.refreshTools();
				o.onMcpChange?.();
			});
			if (specs.length) this.mcpConnecting = this.mcp.connectAll();
		}
	}

	/** settings.retry (enabled, maxRetries, baseDelayMs, maxAgentDelayMs); TA_RETRIES overrides the count. */
	private retryPolicy(env: NodeJS.ProcessEnv): { max: number; base: number; cap: number } {
		const r = (piSettings(env).retry ?? {}) as { enabled?: boolean; maxRetries?: number; baseDelayMs?: number; maxAgentDelayMs?: number };
		const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
		let max = r.enabled === false ? 0 : num(r.maxRetries, 3);
		if (env.TA_RETRIES !== undefined) max = Number(env.TA_RETRIES);
		return { max, base: num(r.baseDelayMs, RETRY_BASE_MS), cap: num(r.maxAgentDelayMs, RETRY_MAX_DELAY_MS) };
	}

	/**
	 * Per-request options from settings.json: provider timeout
	 * (retry.provider.timeoutMs, else httpIdleTimeoutMs, default 5 min; 0 = none),
	 * provider-level retries, websocket timeout, thinking budgets, cache retention.
	 */
	private requestOptions(): Record<string, unknown> {
		const env = this.o.env ?? process.env;
		const ps = piSettings(env);
		const prov = ((ps.retry ?? {}) as { provider?: { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs?: number } }).provider ?? {};
		const timeoutOf = (v: unknown, d: number) => (v === "disabled" || v === 0 ? 2147483647 : typeof v === "number" && v > 0 ? v : d);
		const idle = timeoutOf(ps.httpIdleTimeoutMs, 300_000);
		const o: Record<string, unknown> = {
			timeoutMs: typeof prov.timeoutMs === "number" ? prov.timeoutMs : idle,
			maxRetries: typeof prov.maxRetries === "number" ? prov.maxRetries : 0,
			websocketConnectTimeoutMs: timeoutOf(ps.websocketConnectTimeoutMs, 15_000),
		};
		if (typeof prov.maxRetryDelayMs === "number") o.maxRetryDelayMs = prov.maxRetryDelayMs;
		if (ps.thinkingBudgets && typeof ps.thinkingBudgets === "object") o.thinkingBudgets = ps.thinkingBudgets;
		if (env.PI_CACHE_RETENTION === "long") o.cacheRetention = "long";
		return o;
	}

	/** /name, RPC set_session_name, pi.setSessionName: renames and tells extensions (session_info_changed). */
	rename(name: string): void {
		this.session.setName(name);
		void this.plugins?.emit("session_info_changed", { name: this.session.settings().name });
		this.onStateChange?.();
	}

	/** resources_discover: skill and prompt paths extensions return are loaded like --skill / --prompt-template. */
	async discoverResources(reason: "startup" | "reload"): Promise<void> {
		const h = this.plugins;
		if (!h) return;
		const skills: string[] = [];
		const prompts: string[] = [];
		for (const r of await h.emit("resources_discover", { cwd: this.o.cwd, reason })) {
			const x = r as { skillPaths?: string[]; promptPaths?: string[] } | undefined;
			skills.push(...(x?.skillPaths ?? []));
			prompts.push(...(x?.promptPaths ?? []));
		}
		if (!skills.length && !prompts.length) return;
		this.o.skillPaths = [...new Set([...(this.o.skillPaths ?? []), ...skills])];
		this.o.promptTemplates = [...new Set([...(this.o.promptTemplates ?? []), ...prompts])];
		this.templates = this.findTemplates();
		const before = new Set(this.skills.map((s) => s.name));
		const added = this.findSkills().filter((s) => !before.has(s.name));
		if (added.length) this.skills = [...this.skills, ...added];
	}

	/** before_provider_request / after_provider_response hooks, only when an extension listens. */
	private providerHooks(): Record<string, unknown> {
		const h = this.plugins;
		if (!h) return {};
		const o: Record<string, unknown> = {};
		if (h.hasHandlers("before_provider_request"))
			o.onPayload = async (payload: unknown) => {
				let cur = payload;
				for (const r of await h.emit("before_provider_request", { payload: cur })) if (r !== undefined) cur = r;
				return cur === payload ? undefined : cur;
			};
		if (h.hasHandlers("before_provider_headers")) {
			// As in pi: handlers edit the request's own headers object in place (null removes a
			// header) and that object goes on to the provider. pi-cursor-sdk keys its per-request
			// state on the object's identity, so a copy would lose it.
			o.transformHeaders = async (headers: Record<string, string | null>) => {
				await h.emit("before_provider_headers", { headers });
				return headers;
			};
		}
		if (h.hasHandlers("provider_stream_event"))
			o.onProviderStreamEvent = async (data: unknown, model: { provider?: string; api?: string; id?: string }) => {
				await h.emit("provider_stream_event", { data, provider: model.provider, api: model.api, model: model.id });
			};
		if (h.hasHandlers("after_provider_response"))
			o.onResponse = async (r: { status: number; headers: Record<string, string> }) => {
				await h.emit("after_provider_response", { status: r.status, headers: r.headers });
			};
		return o;
	}

	/** Variables for bash commands, read when each command starts, and the shell settings. */
	private shellContext(env: NodeJS.ProcessEnv) {
		const ps = piSettings(env);
		return {
			vars: () => ({
				...bothNames({
					SESSION_ID: this.session?.id,
					SESSION_FILE: this.session && !this.session.ephemeral ? this.session.path : undefined,
					PROVIDER: this.providerId,
					MODEL: this.modelId ? parseRef(this.catalog, this.modelId, this.providerId).id : undefined,
					REASONING_LEVEL: this.agent?.state.thinkingLevel,
				}),
				// The data folder is passed on to processes the agent starts (a ta started there uses it too).
				TA_AGENT_DIR: agentDir(env),
				PI_CODING_AGENT_DIR: agentDir(env),
			}),
			shell: typeof ps.shellPath === "string" ? ps.shellPath.replace(/^~(?=$|\/)/, env.HOME ?? "~") : undefined,
			prefix: typeof ps.shellCommandPrefix === "string" ? ps.shellCommandPrefix : undefined,
		};
	}

	/** Discovered skills (unless --no-skills), plugin skills, then --skill paths. */
	private findSkills(): Skill[] {
		const env = this.o.env ?? process.env;
		const found = this.o.noSkills ? [] : discoverSkills(this.o.cwd, agentDir(env));
		const add = (s: Skill) => {
			if (!found.some((k) => k.name === s.name)) found.push(s);
		};
		if (!this.o.noSkills) for (const d of pluginSkillDirs(agentDir(env), env)) for (const s of discoverSkillsIn(d)) add(s);
		for (const p of this.o.skillPaths ?? []) for (const s of skillsFromPath(resolvePath(this.o.cwd, p))) add(s);
		return found;
	}

	/** Prompt templates: discovered (project ones only when trusted) unless --no-prompt-templates, plus --prompt-template paths. */
	private findTemplates() {
		const env = this.o.env ?? process.env;
		return loadTemplates(agentDir(env), this.o.cwd, this.o.promptTemplates ?? [], !this.o.noPromptTemplates).filter((t) => !(t.path.startsWith(join(this.o.cwd, ".ta")) || t.path.startsWith(join(this.o.cwd, ".pi"))) || isTrusted(this.o.cwd, env));
	}

	/** Every tool there is (before --tools / defaultTools / setActiveTools pick). */
	private allToolDefs(): AgentTool<any>[] {
		const env = this.o.env ?? process.env;
		return dedupeTools([...withOverrides([...makeTools(this.o.cwd, this.shellContext(env)), ...makeSearchTools(this.o.cwd)], this.plugins?.tools ?? []), ...this.extraTools(this.provider, env), ...(this.mcp?.tools() ?? []), this.codemodeTool(), this.toolSearchTool()]);
	}

	/** tool_search: loads codemode/deferred tools for the next call, recorded on the branch. */
	private toolSearchTool(): AgentTool<any> {
		return makeToolSearchTool({
			all: (): ExposedTool[] => this.allToolDefs() as ExposedTool[],
			active: () => this.agent.state.tools.map((t) => t.name),
			load: (names) => {
				for (const n of names) this.loadedByToolSearch.add(n);
				this.persist();
				this.session.appendCustom(TOOL_SEARCH_ENTRY, { loaded: names });
				this.refreshTools();
			},
		});
	}

	/**
	 * pi's prompt sections for tools that are not declared: `mcp_servers` (servers whose tools are
	 * reached through codemode or tool_search, one line each) and `codemode` (what scripts can call,
	 * declarations up to settings codemode.inlineBudget tokens). When they differ from the
	 * conversation's current ones, a system message patches just those sections, so earlier
	 * messages stay cached (as pi appends them).
	 */
	private async syncToolSections(): Promise<void> {
		const env = this.o.env ?? process.env;
		const all = this.allToolDefs() as ExposedTool[];
		const active = new Set(this.agent.state.tools.map((t) => t.name));
		const want: Record<string, string | null> = { mcp_servers: null, codemode: null };
		// mcp_servers: every enabled server with codemode or deferred tools.
		if (this.mcp) {
			const lines: string[] = [];
			const reaches = new Set<string>();
			for (const spec of this.mcp.servers().filter((x) => this.mcp!.isEnabled(x.name)).sort((a, b) => a.name.localeCompare(b.name))) {
				const ex = new Set([spec.exposure ?? "codemode", ...Object.values(spec.toolExposure ?? {})]);
				if (!ex.has("codemode") && !ex.has("deferred")) continue;
				const via = ex.has("codemode") ? "codemode" : TOOL_SEARCH;
				reaches.add(via);
				const summary = (spec.description ?? this.mcp.instructions.get(spec.name)?.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 250);
				lines.push(`- mcp__${spec.name} (${via})${summary ? `: ${summary}` : ""}`);
			}
			if (lines.length) {
				let intro = "MCP servers whose tools are not declared to you.";
				if (reaches.has("codemode")) intro += " Call the tools of `codemode` servers from codemode scripts.";
				if (reaches.has(TOOL_SEARCH)) intro += " Load the tools of `tool_search` servers with `tool_search`.";
				want.mcp_servers = [intro, ...lines].join("\n").slice(0, 4096);
			}
		}
		// codemode: while it is active, the tools scripts can call that are not declared.
		if (active.has(CODEMODE_TOOL)) {
			const listed = all.filter((t) => t.exposure === "codemode" || t.exposure === "deferred");
			if (listed.length) {
				const budget = Number((piSettings(env).codemode as { inlineBudget?: unknown } | undefined)?.inlineBudget);
				const { codemodeSection } = await import("@earendil-works/pi-codemode/discovery");
				const namespaces = [...new Map(listed.flatMap((t) => (t.namespace ? [[t.namespace.name, t.namespace]] : []))).values()];
				want.codemode =
					codemodeSection(
						{ tools: listed.filter((t) => t.exposure !== "deferred").map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as object, namespace: t.namespace?.name })), namespaces } as never,
						Number.isFinite(budget) && budget >= 0 ? budget : 0,
					) ?? null;
			}
		}
		const cur = (getCurrentSystemMessage(this.agent.state.messages as never) as { sections?: Record<string, string> } | undefined)?.sections ?? {};
		const patch: Record<string, string | null> = {};
		for (const [k, v] of Object.entries(want)) if ((cur[k] ?? null) !== v) patch[k] = v;
		if (!Object.keys(patch).length) return;
		this.agent.state.messages = [...this.agent.state.messages, { role: "system", content: "", sections: patch, timestamp: Date.now() } as AgentMessage];
		this.persist();
	}

	/** pi's cache warming (settings cacheWarming; Anthropic models and models.json promptCache). */
	readonly cacheWarmer = new CacheWarmer({
		mode: () => cacheWarmingMode(piSettings(this.o.env ?? process.env), this.o.env ?? process.env),
		promptTokens: () => {
			for (const e of [...this.session.branch()].reverse()) {
				const u = e.type === "message" ? (e as unknown as { message: { role: string; usage?: { input: number; cacheRead: number; cacheWrite: number } } }).message : undefined;
				if (u?.role === "assistant" && u.usage) return u.usage.input + u.usage.cacheRead + u.usage.cacheWrite;
			}
			return 0;
		},
		warm: async (r, signal) => {
			const msg = (await this.models.streamSimple(r.model as never, r.context as never, getCacheWarmingRequestOptions(r.options as never, signal) as never).result()) as { stopReason?: string; provider?: string; model?: string; responseModel?: string; usage?: { cost?: { total?: number } } };
			if (msg.stopReason === "error" || msg.stopReason === "aborted") return undefined;
			this.persist();
			this.session.appendUsage({ kind: "cache_warm", provider: msg.provider, model: msg.responseModel ?? msg.model, usage: msg.usage });
			return msg as never;
		},
		decide: async (ev) => {
			if (!this.plugins?.hasHandlers("cache_warming_decision")) return ev.action;
			let action = ev.action;
			for (const r of await this.plugins.emit("cache_warming_decision", ev)) {
				const a = (r as { action?: string } | undefined)?.action;
				if (a === "warm" || a === "stop") action = a;
			}
			return action;
		},
		onWarmed: ({ costTotal }) => {
			if (noticesOf(piSettings(this.o.env ?? process.env)).cacheWarming) this.o.onNotice?.(cacheWarmedNotice(costTotal));
		},
	});

	/** Notices about a finished response (settings notices.*), as one-line notes. */
	private turnNotices(m: { role: "assistant"; stopReason?: string; provider?: string; model?: string }): void {
		if (m.stopReason === "error" || m.stopReason === "aborted") return;
		const n = noticesOf(piSettings(this.o.env ?? process.env));
		if (!n.cacheMisses && !n.reasoningDrops) return;
		const branch = this.session.branch();
		if (n.cacheMisses) {
			const read = (this.agent.state.model as { cost?: { cacheRead?: number } }).cost?.cacheRead ?? 0;
			const miss = detectCacheMiss(branch, m as never, read / 1_000_000);
			const text = miss && cacheMissNotice(miss);
			if (text) this.o.onNotice?.(text);
		}
		if (n.reasoningDrops) {
			const prev = [...branch].reverse().find((e) => e.type === "message" && (e as unknown as { message: { role: string } }).message.role === "assistant") as { message?: unknown } | undefined;
			const text = reasoningDropNotice(m as never, prev?.message as never);
			if (text) this.o.onNotice?.(text);
		}
	}

	/** Anthropic subscription (sk-ant-oat…) in use: warn once per runtime (warnings.anthropicExtraUsage). */
	private anthropicWarned = false;
	private async warnAnthropicSubscription(): Promise<void> {
		if (this.anthropicWarned || this.providerId !== "anthropic") return;
		const w = (piSettings(this.o.env ?? process.env).warnings ?? {}) as { anthropicExtraUsage?: boolean };
		if (w.anthropicExtraUsage === false) return;
		try {
			const cred = (readAuth(this.o.env ?? process.env) as Record<string, { type?: string; key?: string; access?: string }>).anthropic;
			const key = cred?.type === "oauth" ? "sk-ant-oat" : cred?.key ?? (this.o.env ?? process.env).ANTHROPIC_API_KEY;
			if (cred?.type !== "oauth" && !isAnthropicSubscriptionKey(key)) return;
		} catch {
			return;
		}
		this.anthropicWarned = true;
		this.o.onNotice?.(ANTHROPIC_SUBSCRIPTION_WARNING);
	}

	/** mcp.json "autoEnableCodemode" (default true): a server with codemode tools turns codemode on. */
	private autoCodemode = true;
	/** The servers' first connection, awaited (bounded) before the first prompt. */
	private mcpConnecting?: Promise<void>;

	/** codemode tool; scripts call the active tools (and MCP tools, active or not). */
	private codemodeTool() {
		return makeCodemodeTool({
			tools: () => dedupeTools([...this.agent.state.tools, ...(this.plugins?.tools ?? []), ...(this.mcp?.tools() ?? [])]),
			branch: () => this.session.branch(),
			appendEntry: (t, d) => this.session.appendCustom(t, d),
			pending: () => [...(this.plugins?.pendingNamespaces.values() ?? [])],
		});
	}

	/** Core + extra + plugin + MCP tools, deduped (core first). */
	refreshTools(): void {
		this.agent.state.tools = this.pickTools(this.allToolDefs());
	}

	/** --tools / --exclude-tools applied to a tool list. */
	/** Tools tool_search loaded on this branch (pi: they stay declared). */
	private loadedByToolSearch = new Set<string>();

	private pickTools<T extends { name: string }>(all: T[]): T[] {
		const env = this.o.env ?? process.env;
		const builtin = new Set(["read", "bash", "edit", "write"]);
		// pi's exposure: codemode/deferred tools (MCP by default) are not declared; codemode scripts
		// call them, tool_search loads them. hidden ones never reach this list.
		const exp = (t: T) => (t as { exposure?: string }).exposure;
		const indirect = all.filter((t) => exp(t) === "codemode" || exp(t) === "deferred");
		const tools = all.filter((t) => !indirect.includes(t) || this.loadedByToolSearch.has(t.name) || this.o.tools?.split(",").some((n) => n.trim() === t.name));
		// pi: a connected server with codemode tools turns codemode on, one with deferred tools turns
		// tool_search on (mcp.json "autoEnableCodemode": false prevents the codemode part).
		const auto = new Set<string>();
		if (indirect.some((t) => exp(t) === "codemode") && this.autoCodemode) auto.add(CODEMODE_TOOL);
		if (indirect.some((t) => exp(t) === "deferred")) auto.add(TOOL_SEARCH);
		let pool = tools;
		// --no-tools: nothing but what --tools names; --no-builtin-tools: drop read/bash/edit/write.
		// codemode and pi's read-only search tools (ls, find, grep) are off unless named
		// (--tools +codemode / --tools read,grep,find,ls, defaultTools ["+grep"]); so is powershell (Windows).
		const optIn = new Set([CODEMODE_TOOL, TOOL_SEARCH, "ls", "find", "grep", "powershell"]);
		pool = pool.filter((t) => !optIn.has(t.name) || auto.has(t.name));
		if (this.o.noTools) pool = this.o.tools ? tools : [];
		else if (this.o.noBuiltinTools) pool = pool.filter((t) => !builtin.has(t.name));
		// defaultTools setting: plain names replace the built-in set, +name/-name adjust it.
		const def = piSettings(env).defaultTools as string[] | undefined;
		if (Array.isArray(def) && !this.o.noTools) {
			const plain = def.filter((x) => !/^[+-]/.test(x));
			const minus = def.filter((x) => x.startsWith("-")).map((x) => x.slice(1));
			const plus = def.filter((x) => x.startsWith("+")).map((x) => x.slice(1));
			const named = (n: string) => plain.includes(n) || plus.includes(n);
			for (const n of optIn) if (named(n)) pool = [...pool, ...tools.filter((t) => t.name === n && !pool.includes(t))];
			if (plain.length || def.length === 0) pool = pool.filter((t) => !builtin.has(t.name) || plain.includes(t.name));
			pool = pool.filter((t) => !minus.includes(t.name));
		}
		if (!this.o.tools && !this.o.excludeTools) return pool;
		// Plain names pick from every tool; +name adds to the default set (pool), -name removes.
		const keep = new Set(selectTools(tools.map((t) => t.name), this.o.tools, this.o.excludeTools, pool.map((t) => t.name)));
		// Tools tool_search loaded are the model's own choice for this branch: --tools does not drop them.
		for (const n of this.loadedByToolSearch) keep.add(n);
		// pi: "--tools does not remove MCP tools unless one of its entries starts with mcp__". So
		// the way to reach them (codemode / tool_search, switched on for them above) stays too,
		// unless --exclude-tools names it or --tools names MCP tools explicitly.
		const namesMcp = (this.o.tools ?? "").split(",").some((x) => x.trim().replace(/^[+-]/, "").startsWith("mcp__"));
		const excluded = new Set((this.o.excludeTools ?? "").split(",").map((x) => x.trim()));
		if (!namesMcp) {
			for (const n of auto) if (!excluded.has(n)) keep.add(n);
			for (const t of all) if (t.name.startsWith("mcp__") && (t as { exposure?: string }).exposure === "direct" && !excluded.has(t.name) && !excluded.has("mcp__*")) keep.add(t.name);
		}
		return all.filter((t) => keep.has(t.name) && (tools.includes(t) || auto.has(t.name)));
	}

	/**
	 * /reload: rules files (as a system update when changed), skills,
	 * templates, plugins, MCP servers. Returns what changed, for the UI.
	 */
	async reload(): Promise<string[]> {
		const env = this.o.env ?? process.env;
		const out: string[] = [];
		const rules = contextFiles(this.o.cwd, agentDir(env), env);
		const stale = staleContextFiles(rules, getCurrentSystemPrompt(this.agent.state.messages as never));
		if (stale.length) {
			const m = {
				role: "system",
				content: "",
				sections: { tim_agent_rules: `Current instructions from rules files (they apply from here on and take precedence over older copies):\n\n${contextBlock(stale)}` },
				timestamp: Date.now(),
			} as AgentMessage;
			this.agent.state.messages = [...this.agent.state.messages, m];
			this.persist();
			out.push(`rules: ${stale.map((f) => f.path).join(", ")}`);
		} else out.push("rules: unchanged");
		const skillsFound = this.findSkills();
		const before = this.skills.length;
		this.skills = selectSkills(skillsFound, env.TA_SKILLS);
		out.push(`skills: ${this.skills.length}${this.skills.length !== before ? ` (was ${before})` : ""}`);
		this.templates = this.findTemplates();
		out.push(`templates: ${this.templates.length}`);
		if (this.mcp) {
			this.mcp.close();
			this.mcp = undefined;
		}
		const specs = loadMcpConfig(agentDir(env), this.o.cwd, isTrusted(this.o.cwd, env));
		if (env.TA_MCP !== "0" && !this.o.noMcp) {
			this.mcp = new McpHub(specs, env, this.o.cwd, new Set(loadUserSettings(env).mcpDisabled ?? []), () => {
				this.refreshTools();
				this.o.onMcpChange?.();
			});
		}
		// Plugins after the hub: their registerMcpServer calls land in the new one.
		if (this.plugins) {
			await this.plugins.reload();
			this.plugins.flushPending();
			if (this.plugins.hasHandlers("resources_discover")) await this.discoverResources("reload");
			out.push(`plugins: ${this.plugins.loaded.length}`);
		}
		if (this.mcp && specs.length) {
			await this.mcp.connectAll();
			out.push(`mcp: ${this.mcp.list().filter((x) => x.state === "connected").length}/${specs.length} connected`);
		}
		this.refreshTools();
		return out;
	}

	/** Expand a /template invocation, or undefined when the name is not a template. */
	expandTemplate(text: string): string | undefined {
		const m = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (!m) return undefined;
		const t = this.templates.find((x) => x.name === m[1]);
		return t ? expandTemplate(t.body, m[2] ?? "") : undefined;
	}

	private written = new WeakSet<object>();
	/** Rules update for a resumed session, not yet on disk. */
	private pendingRules?: AgentMessage;

	/** Append every message not yet on disk, in state order (system first). */
	private persist(): void {
		for (const m of this.agent.state.messages) {
			if (this.written.has(m as object) || this.recallMsgs.has(m as object)) continue;
			const id = this.session.appendMessage(m);
			this.entryOf.set(m as object, id);
			this.written.add(m as object);
		}
	}


	/** Context size of what the next request will send. */
	contextTokens(): number {
		return estimateContextTokens(this.agent.state.messages);
	}

	/** True once a provider reply after the last compaction reported real usage. */
	contextMeasured(): boolean {
		const msgs = this.agent.state.messages;
		const sum = msgs.findIndex(isSummaryMessage);
		return msgs.slice(sum + 1).some((m) => m.role === "assistant" && ((m as { usage?: { totalTokens?: number } }).usage?.totalTokens ?? 0) > 0);
	}

	/** Compact when over the threshold (or when forced). Returns true if it compacted. */
	/** compaction reason for the session_compact events: manual, threshold or overflow. */
	private compactReason: "manual" | "threshold" | "overflow" = "threshold";

	async maybeCompact(signal?: AbortSignal, opts: { force?: boolean; focus?: string; reason?: "manual" | "threshold" | "overflow" } = {}): Promise<boolean> {
		const window = this.agent.state.model.contextWindow;
		const before = this.contextTokens();
		if (!opts.force && !shouldCompact(before, window, this.compaction)) return false;
		this.compacting = true;
		this.compactReason = opts.reason ?? (opts.force ? "manual" : "threshold");
		try {
			return await this.compact(before, signal, opts.focus);
		} catch (e) {
			// A failed compaction leaves the session untouched; the run continues.
			this.log(`compaction failed: ${(e as Error).message}`);
			this.o.onCompaction?.({ phase: "failed", error: (e as Error).message });
			const aborted = (e as Error).message === "aborted";
			await this.plugins?.emit("session_compact_failed", { reason: this.compactReason, aborted, willRetry: this.compactReason === "overflow", fromExtension: false, ...(aborted ? {} : { errorMessage: (e as Error).message }) });
			return false;
		} finally {
			this.compacting = false;
		}
	}

	private async compact(tokensBefore: number, signal?: AbortSignal, focus?: string): Promise<boolean> {
		this.persist();
		const msgs = this.agent.state.messages;
		// Checkpoint = every system message merged (base prompt + later updates such
		// as a rules refresh), so nothing the model was told is lost by compaction.
		const system = msgs.some((m) => m.role === "system") ? (getCurrentSystemMessage(msgs as never) as unknown as AgentMessage | undefined) : undefined;
		// Skip the leading system message and a previous summary block.
		let start = msgs[0]?.role === "system" ? 1 : 0;
		if (msgs[start] && isSummaryMessage(msgs[start])) start++;
		// keepRecentTokens (default 20k) can be larger than the window allows: a 24k window with
		// a 16k reserve compacts at 8k, so keeping 20k means nothing is ever old enough and
		// compaction silently never happens (the run then fails on "length"). Keep at most half
		// of what may be in context.
		const window = this.agent.state.model.contextWindow;
		const room = window > 0 ? Math.max(1024, Math.floor((window - this.compaction.reserveTokens) / 2)) : this.compaction.keepRecentTokens;
		const keep = Math.min(this.compaction.keepRecentTokens, room);
		const cut = findCutIndex(msgs, keep, start);
		if (cut < 0) return false;
		// The kept boundary must be a persisted message (skip e.g. the unsaved recall block).
		let k = cut;
		while (k < msgs.length && !this.entryOf.get(msgs[k] as object)) k++;
		const firstKeptEntryId = k < msgs.length ? this.entryOf.get(msgs[k] as object) : undefined;
		if (!firstKeptEntryId) {
			this.log("compaction skipped: first kept message has no session entry");
			return false;
		}
		const prev = this.session.lastCompaction();
		const toSummarize = msgs.slice(start, k).filter((m) => !this.recallMsgs.has(m as object));
		// session_before_compact: an extension may cancel or provide the summary.
		let given: { summary: string; usage?: unknown } | undefined;
		if (this.plugins?.hasHandlers("session_before_compact")) {
			const preparation = { firstKeptEntryId, tokensBefore, messagesToSummarize: toSummarize, previousSummary: prev?.summary, isSplitTurn: false };
			for (const r of await this.plugins.emit("session_before_compact", { preparation, branchEntries: this.session.branch(), customInstructions: focus, reason: this.compactReason, willRetry: this.compactReason === "overflow", signal })) {
				const x = r as { cancel?: boolean; compaction?: { summary?: string; usage?: unknown } } | undefined;
				if (x?.cancel) {
					this.log("compaction cancelled by an extension");
					return false;
				}
				if (x?.compaction?.summary) given = { summary: x.compaction.summary, usage: x.compaction.usage };
			}
		}
		this.o.onCompaction?.({ phase: "start", tokensBefore, messages: toSummarize.length });
		const files = fileLists(toSummarize, prev?.details);
		const request = {
			systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
			messages: [{ role: "user", content: [{ type: "text", text: summaryPrompt(serializeConversation(toSummarize), prev ? stripFiles(prev.summary) : undefined, focus, summaryMaxChars(this.o.env ?? process.env)) }], timestamp: Date.now() }],
		};
		const r = given ? { text: given.summary, usage: given.usage } : await this.summarizeRequest(request, "compact", signal);
		const text = r.text;
		// A summary is re-read on every turn after the compaction: keep it compact (the prompt
		// asks for it; this is the hard stop for a model that writes a long one anyway).
		const summary = capSummary(given ? text : text + formatFiles(files), summaryMaxChars(this.o.env ?? process.env));
		const compactionId = this.session.appendCompaction({ summary, firstKeptEntryId, tokensBefore, systemMessage: system, details: files, usage: r.usage });
		// Rebuild in-memory context exactly as a reload would: checkpoint + summary + kept.
		const summaryMsg = { role: "user", content: `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}`, timestamp: Date.now() } as AgentMessage;
		this.written.add(summaryMsg as object);
		// The merged system message lives in the compaction entry (checkpoint), not as a message.
		if (system) this.written.add(system as object);
		const kept = msgs.slice(k).filter((m) => m.role !== "system");
		this.agent.state.messages = [...(system ? [system] : []), summaryMsg, ...kept];
		const after = this.contextTokens();
		this.o.onCompaction?.({ phase: "done", tokensBefore, tokensAfter: after, messages: toSummarize.length });
		if (noticesOf(piSettings(this.o.env ?? process.env)).compactionCosts) {
			const n = summaryCostNotice("compaction", r.usage as never);
			if (n) this.o.onNotice?.(n);
		}
		// session_compact (pi-hindsight resets its per-session state on it).
		await this.plugins?.emit("session_compact", { compactionEntry: this.session.getEntry(compactionId), fromExtension: !!given, reason: this.compactReason, willRetry: this.compactReason === "overflow" });
		return true;
	}

	/**
	 * One summarization request with the turn retry policy (summaries are retried
	 * too): a proxy blip must not fail a compaction or a branch summary.
	 */
	private async summarizeRequest(request: unknown, kind: string, signal?: AbortSignal): Promise<{ text: string; usage?: unknown }> {
		// A stalled connection used to hang compaction until the whole turn was killed (rig4: one
		// summary waited 20+ min after a socket hang-up). Each attempt gets its own time limit
		// (TA_SUMMARY_TIMEOUT_MS, default 3 min); a timeout counts as a retryable error.
		const limitMs = Number((this.o.env ?? process.env).TA_SUMMARY_TIMEOUT_MS) || 180_000;
		const summarize = async () => {
			const attempt = new AbortController();
			const onOuter = () => attempt.abort();
			signal?.addEventListener("abort", onOuter, { once: true });
			const timer = setTimeout(() => attempt.abort(), limitMs);
			try {
				const r = (await this.models.completeSimple(this.agent.state.model, request as never, { ...this.requestOptions(), signal: attempt.signal, sessionId: `${this.session.id}-${kind}`, cacheRetention: "none" } as never)) as unknown as { stopReason?: string; errorMessage?: string };
				// Aborted by our timer (not by the user): report it as a retryable network error.
				if (r.stopReason === "aborted" && !signal?.aborted) return { ...r, stopReason: "error", errorMessage: `${kind} request timed out after ${Math.round(limitMs / 1000)}s (network timeout)` };
				return r;
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onOuter);
			}
		};
		let res = await summarize();
		const env = this.o.env ?? process.env;
		const { max, base, cap } = this.retryPolicy(env);
		for (let attempt = 1; attempt <= max && res.stopReason === "error" && isRetryableAssistantError(res as never) && !signal?.aborted; attempt++) {
			const delayMs = Math.min(base * 2 ** (attempt - 1), cap);
			this.o.onRetry?.({ attempt, max, delayMs, error: res.errorMessage ?? "error" });
			this.log(`${kind} retry ${attempt}/${max} in ${delayMs}ms: ${res.errorMessage}`);
			const stopped = await new Promise<boolean>((done) => {
				const t = setTimeout(() => done(false), delayMs);
				signal?.addEventListener("abort", () => (clearTimeout(t), done(true)), { once: true });
			});
			if (stopped) break;
			res = await summarize();
		}
		const r = res as unknown as { stopReason?: string; errorMessage?: string; content: Array<{ type: string; text?: string }>; usage?: unknown };
		if (r.stopReason === "aborted") throw new Error("aborted");
		if (r.stopReason === "error") throw new Error(r.errorMessage ?? "summarization error");
		if (r.stopReason === "length") throw new Error("summary hit the token cap");
		if (r.content.some((b) => b.type === "toolCall")) throw new Error("summarizer tried to call a tool");
		const text = r.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
		if (!text) throw new Error("empty summary");
		return { text, usage: r.usage };
	}

	/**
	 * /tree with a branch summary: summarize the path being left (from the
	 * current leaf back to the common ancestor with target), move the leaf to
	 * target and append a branch_summary entry, so the next turn knows what
	 * happened on the other branch. Without anything to summarize it just moves.
	 */
	async branchTo(targetId: string | null, o: { summarize: boolean; focus?: string; signal?: AbortSignal }): Promise<"summarized" | "moved" | "cancelled"> {
		this.persist();
		const left = this.session.abandonedPath(targetId);
		const msgs = left.filter((e) => e.type === "message").map((e) => e.message as AgentMessage).filter((m) => m.role !== "system");
		const oldLeafId = this.session.leafId;
		// session_before_tree: cancel, give the summary, or change its instructions.
		let given: string | undefined;
		if (this.plugins?.hasHandlers("session_before_tree")) {
			const preparation = { targetId, oldLeafId, entriesToSummarize: left, userWantsSummary: o.summarize, customInstructions: o.focus };
			for (const r of await this.plugins.emit("session_before_tree", { preparation, signal: o.signal })) {
				const x = r as { cancel?: boolean; summary?: { summary?: string }; customInstructions?: string } | undefined;
				if (x?.cancel) return "cancelled";
				if (x?.summary?.summary) given = x.summary.summary;
				if (x?.customInstructions) o = { ...o, focus: x.customInstructions };
			}
		}
		const done = async (how: "summarized" | "moved", fromExtension = false) => {
			await this.plugins?.emit("session_tree", { newLeafId: this.session.leafId, oldLeafId, ...(how === "summarized" ? { summaryEntry: this.session.getLeafEntry() } : {}), fromExtension });
			return how;
		};
		if (!o.summarize || !msgs.length) {
			this.moveTo(targetId);
			return done("moved");
		}
		if (given) {
			const files = fileLists(msgs);
			this.session.branchWithSummary(targetId, given, files);
			this.moveTo(this.session.leafId);
			return done("summarized", true);
		}
		const files = fileLists(msgs);
		const conversation = serializeConversation(msgs);
		const instructions = o.focus ? `${BRANCH_SUMMARY_PROMPT}\n\nAdditional focus: ${o.focus}` : BRANCH_SUMMARY_PROMPT;
		const request = {
			systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
			messages: [{ role: "user", content: [{ type: "text", text: `<conversation>\n${conversation}\n</conversation>\n\n${instructions}` }], timestamp: Date.now() }],
		};
		const r = await this.summarizeRequest(request, "branch", o.signal);
		this.session.branchWithSummary(targetId, BRANCH_SUMMARY_PREAMBLE + r.text + formatFiles(files), files, r.usage);
		if (noticesOf(piSettings(this.o.env ?? process.env)).compactionCosts) {
			const n = summaryCostNotice("branch", r.usage as never);
			if (n) this.o.onNotice?.(n);
		}
		this.moveTo(this.session.leafId);
		return done("summarized");
	}

	/** Switch model for the rest of the session (compatible model_change entry). */
	/** Model, thinking level or name changed (any path: UI, RPC, plugins); the phone hears it. */
	onStateChange?: () => void;

	setModel(id: string): void {
		if (!id.trim() || id.endsWith("/")) throw new Error(`no model id in "${id}"`);
		const { provider: provId, spec } = this.resolveRef(id);
		if (!spec.id) throw new Error(`no model id in "${id}"`);
		const models = this.registry(provId, spec);
		const model = models.getModel(provId, spec.id);
		if (!model) throw new Error(`model ${refOf(provId, spec.id)} unavailable`);
		this.primeKey(provId);
		void this.keyFor(provId).catch(() => {}); // start fetching the key now
		this.models = models;
		this.providerId = provId;
		this.agent.state.model = model;
		this.modelId = refOf(provId, spec.id);
		if (provId !== PLACEHOLDER_PROVIDER) this.unconfigured = false;
		this.compaction = compactionSettings(provId, spec.id, this.o.env ?? process.env);
		this.session.appendModelChange(provId, spec.id);
		this.onStateChange?.();
	}

	/** The system prompt for the current model and skills (built at start, and again after onboarding). */
	private buildSystemPrompt(env: NodeJS.ProcessEnv): string {
		const rules = contextFiles(this.o.cwd, agentDir(env), env);
		const style = env.TA_PROMPT === "v1" || env.TA_PROMPT === "v2" || env.TA_PROMPT === "v3" || env.TA_PROMPT === "v4" ? env.TA_PROMPT : "v5";
		// A tab waiting for its first model (onboarding) names no model in the prompt.
		const model = this.unconfigured ? undefined : this.modelId;
		const base = systemPrompt(this.o.cwd, rules, this.skills, style, model, this.o.systemPrompt ? readMaybeFile(this.o.systemPrompt, this.o.cwd) : systemMdBase(this.o.cwd, agentDir(env), isTrusted(this.o.cwd, env)));
		return withAppended(base, this.o.appendSystemPrompt, this.o.cwd);
	}

	/** Point the key state at a provider: its literal key now, or its `!command` started in the background. */
	private primeKey(provId: string): void {
		const env = this.o.env ?? process.env;
		const p = this.catalog.providers[provId];
		(this as { provider: ProviderSpec | undefined }).provider = p;
		this.apiKeyNow = undefined;
		this.apiKeyP = undefined;
		this.keys.delete(provId);
		if (!p) return;
		try {
			this.apiKeyNow = this.o.apiKey && (!this.o.model || !this.o.model.includes("/")) ? this.o.apiKey : quickApiKey(p.apiKey, env);
		} catch {
			this.apiKeyNow = undefined;
		}
		// Key commands run in the background: never wait for one at a switch.
		if (this.apiKeyNow === undefined && typeof p.apiKey === "string" && p.apiKey.startsWith("!")) {
			this.apiKeyP = runKeyCommandAsync(p.apiKey.slice(1).trim()).then((k) => (this.apiKeyNow = k));
			this.apiKeyP.catch(() => {});
		}
	}

	/** A model change the user made (picker, /model, Ctrl+P): plugins hear model_select. */
	async selectModel(id: string): Promise<void> {
		this.setModel(id);
		await this.plugins?.emit("model_select", { model: this.pluginModel(this.modelId), source: "set" });
	}

	/** Thinking levels this model accepts (getSupportedThinkingLevels). */
	thinkingLevels(): Level[] {
		return getSupportedThinkingLevels(this.agent.state.model as never) as Level[];
	}

	/** Next supported level after the current one (Shift+Tab); undefined if the model has none. */
	cycleThinking(): Level | undefined {
		const levels = this.thinkingLevels();
		if (levels.length <= 1) return undefined;
		const cur = levels.indexOf(this.agent.state.thinkingLevel as Level);
		const next = levels[(cur + 1) % levels.length];
		this.setThinking(next);
		return next;
	}

	/** Models already warned about (once per model per process). */
	private thinkingWarned = new Set<string>();
	/** Warn once when this model's thinking level cannot reach the server (see thinkingUnexpressed). */
	private warnThinking(m: { provider?: string; id?: string; api?: string; reasoning?: boolean; compat?: Record<string, unknown> }): void {
		const key = `${m.provider}/${m.id}`;
		if (this.thinkingWarned.has(key)) return;
		const why = thinkingUnexpressed(m);
		if (!why) return;
		this.thinkingWarned.add(key);
		const msg = `thinking level for ${key} is not sent: ${why}`;
		this.o.log?.(msg);
		// The UI shows it in the transcript; everything else (headless -p, json, rpc) on stderr,
		// never stdout (that carries the answer / the protocol).
		if (this.thinkingNotice) this.thinkingNotice(msg);
		else process.stderr.write(`ta: ${msg}\n`);
	}
	/** Set by the UI to show the warning in the transcript; headless runs print it to stderr. */
	thinkingNotice?: (msg: string) => void;
	/** A notice shown once per key per runtime (same channel as the thinking warning). */
	private noteOnce(key: string, msg: string): void {
		if (this.thinkingWarned.has(key)) return;
		this.thinkingWarned.add(key);
		this.o.log?.(msg);
		if (this.thinkingNotice) this.thinkingNotice(msg);
		else process.stderr.write(`ta: ${msg}\n`);
	}

	setThinking(level: string): void {
		if (!LEVELS.includes(level as Level)) throw new Error(`thinking level must be one of ${LEVELS.join(", ")}`);
		const previousLevel = this.agent.state.thinkingLevel;
		this.agent.state.thinkingLevel = level as Level;
		this.session.appendThinkingLevel(level);
		if (previousLevel !== level) void this.plugins?.emit("thinking_level_select", { level, previousLevel });
		if (previousLevel !== level) this.onStateChange?.();
	}

	/**
	 * Load plugins (see pi-ext.ts), then build the runtime with their tools,
	 * and emit session_start. Use this instead of `new Runtime()`.
	 */
	static async create(o: RunOptions): Promise<Runtime> {
		const env = o.env ?? process.env;
		// Built-in providers (pi-ai's list) and the llama.cpp router are looked up while the plugins
		// load, not after: they are independent and each takes tens of ms.
		const providersEarly = Promise.all([o.builtinProviders ?? signedInBuiltins(env, o.log), o.llamaProvider ?? (env.PI_OFFLINE === "1" ? undefined : import("./llama.ts").then((m) => m.llamaProvider(env)))]);
		// Other agents take no lock, so ask herdr whether another agent's pane has this session open:
		// two writers in one transcript fork it. TA_FORCE=1 overrides.
		if (o.session && env.TA_FORCE !== "1") {
			const file = findSessionFile(sessionsRootOf(env, o.cwd), o.session);
			if (file) {
				const real = (p: string) => {
					try {
						return realpathSync.native(p);
					} catch {
						return p;
					}
				};
				const mine = real(file);
				const pi = (await piSessionsInHerdr(env)).find((s) => real(s.path) === mine);
				if (pi) throw new Error(`session ${o.session} is open in another agent (herdr pane ${pi.pane}); quit it there first, or open a copy (TA_FORCE=1 to override)`);
			}
		}
		// -e paths load even with --no-extensions.
		const files = [...(o.noExtensions ? [] : pluginFiles(agentDir(env), env)), ...(o.extensions ?? []).filter((e) => !e.startsWith("builtin:")).flatMap((e) => resolvePlugin((o.cwd, e.replace(/^~(?=\/)/, process.env.HOME ?? "~")), agentDir(env)))];
		let rt: Runtime | undefined;
		let host: PiExtensionHost | undefined;
		if (files.length) {
			host = new PiExtensionHost({
				cwd: o.cwd,
				mode: o.mode ?? "print",
				isIdle: () => !rt?.agent.state.isStreaming,
				hasPendingMessages: () => rt?.agent.hasQueuedMessages() ?? false,
				// The session exists only after construction; plugins read it lazily.
				session: {
					getSessionId: () => rt?.session.id ?? "",
					getSessionFile: () => rt?.session.path,
					getEntries: () => (rt?.session.getEntries() ?? []) as never,
					getEntry: (id: string) => rt?.session.getEntry(id),
					getLeafEntry: () => rt?.session.getLeafEntry(),
					getLeafId: () => rt?.session.leafId ?? null,
					buildSessionProjection: () => rt?.session.projection() ?? { messages: [], entries: [] },
					getCwd: () => o.cwd,
					getSessionDir: () => (rt ? dirname(rt.session.path) : ""),
					getSessionName: () => rt?.session.settings().name,
					getHeader: () => rt?.session.header,
					getBranch: () => rt?.session.branch() ?? [],
					getLabel: (id: string) => rt?.session.labels().get(id),
				},
				ui: o.pluginUi ?? { notify: (m) => (o.log ?? (() => {}))(m) },
				onChange: o.onPluginChange,
				onDisplay: o.onPluginDisplay,
				log: o.log,
			});
			host.cliFlags = o.extFlags ?? {};
			await host.load(files);
		}
		// project_trust: for a folder with project config (.pi, .agents/skills) whose trust is not
		// set for this run, the first extension answering yes/no decides; remember saves it.
		if (host?.hasHandlers("project_trust") && env.TA_TRUST === undefined && (fileExists(join(o.cwd, ".ta")) || fileExists(join(o.cwd, ".pi")) || fileExists(join(o.cwd, ".agents", "skills")))) {
			for (const r of await host.emit("project_trust", { cwd: o.cwd })) {
				const t = (r as { trusted?: string; remember?: boolean } | undefined)?.trusted;
				if (t !== "yes" && t !== "no") continue;
				if ((r as { remember?: boolean }).remember) setTrusted(o.cwd, t === "yes", env);
				o = { ...o, env: { ...env, TA_TRUST: t === "yes" ? "1" : "0" } };
				break;
			}
		}
		// A --flag that no extension registered is an error.
		const unknown = Object.keys(o.extFlags ?? {}).filter((f) => !host?.flagDefs.has(f));
		if (unknown.length) throw new Error(`unknown option ${unknown.map((f) => `--${f}`).join(", ")}${host ? "" : " (no extension registers it)"}`);
		const [builtins, llama] = await providersEarly;
		rt = new Runtime({ ...o, plugins: host, builtinProviders: builtins, llamaProvider: llama });
		rt.wirePlugins();
		o.onRuntime?.(rt);
		await host?.emit("session_start", { reason: o.startReason ?? (o.session || o.sessionStore ? "resume" : "startup"), ...(o.previousSessionFile ? { previousSessionFile: o.previousSessionFile } : {}) });
		// resources_discover: extensions add skill and prompt paths after session_start.
		if (host?.hasHandlers("resources_discover")) await rt.discoverResources("startup");
		return rt;
	}

	/** Stop the current run, including a pending retry backoff. Use instead of agent.abort(). */
	abort(): void {
		this.retryAbort?.abort();
		this.agent.abort();
	}

	/** The folder this session works in. */
	get cwd(): string {
		return this.o.cwd;
	}

	/** Automatic retry of transient errors (settings.retry, RPC set_auto_retry). */
	autoRetry = true;

	/** Stop a pending retry's backoff (the error stays as the last message). */
	abortRetry(): void {
		this.retryAbort?.abort();
	}

	/**
	 * Transient failures (connection reset, 5xx, rate limit...): drop the failed
	 * reply from context (context_edit) and continue from the same point,
	 * with exponential backoff. Context overflow is handled by compaction instead.
	 */
	private async retryTransient(): Promise<void> {
		const env = this.o.env ?? process.env;
		const { max, base, cap } = this.retryPolicy(env);
		if (!this.autoRetry) return;
		for (let attempt = 1; attempt <= max; attempt++) {
			const failed = this.agent.state.messages.at(-1) as (AgentMessage & { stopReason?: string; errorMessage?: string }) | undefined;
			if (failed?.role !== "assistant" || failed.stopReason !== "error") return;
			if (isContextOverflow(failed as never, this.agent.state.model.contextWindow)) return;
			if (!isRetryableAssistantError(failed as never)) return;
			const delayMs = Math.min(base * 2 ** (attempt - 1), cap);
			this.o.onRetry?.({ attempt, max, delayMs, error: failed.errorMessage ?? "error" });
			this.log(`retry ${attempt}/${max} in ${delayMs}ms: ${failed.errorMessage}`);
			this.retryAbort = new AbortController();
			const aborted = await new Promise<boolean>((done) => {
				const sig = this.retryAbort!.signal;
				const t = setTimeout(() => done(false), delayMs);
				sig.addEventListener("abort", () => (clearTimeout(t), done(true)), { once: true });
			});
			this.retryAbort = undefined;
			if (aborted) return; // Esc during the wait: keep the error, stop.
			this.persist();
			const id = this.entryOf.get(failed as object);
			if (id) this.session.appendOmit(id);
			this.agent.state.messages = this.agent.state.messages.slice(0, -1);
			await this.agent.continue();
		}
	}

	async shutdown(o: { reason?: string; targetSessionFile?: string } = { reason: "quit" }): Promise<void> {
		this.cacheWarmer.cancel();
		this.mcp?.close();
		await this.plugins?.shutdown(o);
	}

	/** Release this session (lock, plugins, MCP) before the process switches to another one. */
	async close(o: { reason?: string; targetSessionFile?: string } = { reason: "quit" }): Promise<void> {
		this.abort();
		await this.shutdown(o);
		unlockSession(this.session.path);
	}

	/** Optional tools, each only when its backend exists here. TA_TOOLS=core drops them all. */
	private hindsightPluginEnabled(env: NodeJS.ProcessEnv): boolean {
		return pluginSpecs(env).some((s) => /^(npm|pkg):pi-hindsight\b/.test(s));
	}

	private extraTools(provider: ProviderSpec | undefined, env: NodeJS.ProcessEnv) {
		if (env.TA_TOOLS === "core") return [];
		const out = provider ? [...webTools({ baseUrl: provider.baseUrl, apiKey: () => this.homeKey() })] : [];
		const hs = this.hindsightPluginEnabled(env) ? undefined : loadHindsight(env);
		if (hs) out.push(...hindsightTools(hs));
		return out;
	}

	/**
	 * /tree: move the session leaf to an entry (null = before the first one)
	 * and rebuild the model context from that branch. Everything loaded from the
	 * file counts as written, so nothing is appended twice.
	 */
	moveTo(entryId: string | null): void {
		this.session.setLeaf(entryId);
		const ctx = this.session.context();
		ctx.messages.forEach((m, i) => {
			const id = ctx.entryIds[i];
			if (id) this.entryOf.set(m as object, id);
			this.written.add(m as object);
		});
		this.agent.state.messages = ctx.messages;
	}

	private turnIndex = 0;
	/** The live context changed outside the loop (plugin context edits): resend it on the next request. */
	private contextDirty = false;

	/** Outcome of an assistant message. */
	private outcome(m: AgentMessage | undefined): "completed" | "error" | "aborted" {
		const r = (m as { stopReason?: string } | undefined)?.stopReason;
		return r === "aborted" ? "aborted" : r === "error" ? "error" : "completed";
	}

	/**
	 * Run a boundary event and apply what plugins return: context_edit
	 * entries change the live context too (not only the file), custom_message
	 * entries are shown and kept. Returns true when a plugin asked to continue.
	 */
	private async boundary(event: "turn_end" | "agent_before_settle", extra: Record<string, unknown>): Promise<boolean> {
		if (!this.plugins) return false;
		this.persist();
		const last = [...this.agent.state.messages].reverse().find((m) => m.role === "assistant");
		const r = await this.plugins.emitBoundary(event, {
			...extra,
			messageEntryId: last ? this.entryOf.get(last as object) : undefined,
			outcome: this.outcome(last),
			context: { contextMessages: this.agent.state.messages },
		});
		let edited = false;
		for (const e of r.entries) {
			if (e.type === "context_edit" && typeof e.targetId === "string") {
				this.session.appendContextEdit(e.targetId, (e.replacement ?? null) as never);
				edited = true;
			} else if (e.type === "custom_message") {
				this.session.appendCustomMessage(e as never);
				if (e.display !== false) this.o.onPluginDisplay?.(String(e.customType), e.details, e.content);
			}
		}
		if (edited) {
			this.syncContextFromSession();
			this.contextDirty = true;
		}
		return r.continue;
	}

	/** Rebuild the in-memory context from the session (after context edits), keeping the system message. */
	private syncContextFromSession(): void {
		const ctx = this.session.context();
		const sys = this.agent.state.messages.filter((m) => m.role === "system" && !ctx.messages.includes(m));
		ctx.messages.forEach((m, i) => {
			const id = ctx.entryIds[i];
			if (id) this.entryOf.set(m as object, id);
			this.written.add(m as object);
		});
		const hasSys = ctx.messages.some((m) => m.role === "system");
		this.agent.state.messages = hasSys ? ctx.messages : [...sys, ...ctx.messages];
	}

	/** A registered virtual model for provider/id (pi.registerVirtualModel). */
	private virtualOf(provider: string, id: string): Record<string, unknown> | undefined {
		return this.plugins?.virtualModels.get(`${provider}/${id}`);
	}

	/** Router state per branch (kept on the session branch as a custom entry). */
	private routerState(key: string): unknown {
		let st: unknown;
		for (const e of this.session.branch() as Array<{ type: string; customType?: string; data?: { key?: string; state?: unknown } }>) if (e.type === "custom" && e.customType === "virtual-model-state" && e.data?.key === key) st = e.data.state;
		return st;
	}

	/** Run a virtual model's route() for one request: the physical model, its level, and a registry for it. */
	private async routeVirtual(vm: Record<string, unknown>, c: { messages: AgentMessage[] }, level: string | undefined, signal?: AbortSignal) {
		const key = `${vm.provider}/${vm.id}`;
		const msgs = c.messages ?? [];
		const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant" && (m as { stopReason?: string }).stopReason !== "error") as { provider?: string; model?: string; thinkingLevel?: string } | undefined;
		const lastUser = [...msgs].reverse().find((m) => m.role === "user" || m.role === "toolResult" || m.role === "assistant");
		const reason = lastUser?.role === "user" ? "user" : "continuation";
		const previous = lastAssistant?.provider && lastAssistant.model ? { model: this.pluginModel(`${lastAssistant.provider}/${lastAssistant.model}`), thinkingLevel: lastAssistant.thinkingLevel } : undefined;
		const prevState = this.routerState(key);
		const req = { model: this.pluginModel(this.modelId), thinkingLevel: level ?? "off", reason, previous, state: prevState, messages: msgs, signal };
		const r = (await (vm.route as (r: unknown, ctx: unknown) => unknown)(req, this.plugins!.context)) as { model?: { provider?: string; id?: string }; thinkingLevel?: string; state?: unknown } | undefined;
		if (!r?.model?.id) throw new Error(`virtual model ${key}: route() returned no model`);
		if (r.model.provider && this.virtualOf(r.model.provider, r.model.id)) throw new Error(`virtual model ${key}: cannot route to another virtual model`);
		if (r.state !== undefined && r.state !== prevState) this.session.appendCustom("virtual-model-state", { key, state: r.state });
		const { provider, spec } = this.resolveRef(r.model.id, r.model.provider);
		const registry = this.registry(provider, spec);
		const model = registry.getModel(provider, spec.id);
		if (!model) throw new Error(`virtual model ${key}: ${provider}/${spec.id} is not available`);
		const lvl = !model.reasoning ? "off" : r.thinkingLevel ?? "medium";
		return { registry, model, thinkingLevel: lvl };
	}

	/** Virtual models join the catalog under their provider (a placeholder model the router dispatches from). */
	virtualModelsChanged(): void {
		for (const [key, vm] of this.plugins?.virtualModels ?? []) {
			const provider = String(vm.provider);
			const spec: ModelSpec = { id: String(vm.id), name: String(vm.name ?? vm.id), contextWindow: (vm.contextWindow as number) ?? 200_000, maxTokens: (vm.maxTokens as number) ?? 32_000, reasoning: ((vm.thinkingLevels as string[]) ?? ["off"]).some((l) => l !== "off"), input: (vm.input as Array<"text" | "image">) ?? ["text", "image"] };
			const p = this.catalog.providers[provider] ?? (this.catalog.providers[provider] = { baseUrl: "http://virtual.invalid", name: provider, models: [], api: "openai-completions" });
			p.models = [...p.models.filter((m) => m.id !== spec.id), spec];
			this.virtualKeys.add(key);
		}
		// Unregistered ones leave the catalog.
		for (const key of [...this.virtualKeys]) {
			if (this.plugins?.virtualModels.has(key)) continue;
			const [provider, ...rest] = key.split("/");
			const p = this.catalog.providers[provider];
			if (p) p.models = p.models.filter((m) => m.id !== rest.join("/"));
			this.virtualKeys.delete(key);
		}
	}
	private virtualKeys = new Set<string>();

	/** Model objects for plugins: { provider, id, ... } from models.json, plus aliases the router knows. */
	private pluginModel(id: string): Record<string, unknown> {
		const { provider, spec } = this.resolveRef(id);
		return { ...(this.models.getModel(provider, spec.id) ?? {}), provider, id: spec.id, name: spec.name ?? spec.id };
	}

	/** What plugins get as ctx.modelRegistry (the subset plugins use). */
	private pluginRegistry() {
		const listed = () => this.modelIds().map((id) => this.pluginModel(id));
		return {
			getAvailable: () => listed(),
			getAll: () => listed(),
			find: (provider: string, id: string) => (this.catalog.providers[provider] ? this.pluginModel(`${provider}/${id}`) : undefined),
			getProvider: (p: string) => (this.catalog.providers[p] ? { id: p, baseUrl: this.catalog.providers[p].baseUrl } : undefined),
			refresh: async () => {
				this.reloadProvider();
				return { refreshed: Object.keys(this.catalog.providers), errors: new Map(), aborted: false };
			},
			// pi's ModelRegistry auth lookups (gemini-app /gemini-quota, cursor's catalog refresh):
			// the provider's request auth from auth.json, OAuth refreshed when due.
			getProviderAuth: async (provider: string) => {
				const p = this.catalog.providers[provider];
				if (!p) return undefined;
				return this.registry(provider, p.models[0] ?? { id: "_" })
					.getAuth(provider)
					.catch(() => undefined);
			},
			getApiKeyForProvider: async (provider: string) => {
				const p = this.catalog.providers[provider];
				if (!p) return undefined;
				try {
					return (await this.registry(provider, p.models[0] ?? { id: "_" }).getAuth(provider))?.auth.apiKey;
				} catch {
					return undefined;
				}
			},
			getRegisteredNativeProvider: (provider: string) => (this.catalog.providers[provider]?.plugin as { provider?: unknown } | undefined)?.provider,
			// One-off completions (refusal-fallback's judge): any alias, own registry.
			streamSimple: (m: { id: string; provider?: string }, context: unknown, opts?: unknown) => {
				const { provider, spec } = this.resolveRef(m.id, m.provider);
				const reg = this.registry(provider, spec);
				return reg.streamSimple(reg.getModel(provider, spec.id)!, context as never, opts as never);
			},
		};
	}

	/** Providers extensions registered (pi.registerProvider), kept across models.json reloads. */
	private extProviders = new Map<string, ProviderSpec>();

	/** After /login or /logout: re-read auth.json for signed-in pi-ai providers, then the catalog. */
	async reloadAuth(): Promise<void> {
		const env = this.o.env ?? process.env;
		this.o.builtinProviders = await signedInBuiltins(env, this.log);
		this.o.llamaProvider = await import("./llama.ts").then((m) => m.llamaProvider(env));
		this.keys.delete("llama.cpp");
		this.reloadProvider();
	}

	/** Placeholder provider for a first run: a model that only explains what to configure. */
	private installPlaceholder(): { provider: string; spec: ModelSpec } {
		const id = PLACEHOLDER_PROVIDER;
		const spec: ModelSpec = { id: "none", name: "no model configured", contextWindow: 1000, maxTokens: 100, reasoning: false };
		this.catalog.providers[id] = { name: "no model configured", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "none", models: [spec] };
		this.models = this.registry(id, spec);
		this.providerId = id;
		this.startProvider = id;
		this.modelId = `${id}/${spec.id}`;
		return { provider: id, spec };
	}

	/**
	 * After /login, /model or a re-read of models.json: if this tab started without a model and one
	 * is available now, use it (the saved model of the session, the settings default, or the first
	 * model of the first provider). Returns the chosen ref, or undefined when still nothing.
	 */
	private onboardIfPossible(): string | undefined {
		if (!this.unconfigured) return undefined;
		delete this.catalog.providers[PLACEHOLDER_PROVIDER];
		const env = this.o.env ?? process.env;
		const saved = this.session.settings();
		const mine = loadUserSettings(env);
		// Only refs that name a model in models.json (resolveRef is permissive: any word is an alias).
		const real = (ref: string): boolean => {
			const i = ref.indexOf("/");
			const pid = i > 0 && this.catalog.providers[ref.slice(0, i)] ? ref.slice(0, i) : homeProvider();
			const id = pid === homeProvider() && !ref.startsWith(`${pid}/`) ? ref : ref.slice(pid.length + 1);
			return this.catalog.providers[pid]?.models.some((m) => m.id === id) ?? false;
		};
		const candidates: string[] = [];
		if (saved.modelId) candidates.push(saved.provider ? `${saved.provider}/${saved.modelId}` : saved.modelId);
		if (mine.defaultModel) candidates.push(mine.defaultModel);
		// No saved/default model: models.json providers start on "main" / their first listed model,
		// signed-in ones on their known default, else the "-latest" alias / newest chat model (rankModels).
		for (const id of Object.keys(this.catalog.providers).sort((a, b) => (a === homeProvider() ? -1 : b === homeProvider() ? 1 : 0))) {
			const ids = this.catalog.providers[id].models.map((x) => x.id);
			const first = defaultModelFor(id, ids, !this.catalog.providers[id].builtin);
			for (const m of first ? [first, ...rankModels(ids).filter((x) => x !== first)] : rankModels(ids)) candidates.push(refOf(id, m));
		}
		for (const ref of candidates.filter(real)) {
			try {
				this.setModel(ref);
				this.unconfigured = false;
				return this.modelId;
			} catch {}
		}
		this.installPlaceholder();
		return undefined;
	}

	/** Re-read models.json (models-refresh): new models, base URL, metadata. */
	reloadProvider(): void {
		const env = this.o.env ?? process.env;
		this.catalog = safeCatalog(modelsPath(env), this.log, env);
		for (const [id, p] of this.extProviders) this.catalog.providers[id] = p;
		this.addBuiltins();
		this.virtualKeys.clear();
		this.virtualModelsChanged();
		(this as { provider: ProviderSpec | undefined }).provider = this.catalog.providers[homeProvider()];
		if (this.onboardIfPossible()) return;
		const { provider, spec } = this.resolveRef(this.modelId);
		this.models = this.registry(provider, spec);
		const model = this.models.getModel(provider, spec.id);
		if (model) this.agent.state.model = model;
	}

	/** auth.json in the data folder (with its file lock). */
	private credentials_?: FileCredentialStore;
	private get credentials(): FileCredentialStore {
		this.credentials_ ??= new FileCredentialStore(authPath(this.o.env ?? process.env));
		return this.credentials_;
	}

	/** Signed-in pi-ai providers (openai-codex, ...), unless models.json defines the same id. */
	private addBuiltins(): void {
		if (this.o.llamaProvider && !this.catalog.providers["llama.cpp"]) this.catalog.providers["llama.cpp"] = this.o.llamaProvider;
		for (const b of this.o.builtinProviders ?? []) {
			if (this.catalog.providers[b.id]) continue;
			// models.json may adjust a signed-in provider without listing models (pi: baseUrl to
			// route it through a proxy, compat, headers, authHeader, modelOverrides).
			const o = this.catalog.overrides?.[b.id];
			const provider = o ? overrideBuiltin(b.provider as Provider, o) : b.provider;
			const models = o ? (provider as Provider).getModels().map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: m.reasoning, input: m.input as Array<"text" | "image"> })) : b.models;
			this.catalog.providers[b.id] = { baseUrl: "", name: b.name, models, builtin: provider };
		}
	}

	/** Give the plugin host what it needs from the runtime (model, thinking, sending, sessions). */
	private wirePlugins(): void {
		const host = this.plugins;
		if (!host) return;
		const self = this;
		const registry = this.pluginRegistry();
		Object.assign(host.rt, {
			model: () => ({ ...this.pluginModel(this.modelId) }) as { provider: string; id: string },
			thinkingLevel: () => String(this.agent.state.thinkingLevel),
			setModel: async (m: { provider?: string; id: string }) => {
				try {
					this.setModel(m.provider && m.provider !== homeProvider() ? `${m.provider}/${m.id}` : m.id);
					await host.emit("model_select", { model: this.pluginModel(this.modelId), source: "extension" });
					return true;
				} catch {
					return false;
				}
			},
			setThinkingLevel: (l: string) => this.setThinking(l),
			get modelRegistry() {
				return registry;
			},
			scopedModels: () => (loadUserSettings(this.o.env ?? process.env).scopedModels ?? []).map((id) => ({ model: self.pluginModel(id) })),
			abort: () => this.abort(),
			appendEntry: (customType: string, data?: unknown) => {
				this.persist();
				this.session.appendCustom(customType, data);
			},
			appendUsage: (r: { kind: string; provider?: string; model?: string; usage: unknown; note?: string }) => {
				this.persist();
				this.session.appendUsage(r);
			},
			setSessionName: (n: string) => this.rename(n),
			getSessionName: () => this.session.settings().name,
			setLabel: (id: string, label: string | undefined) => this.session.setLabel(id, label),
			activeTools: () => this.agent.state.tools.map((t) => t.name),
			allTools: () => this.allToolDefs().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
			setActiveTools: (names: string[]) => {
				const want = new Set(names);
				this.agent.state.tools = this.allToolDefs().filter((t) => want.has(t.name));
			},
			commands: () => [
				...[...host.commands.values()].map((c) => ({ name: c.name, description: c.description, source: "extension" })),
				...this.templates.map((t) => ({ name: t.name, description: t.description, source: "prompt" })),
				...this.skills.map((sk) => ({ name: `skill:${sk.name}`, description: sk.description, source: "skill" })),
			],
			settings: () => ({ ...piSettings(this.o.env ?? process.env) }),
			compact: (opts?: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => {
				this.maybeCompact(undefined, { force: true, focus: opts?.customInstructions }).then(
					(ok) => opts?.onComplete?.({ compacted: ok }),
					(e) => opts?.onError?.(e as Error),
				);
			},
			waitForIdle: async () => {
				while (this.agent.state.isStreaming || this.retryAbort) await new Promise((r) => setTimeout(r, 50));
			},
			contextUsage: () => {
				const w = this.agent.state.model.contextWindow;
				const t = this.contextTokens();
				return { tokens: t, contextWindow: w, percent: w ? (t / w) * 100 : null };
			},
			systemPrompt: () => this.agent.state.systemPrompt || getCurrentSystemPrompt(this.agent.state.messages as never),
			systemPromptOptions: () => {
				const env = this.o.env ?? process.env;
				const tools = this.agent.state.tools;
				return {
					customPrompt: this.o.systemPrompt ? readMaybeFile(this.o.systemPrompt, this.o.cwd) : systemMdBase(this.o.cwd, agentDir(env), isTrusted(this.o.cwd, env)),
					selectedTools: tools.map((t) => t.name),
					hiddenTools: [],
					toolSnippets: Object.fromEntries(tools.map((t) => [t.name, String(t.description ?? "").split("\n")[0]])),
					toolGuidelines: {},
					promptGuidelines: [],
					sections: {},
					appendSystemPrompt: this.o.appendSystemPrompt ?? [],
					cwd: this.o.cwd,
					contextFiles: this.o.noContextFiles ? [] : contextFiles(this.o.cwd, agentDir(env), env).map((f) => ({ path: f.path, content: f.text })),
					skills: this.skills.map((sk) => ({ ...sk })),
				};
			},
			isProjectTrusted: () => isTrusted(this.o.cwd, this.o.env ?? process.env),
			registerMcpServer: (name: string, config: Record<string, unknown>, source: string) => {
				if (!this.mcp) throw new Error("MCP is off (--no-mcp)");
				void this.mcp.register({ ...(config as object), name, source: `extension:${source}` } as never).catch((e) => this.log(`MCP ${name}: ${(e as Error).message}`));
				void host.emit("mcp_servers_change", { servers: this.mcp.servers() });
			},
			unregisterMcpServer: (name: string) => {
				this.mcp?.unregister(name);
				void host.emit("mcp_servers_change", { servers: this.mcp?.servers() ?? [] });
			},
			mcpServers: () => (this.mcp?.servers() ?? []).map((x) => ({ ...x })),
			registerProvider: (p: Record<string, unknown>) => {
				const { id, spec } = providerFromExtension(p);
				this.extProviders.set(id, spec);
				this.catalog.providers[id] = spec;
				this.keys.delete(id);
			},
			unregisterProvider: (id: string) => {
				if (!this.extProviders.delete(id)) return;
				this.reloadProvider();
			},
		});
		host.flushPending();
	}

	/** Model ids the LiteLLM router serves (GET /v1/models). */
	async routerModels(): Promise<string[]> {
		if (!this.provider) return [];
		const r = await fetch(`${this.provider.baseUrl.replace(/\/$/, "")}/models`, { headers: { Authorization: `Bearer ${await this.homeKey()}` }, signal: AbortSignal.timeout(8000) });
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		return ((await r.json()) as { data?: Array<{ id: string }> }).data?.map((m) => m.id).sort() ?? [];
	}

	/** Model ids from models.json, for the picker. */
	/** Every selectable model: litellm by name, other providers as provider/model. */
	modelIds(): string[] {
		return catalogRefs(this.catalog);
	}

	/** Model reference -> provider + spec. Unknown names are router aliases on litellm. */
	resolveRef(ref: string, provider?: string): { provider: string; spec: ModelSpec } {
		const r = parseRef(this.catalog, normalizeModelId(ref), provider);
		const p = this.catalog.providers[r.provider];
		if (!p) {
			// "openrouter/x" with openrouter not set up falls through to the home provider; name
			// the provider the user wrote, not "litellm".
			const named = ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : r.provider;
			const known = Object.keys(this.catalog.providers);
			const hint = PROVIDER_ENV_KEYS[named] ? ` Sign in with \`ta auth login ${named}\` or set ${PROVIDER_ENV_KEYS[named].join(" / ")}.` : " Add it to models.json or sign in with `ta auth login`.";
			throw new Error(`model ${ref}: provider ${named} is not configured (${known.length ? `configured: ${known.join(", ")}` : "none yet"}).${hint}`);
		}
		return { provider: r.provider, spec: p.models.find((m) => m.id === r.id) ?? { id: r.id } };
	}

	/** The litellm key (await: the first call may wait for the key command). */
	homeKey(): Promise<string> {
		if (this.apiKeyNow !== undefined) return Promise.resolve(this.apiKeyNow);
		if (!this.provider) throw new Error("this needs a LiteLLM provider: add `litellm` to models.json (see README, First run)");
		if (!this.apiKeyP) {
			this.apiKeyP = runKeyCommandAsync(this.provider.apiKey!.slice(1).trim()).then((k) => (this.apiKeyNow = k));
		}
		// A failed command is retried on the next request instead of failing the session.
		return this.apiKeyP.catch((e) => {
			this.apiKeyP = undefined;
			throw e;
		});
	}

	/** Key per provider, fetched once on first use. */
	private keyFor(provider: string): Promise<string> {
		// --api-key: this run's key for the provider picked at startup (not saved).
		if (this.o.apiKey && provider === this.startProvider) return Promise.resolve(this.o.apiKey);
		if (provider === homeProvider()) return this.homeKey();
		let k = this.keys.get(provider);
		if (!k) {
			k = providerKeyAsync(this.catalog.providers[provider], this.o.env ?? process.env);
			k.catch(() => this.keys.delete(provider));
			this.keys.set(provider, k);
		}
		return k;
	}

	private registry(provider: string, spec: ModelSpec) {
		return buildRegistry(this.catalog, (p) => this.keyFor(p), [{ provider, spec }], this.credentials, this.o.env);
	}

	/** Resume command for OSC 7577 (compatible flags). */
	resumeArgv(): string[] {
		// A plain command name: herdr rejects paths ("invalid_resume_argv"), and
		// the installed bin is on PATH wherever ta was started from (every install has ta and tim-agent).
		return [process.env.TA_BIN || "ta", "--session", this.session.id];
	}

	/**
	 * `!command` / `!!command`: run it in the shell here and record it as a
	 * bashExecution message (sent to the model with the next prompt unless `!!`).
	 * Extensions may take it over through user_bash ({ result } or { operations }).
	 */
	async userBash(command: string, excludeFromContext: boolean, o: { signal?: AbortSignal; onOutput?: (chunk: string) => void } = {}): Promise<BashExecution> {
		const env = this.o.env ?? process.env;
		let result: { output: string; exitCode: number | undefined; cancelled: boolean; truncated: boolean; fullOutputPath?: string } | undefined;
		let ops: { exec(cmd: string, cwd: string, opts: { onData?: (b: Buffer) => void; signal?: AbortSignal }): Promise<{ exitCode: number | null }> } | undefined;
		for (const r of (await this.plugins?.emit("user_bash", { command, excludeFromContext, cwd: this.o.cwd })) ?? []) {
			const x = r as { result?: typeof result; operations?: typeof ops } | undefined;
			if (x?.result) {
				result = x.result;
				break;
			}
			if (x?.operations) {
				ops = x.operations;
				break;
			}
		}
		if (!result) {
			const sh = this.shellContext(env);
			let out = "";
			const onData = (b: Buffer | string) => {
				const t = b.toString();
				out += t;
				o.onOutput?.(t);
			};
			let exitCode: number | undefined;
			let cancelled = false;
			if (ops) {
				const r = await ops.exec(command, this.o.cwd, { onData: (b) => onData(b), signal: o.signal });
				exitCode = r.exitCode ?? undefined;
				cancelled = !!o.signal?.aborted;
			} else {
				const vars = sh.vars();
				const childEnv = toolEnv(process.env);
				for (const [k, v] of Object.entries(vars)) if (v === undefined) delete childEnv[k];
				else childEnv[k] = v;
				exitCode = await new Promise<number | undefined>((done) => {
					const child = spawnProc(sh.shell || "bash", ["-lc", sh.prefix ? `${sh.prefix}\n${command}` : command], { cwd: this.o.cwd, env: childEnv, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
					child.stdout?.on("data", onData);
					child.stderr?.on("data", onData);
					const kill = () => {
						cancelled = true;
						try {
							if (child.pid) process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGTERM");
						} catch {}
					};
					o.signal?.addEventListener("abort", kill, { once: true });
					child.on("error", (e) => {
						out += e.message;
						done(127);
					});
					child.on("close", (code) => done(code ?? undefined));
				});
			}
			// Long output: keep the last part and say so.
			const MAX = 50 * 1024;
			const truncated = out.length > MAX;
			result = { output: (truncated ? out.slice(-MAX) : out).replace(/\n+$/, ""), exitCode, cancelled, truncated };
		}
		const msg: BashExecution = { role: "bashExecution", command, output: result.output, exitCode: result.exitCode, cancelled: result.cancelled, truncated: result.truncated, ...(result.fullOutputPath ? { fullOutputPath: result.fullOutputPath } : {}), ...(excludeFromContext ? { excludeFromContext: true } : {}), timestamp: Date.now() };
		this.agent.state.messages = [...this.agent.state.messages, msg as never];
		this.persist();
		return msg;
	}

	/** pi setting images.blockImages: no picture goes to a model. */
	imagesBlocked(): boolean {
		return ((piSettings(this.o.env ?? process.env).images ?? {}) as { blockImages?: boolean }).blockImages === true;
	}

	/** A user message's content: the text, with the images the current model and the settings allow. */
	userContent(body: string, images: Array<{ type: "image"; data: string; mimeType: string }>): string | Array<{ type: string; [k: string]: unknown }> {
		// images.blockImages: attachments are not sent.
		if (this.imagesBlocked()) images = [];
		// A text-only model (models.json "input": ["text"]): the provider library drops the image
		// silently and the model then goes looking for the file with tools. Say so in the prompt so
		// the answer is honest, and tell the user (once per prompt) to pick a vision model.
		const vision = !!(this.agent.state.model as { input?: string[] }).input?.includes("image");
		if (images.length && !vision) {
			this.o.onNotice?.(`${this.modelId} does not take images (models.json "input"); the ${images.length > 1 ? `${images.length} images were` : "image was"} not sent. /model to pick a vision model.`);
			body = `${body}\n\n[${images.length} image${images.length > 1 ? "s" : ""} attached, but the current model cannot see images; say so instead of inspecting the file.]`;
			images = [];
		}
		// Attached images (Ctrl+V paste, @file.png): image content blocks.
		return images.length ? [...(body.trim() ? [{ type: "text", text: body }] : []), ...images] : body;
	}

	/** One user prompt, to completion. Returns the final assistant text. */
	async prompt(text: string, images: Array<{ type: "image"; data: string; mimeType: string }> = []): Promise<string> {
		if (this.unconfigured) throw new Error(`no model configured: run /login to sign in, or add a provider to ${modelsPath(this.o.env ?? process.env)} (README, First run)`);
		this.loopGuard.reset();
		this.reporter.status("working", { msg: this.session.settings().name });
		await this.maybeCompact();
		const memory = this.hindsight ? await this.hindsight.recall(text) : "";
		// MCP servers still connecting at the first prompt (a headless run starts at once): wait
		// for them, bounded, so their tools (and codemode / tool_search for them) are there for this
		// request, as pi waits for its servers. A slow server keeps connecting and shows up later.
		if (this.mcpConnecting) {
			const wait = this.mcpConnecting;
			this.mcpConnecting = undefined;
			await Promise.race([wait, new Promise((r) => setTimeout(r, Number((this.o.env ?? process.env).TA_MCP_WAIT_MS) || 10_000))]);
			this.refreshTools();
		}
		await this.syncToolSections();
		await this.warnAnthropicSubscription();
		const input: AgentMessage[] = [];
		if (memory) {
			const m = { role: "user", content: memory, timestamp: Date.now() } as AgentMessage;
			this.recallMsgs.add(m as object);
			input.push(m);
		}
		// enableSkillCommands: false turns /skill:name off (the text goes as typed).
		const skillCmds = piSettings(this.o.env ?? process.env).enableSkillCommands !== false;
		const body = (skillCmds ? expandSkillCommand(text, this.skills) : undefined) ?? this.expandTemplate(text) ?? text;
		const userMsg = { role: "user", content: this.userContent(body, images), timestamp: Date.now() } as AgentMessage;
		input.push(userMsg);
		if (this.plugins) {
			await this.plugins.emit("input", { text, source: "interactive" });
			// Order: user message, then what before_agent_start injects
			// (persisted as custom_message, so a resume reloads it the same way).
			this.persist(); // pending system message of a new session goes first
			this.entryOf.set(userMsg as object, this.session.appendMessage(userMsg));
			this.written.add(userMsg as object);
			const sys = getCurrentSystemMessage(this.agent.state.messages as never) as { sections?: Record<string, string> } | undefined;
			const promptOptions = {
				cwd: this.o.cwd,
				selectedTools: this.agent.state.tools.map((t) => t.name),
				toolSnippets: Object.fromEntries(this.agent.state.tools.map((t) => [t.name, t.description.split("\n")[0]])),
				promptGuidelines: [] as string[],
				sections: { ...((sys?.sections ?? {}) as Record<string, string>) },
				contextFiles: contextFiles(this.o.cwd, agentDir(this.o.env ?? process.env), this.o.env ?? process.env).map((f) => ({ path: f.path, content: f.text })),
				skills: this.skills,
				model: { id: this.modelId, name: (this.agent.state.model as { name?: string }).name ?? this.modelId, provider: this.providerId },
			};
			const injected = await this.plugins.beforeAgentStart(text, { systemPrompt: getCurrentSystemPrompt(this.agent.state.messages as never), options: promptOptions });
			// What handlers changed in the prompt goes in as a system update of its own sections
			// (earlier messages stay cached); a returned systemPrompt replaces the whole prompt.
			const patch: Record<string, string | null> = {};
			if (injected.systemPrompt !== undefined) patch.extension_system_prompt = injected.systemPrompt;
			for (const [k, v] of Object.entries(injected.sections ?? {})) if ((sys?.sections ?? {})[k] !== v) patch[k] = v;
			// A section a handler deleted from the options is removed from the prompt.
			for (const k of Object.keys(sys?.sections ?? {})) if (injected.sections && !(k in injected.sections) && !["tim_agent_rules", "mcp_servers", "codemode"].includes(k)) patch[k] = null;
			const lines = injected.guidelines?.length ? injected.guidelines.map((g) => `- ${g}`).join("\n") : undefined;
			if (lines !== undefined && (sys?.sections ?? {}).extension_guidelines !== lines) patch.extension_guidelines = lines;
			if (Object.keys(patch).length) {
				const upd = { role: "system", content: "", sections: patch, timestamp: Date.now() } as AgentMessage;
				if (injected.systemPrompt !== undefined) (upd as { content: string }).content = injected.systemPrompt;
				this.agent.state.messages = [...this.agent.state.messages, upd];
			}
			for (const inj of injected) {
				this.session.appendCustomMessage(inj);
				if (inj.display !== false) this.o.onPluginDisplay?.(inj.customType, inj.details, inj.content);
				const m = { role: "user", content: inj.content, timestamp: Date.now() } as AgentMessage;
				this.written.add(m as object);
				input.push(m);
			}
		}
		const run: AgentMessage[] = [];
		const unsub = this.agent.subscribe((e) => {
			if (e.type === "message_end" && !this.recallMsgs.has(e.message as object)) run.push(e.message);
		});
		this.turnIndex = 0;
		await this.plugins?.emit("agent_start", {});
		try {
			await this.agent.prompt(input);
			// Overflow recovery (one attempt): omit the failed answer from
			// context, compact, then continue from the same user input.
			const failed = this.agent.state.messages.at(-1);
			if (failed?.role === "assistant" && isContextOverflow(failed as never, this.agent.state.model.contextWindow)) {
				this.persist();
				const id = this.entryOf.get(failed as object);
				if (id) this.session.appendOmit(id);
				this.agent.state.messages = this.agent.state.messages.slice(0, -1);
				this.log("context overflow: compacting and retrying");
				if (await this.maybeCompact(undefined, { force: true, reason: "overflow" })) await this.agent.continue();
				else this.agent.state.messages = [...this.agent.state.messages, failed];
			}
			await this.retryTransient();
			// agent_before_settle: a plugin may append entries and ask for one
			// more request (refusal-fallback after an errored or empty answer). Bounded.
			for (let k = 0; k < 6 && this.plugins?.hasHandlers("agent_before_settle"); k++) {
				if (!(await this.boundary("agent_before_settle", {}))) break;
				const lastMsg = this.agent.state.messages.at(-1);
				if (lastMsg?.role === "assistant" && this.outcome(lastMsg) !== "completed") this.agent.state.messages = this.agent.state.messages.slice(0, -1);
				if (this.agent.state.messages.at(-1)?.role === "assistant") break; // nothing to continue from
				await this.agent.continue();
			}
		} finally {
			unsub();
			this.persist();
		}
		// The recall block must not grow the conversation turn after turn.
		if (memory) this.agent.state.messages = this.agent.state.messages.filter((m) => !this.recallMsgs.has(m as object));
		const last = [...run].reverse().find((m) => m.role === "assistant") as
			| { content: Array<{ type: string; text?: string }>; stopReason?: string; errorMessage?: string }
			| undefined;
		const answer = (last?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
		if (last?.stopReason === "error") {
			this.reporter.status("error", { msg: last.errorMessage ?? "error" });
		} else {
			this.reporter.status("done", { msg: this.session.settings().name });
		}
		this.reporter.resume(this.resumeArgv(), this.o.cwd);
		this.hindsight?.retain(this.session.id, text, transcript(run));
		if (this.plugins) {
			await this.plugins.emit("agent_end", { messages: run });
			await this.plugins.emit("agent_settled", { aborted: last?.stopReason === "aborted" });
		}
		return answer;
	}
}

/** First definition of a tool name wins (core tools over plugin duplicates). */
/**
 * One short line for the pane status: the tool and what it works on.
 * bash: the command (first line, 60 chars); file tools: the path relative
 * to cwd; others: the tool name with a short first string argument.
 */
export function activityOf(name: string, args: Record<string, unknown>, cwd?: string): string {
	const short = (s: string, n = 60) => {
		const one = s.split("\n").find((l) => l.trim())?.trim() ?? "";
		return one.length > n ? `${one.slice(0, n - 1)}…` : one;
	};
	const rel = (p: string) => (cwd && p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, "~"));
	if (name === "bash") return `bash ${short(String(args.command ?? ""))}`.trimEnd();
	if (typeof args.path === "string") return `${name} ${short(rel(args.path))}`;
	if (Array.isArray(args.paths)) return `${name} ${args.paths.length} files`;
	if (typeof args.url === "string") return `${name} ${short(args.url.replace(/^https?:\/\//, ""), 50)}`;
	if (typeof args.query === "string") return `${name} ${short(args.query, 50)}`;
	if (typeof args.pattern === "string") return `${name} ${short(args.pattern, 50)}`;
	return name;
}

function dedupeTools<T extends { name: string }>(tools: T[]): T[] {
	const seen = new Set<string>();
	return tools.filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)));
}

/**
 * The built-in tools, with extension tools of the same name replacing them in place (pi:
 * "Extensions can override built-in tools by registering a tool with the same name"), e.g. a
 * sandbox or SSH extension that runs read/bash/edit/write elsewhere. Order stays the built-in one.
 */
function withOverrides<T extends { name: string }>(builtins: T[], plugin: T[]): T[] {
	const byName = new Map(plugin.map((t) => [t.name, t]));
	const out = builtins.map((t) => byName.get(t.name) ?? t);
	const used = new Set(out.map((t) => t.name));
	return [...out, ...plugin.filter((t) => !used.has(t.name))];
}

/** Compact text transcript of one run, for Hindsight retain. */
export function transcript(msgs: AgentMessage[]): string {
	const out: string[] = [];
	for (const m of msgs as Array<{ role: string; content: unknown; toolName?: string }>) {
		if (m.role === "system") continue;
		const parts = typeof m.content === "string" ? [m.content] : ((m.content as Array<{ type: string; text?: string; name?: string; arguments?: unknown }>) ?? []).map((c) =>
			c.type === "text" ? c.text ?? "" : c.type === "toolCall" ? `[tool ${c.name} ${JSON.stringify(c.arguments).slice(0, 300)}]` : "",
		);
		const body = parts.join("\n").trim();
		if (!body) continue;
		const who = m.role === "toolResult" ? `tool(${m.toolName})` : m.role;
		out.push(`${who}: ${m.role === "toolResult" ? body.slice(0, 1500) : body}`);
	}
	return out.join("\n\n");
}

/**
 * Stops runaway tool loops within one prompt:
 *  - the same call (tool + identical arguments) more than maxRepeats times: blocked,
 *    the model is told to change approach (default: the second identical call); twice
 *    that: the run stops;
 *  - more than maxCalls calls in total: the run stops (the model gets one notice).
 *  - maxStale bash outputs in a row that add nothing new: a note to stop; 2 more: the run stops.
 * Defaults: 200 calls, 1 identical repeat, 6 stale outputs. 0 turns a limit off.
 */
export class LoopGuard {
	readonly maxCalls: number;
	readonly maxRepeats: number;
	private calls = 0;
	private seen = new Map<string, number>();
	private ignored = false;
	private lastBlockedKey = "";
	hardStop = false;

	constructor(env: NodeJS.ProcessEnv = process.env) {
		const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
		this.maxCalls = num(env.TA_MAX_TOOL_CALLS, 200);
		// A strictly repeated call (same tool, same arguments) fails or changes nothing the first
		// time it repeats: block from the second identical call on (0 turns the guard off).
		this.maxRepeats = num(env.TA_MAX_REPEATS, 1);
		this.maxStale = num(env.TA_MAX_STALE, 6);
	}

	reset(): void {
		this.calls = 0;
		this.seen.clear();
		this.ignored = false;
		this.lastBlockedKey = "";
		this.outputs.clear();
		this.stale = 0;
		this.warned = false;
		this.hardStop = false;
	}

	/**
	 * Near-repeats: the model keeps running commands that differ a little (a timeout,
	 * a keyword) but keep returning what it has already seen (one model searched for
	 * the same thing 25 times this way). Counts bash outputs in a row that add nothing new
	 * (numbers and UUIDs ignored; short outputs like "ok" don't count). After
	 * maxStale such outputs the model is told once to stop and answer; after twice
	 * that the run stops. Returns text to append to the tool result, if any.
	 */
	private outputs = new Set<string>();
	private stale = 0;
	private warned = false;
	readonly maxStale: number = 6;
	noteResult(tool: string, text: string): string | undefined {
		this.hardStop = false;
		if (this.maxStale <= 0 || tool !== "bash") return undefined;
		// Only outputs of the same command are compared: a different command is progress.
		const shape = text.replace(/[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}|\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 300);
		void shape;
		const norm = text.replace(/[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}|\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 2000);
		// Short outputs ("ok", "done") repeat naturally and don't count, but a failure does at any
		// length: a timeout or an empty error result says the approach isn't working (a frozen
		// browser tab made every script end "(no output) [killed (timeout 90s)]").
		const failed = /\[killed \(|\[exit [1-9]|Command exited with code [1-9]|timed out/i.test(text);
		if (norm.length < 20 && !failed) return undefined;
		if (!this.outputs.has(norm)) {
			this.outputs.add(norm);
			this.stale = 0;
			return undefined;
		}
		this.stale++;
		// After the note, two more seen-before outputs mean the model ignored it: stop.
		if (this.stale >= this.maxStale + 2) {
			this.hardStop = true;
			return `Stopped: ${this.stale} commands in a row returned output you had already seen.`;
		}
		if (this.stale >= this.maxStale && !this.warned) {
			this.warned = true;
			return `Note: the last ${this.stale} commands returned output you had already seen. Variations of the same command are not working. Stop and answer the user now with what you found, what you could not find, and what you need from them.`;
		}
		return undefined;
	}

	/**
	 * A different successful tool call means the model moved on: forget the repeat counts, so a
	 * command it ran on purpose earlier (a status check it wants again after doing work) is not
	 * blocked by the count from before (27 Dec: "what is 82767 node?" blocked 90 s
	 * after it legitimately ran, and "final state" blocked while re-checking).
	 */
	movedOn(): void {
		// Forget only the calls that repeated: the first call of a command stays counted, so
		// running it once more later (the first repeat) is allowed, and the second repeat after
		// that is when it shows the model is stuck.
		for (const [k, n] of [...this.seen]) {
			if (n <= 1) this.seen.delete(k);
			else this.seen.set(k, n - 1);
		}
		this.lastBlockedKey = "";
		this.ignored = false;
	}

	/** undefined = allow; otherwise the reason the call is blocked. */
	check(tool: string, args: unknown): string | undefined {
		// Per check: a stop left over from an earlier call must not end this one unasked.
		this.hardStop = false;
		this.calls++;
		if (this.maxCalls > 0 && this.calls > this.maxCalls) {
			this.hardStop = true;
			return `Stopped: ${this.maxCalls} tool calls in one request (TA_MAX_TOOL_CALLS). Summarize what is done and what is left.`;
		}
		if (this.maxRepeats <= 0) return undefined;
		// The same call: same tool and arguments. The loop guard is per request, so a new call id
		// means the model truly re-issued it (from the same prompt) and the call failed or changed
		// nothing: identical args are identical args, even with a new call id.
		const key = `${tool}\u0000${stable(args)}`;
		const n = (this.seen.get(key) ?? 0) + 1;
		this.seen.set(key, n);

		if (n > this.maxRepeats) {
			// The same call straight after being blocked means the advice was not followed: that
			// time the run stops. Otherwise the block's own result changes (a rising count), so a
			// model that keeps re-issuing it is never told twice that nothing changed.
			this.ignored = this.lastBlockedKey === key;
			this.lastBlockedKey = key;
			if (this.ignored) {
				this.hardStop = true;
				return `Stopped: the same ${tool} call was repeated ${n} times (the advice after the first block was ignored).`;
			}
			return `Blocked: this exact ${tool} call already ran ${n - 1} times with the same arguments and result. Do something different (other arguments, another tool, or answer with what you have).`;
		}
		return undefined;
	}
}

/** JSON with sorted keys, so argument order does not hide a repeat. */
function stable(v: unknown): string {
	if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "";
	if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
	return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** --append-system-prompt: each value is a file's contents when it names a file, else the text itself. */
/**
 * pi.registerProvider argument -> a catalog provider. models.json-style registrations for an api
 * ta bundles stay plain providers; one that brings its own transport or sign-in (streamSimple,
 * oauth: kiro, gemini-app) or is a ready pi-ai Provider (cursor) is kept as a plugin provider
 * (model.ts pluginSpec). Exported for tests.
 */
export function providerFromExtension(p: Record<string, unknown>): { id: string; spec: ProviderSpec } {
	const id = String(p.id ?? p.name ?? "");
	if (id && (id === homeProvider() || id === DEFAULT_HOME_PROVIDER)) throw new Error(`pi.registerProvider: ${homeProvider()} comes from models.json`);
	const own = id ? pluginSpec(id, p) : undefined;
	if (own) return { id, spec: own };
	if (!id || !p.baseUrl) throw new Error("pi.registerProvider: ta supports models.json-style providers ({ id, baseUrl, api, apiKey, models }), providers with their own streamSimple/oauth, and pi-ai Provider objects");
	const api = String(p.api ?? "openai-completions");
	if (!(SUPPORTED_APIS as readonly string[]).includes(api)) throw new Error(`pi.registerProvider: api ${api} is not supported by ta`);
	const models = ((p.models as Array<Record<string, unknown>>) ?? []).map((m) => ({ ...m, id: String(m.id) })) as ProviderSpec["models"];
	return { id, spec: { baseUrl: String(p.baseUrl), api, apiKey: p.apiKey as string | undefined, name: p.name as string | undefined, headers: p.headers as Record<string, string> | undefined, compat: p.compat as Record<string, unknown> | undefined, models } };
}

/** BashExecutionMessage (a `!command` the user ran). */
export interface BashExecution {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	excludeFromContext?: boolean;
	timestamp: number;
}

/** bashExecutionToText: what the model sees for a `!command`. */
export function bashExecutionToText(b: BashExecution): string {
	let text = `Ran \`${b.command}\`\n`;
	text += b.output ? `\`\`\`\n${b.output}\n\`\`\`` : "(no output)";
	if (b.cancelled) text += "\n\n(command cancelled)";
	else if (b.exitCode !== null && b.exitCode !== undefined && b.exitCode !== 0) text += `\n\nCommand exited with code ${b.exitCode}`;
	if (b.truncated) text += `\n\n[${b.fullOutputPath ? `Output truncated. Full output: ${b.fullOutputPath}` : "Output truncated"}]`;
	return text;
}

/** A flag value that is either text or a file path (--system-prompt, --append-system-prompt). */
function readMaybeFile(v: string, cwd: string): string {
	const p = resolvePath(cwd, v.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
	try {
		return fileExists(p) ? readText(p, "utf8").trim() : v;
	} catch {
		return v;
	}
}

function withAppended(prompt: string, extra: string[] | undefined, cwd: string): string {
	if (!extra?.length) return prompt;
	const parts = extra.map((v) => {
		const p = resolvePath(cwd, v);
		try {
			return fileExists(p) ? readText(p, "utf8").trim() : v;
		} catch {
			return v;
		}
	});
	return [prompt, ...parts].join("\n\n");
}

/**
 * For commands the agent runs: each value as TA_CURRENT_<name> and as the older PI_<name> (scripts
 * written for either). Not TA_<name>: TA_MODEL / TA_PROVIDER are settings, and a ta started by a
 * command would take the parent's model as its own.
 */
function bothNames(v: Record<string, string | undefined>): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = {};
	for (const [k, x] of Object.entries(v)) out[`TA_CURRENT_${k}`] = out[`PI_${k}`] = x;
	return out;
}

/** settings.json modelThinkingLevels["litellm/<id>"] (or bare id). */
function piModelThinking(env: NodeJS.ProcessEnv, provider: string, id: string): string | undefined {
	try {
		const d = JSON.parse(readText(join(agentDir(env), "settings.json"), "utf8")) as { modelThinkingLevels?: Record<string, string> };
		return d.modelThinkingLevels?.[`${provider}/${id}`] ?? (provider === homeProvider() ? d.modelThinkingLevels?.[id] : undefined);
	} catch {
		return undefined;
	}
}

/** pi-ai providers that auth.json has a credential for (/login): their models join the catalog. */
/**
 * A signed-in (pi-ai) provider adjusted by a models.json entry without models of its own, as pi's
 * provider-composer does: baseUrl (route through a proxy), compat and headers on every model,
 * modelOverrides per model id, authHeader (send the key as "Authorization: Bearer").
 */
export function overrideBuiltin(p: Provider, o: ProviderSpec): Provider {
	const x = o as ProviderSpec & { modelOverrides?: Record<string, Record<string, unknown>>; authHeader?: boolean };
	const headers = resolveHeaders(o.headers);
	const adjust = <M extends { id: string; baseUrl?: string; headers?: unknown; compat?: unknown; type?: string }>(m: M): M => {
		const chat = !m.type || m.type === "chat";
		const ov = chat ? x.modelOverrides?.[m.id] : undefined;
		return {
			...m,
			...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
			...(chat && o.compat ? { compat: { ...((m.compat as object) ?? {}), ...o.compat } } : {}),
			...(headers ? { headers: { ...((m.headers as object) ?? {}), ...headers } } : {}),
			...(ov ? { ...ov, id: m.id, ...(ov.headers ? { headers: { ...((m.headers as object) ?? {}), ...headers, ...resolveHeaders(ov.headers as Record<string, string>) } } : {}), ...(ov.compat ? { compat: { ...((m.compat as object) ?? {}), ...(o.compat ?? {}), ...(ov.compat as object) } } : {}) } : {}),
		};
	};
	const apiKey = p.auth.apiKey;
	const auth =
		x.authHeader && apiKey
			? {
					...p.auth,
					apiKey: {
						...apiKey,
						resolve: async (ctx: Parameters<typeof apiKey.resolve>[0]) => {
							const r = await apiKey.resolve(ctx);
							const key = r?.auth.apiKey;
							return r && key ? { ...r, auth: { ...r.auth, headers: { ...(r.auth.headers ?? {}), Authorization: `Bearer ${key}` } } } : r;
						},
					},
				}
			: p.auth;
	return {
		...p,
		...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
		auth,
		getModels: () => p.getModels().map(adjust),
		...(p.getAllModels ? { getAllModels: () => p.getAllModels!().map(adjust as never) } : {}),
	} as Provider;
}

/**
 * Environment variables pi-ai's built-in providers read their key from (pi-ai env-api-keys.js,
 * not exported). As in pi, a provider whose variable is set works without `ta auth login`.
 */
export const PROVIDER_ENV_KEYS: Record<string, string[]> = {
	anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
	"github-copilot": ["COPILOT_GITHUB_TOKEN"],
	"ant-ling": ["ANT_LING_API_KEY"],
	openai: ["OPENAI_API_KEY"],
	azure: ["AZURE_OPENAI_API_KEY"],
	nvidia: ["NVIDIA_API_KEY"],
	deepseek: ["DEEPSEEK_API_KEY"],
	google: ["GEMINI_API_KEY"],
	"google-vertex": ["GOOGLE_CLOUD_API_KEY"],
	groq: ["GROQ_API_KEY"],
	cerebras: ["CEREBRAS_API_KEY"],
	xai: ["XAI_API_KEY"],
	radius: ["RADIUS_API_KEY"],
	openrouter: ["OPENROUTER_API_KEY"],
	"vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
	zai: ["ZAI_API_KEY"],
	"zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
	mistral: ["MISTRAL_API_KEY"],
	minimax: ["MINIMAX_API_KEY"],
	"minimax-cn": ["MINIMAX_CN_API_KEY"],
	moonshotai: ["MOONSHOT_API_KEY"],
	"moonshotai-cn": ["MOONSHOT_API_KEY"],
	huggingface: ["HF_TOKEN"],
	fireworks: ["FIREWORKS_API_KEY"],
	together: ["TOGETHER_API_KEY"],
	baseten: ["BASETEN_API_KEY"],
	opencode: ["OPENCODE_API_KEY"],
	"opencode-go": ["OPENCODE_API_KEY"],
	"kimi-coding": ["KIMI_API_KEY"],
	meta: ["META_API_KEY"],
	"cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
	"cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
	xiaomi: ["XIAOMI_API_KEY"],
};

/** Built-in providers usable from the environment alone (their key variable is set). */
export function envProviderIds(env: NodeJS.ProcessEnv): string[] {
	return Object.entries(PROVIDER_ENV_KEYS)
		.filter(([, vars]) => vars.some((v) => !!env[v]))
		.map(([id]) => id);
}

export async function signedInBuiltins(env: NodeJS.ProcessEnv, log?: (m: string) => void): Promise<NonNullable<RunOptions["builtinProviders"]>> {
	const ids = [...new Set([...Object.keys(readAuth(env)), ...envProviderIds(env)])];
	if (!ids.length || env.TA_BUILTIN_PROVIDERS === "0") return [];
	// Only the providers auth.json names are loaded (each is a module plus its JSON model list;
	// loading all ~40 of them at every tab start cost ~5 MB and tens of ms, usually for nothing).
	const out: NonNullable<RunOptions["builtinProviders"]> = [];
	for (const id of ids) {
		try {
			const p = await builtinProviderById(id);
			if (!p) continue;
			out.push({
				id: p.id,
				name: p.name ?? p.id,
				provider: p,
				models: p.getModels().map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: m.reasoning, input: m.input as Array<"text" | "image"> })),
			});
		} catch (e) {
			log?.(`built-in provider ${id}: ${(e as Error).message}`);
		}
	}
	return out;
}

/**
 * loadCatalog, but a missing models.json (first run on a clean machine) gives an empty catalog
 * instead of a raw ENOENT: signed-in pi-ai providers still work, and one log line says how to
 * add LiteLLM. Any other problem (bad JSON, no litellm provider) still throws as before.
 */
function safeCatalog(path: string, log?: (m: string) => void, env: NodeJS.ProcessEnv = process.env): Catalog {
	if (fileExists(path)) return loadCatalog(path, env);
	log?.(`no ${path}: running on signed-in providers only (no LiteLLM web/model-list tools). Add a litellm provider to that file to use the router, see README, First run.`);
	return { providers: {}, skipped: [] };
}

/** First model of the first non-LiteLLM provider (a signed-in pi-ai provider), as provider/model. */
function firstBuiltinModel(cat: Catalog, env: NodeJS.ProcessEnv = process.env): string {
	const id = Object.keys(cat.providers).sort()[0];
	// Same choice as onboarding (rankModels): the "-latest" alias, else the newest plain chat model,
	// not whatever sorts first in the catalog (google: deep-research-max-preview; openrouter:
	// a routing alias to a premium model).
	const first = id ? defaultModelFor(id, cat.providers[id]!.models.map((m) => m.id), !cat.providers[id]!.builtin) : undefined;
	if (!id || !first) throw new Error(`no model available: add a provider to ${modelsPath(env)} (README, First run), or sign in with \`ta auth login <provider>\``);
	return refOf(id, first);
}

