// Argument parsing and static text. Pure: imported by cli.ts and by tests.

export const HELP = `tim-agent - lean coding agent (pi-agent-core + LiteLLM)

Usage:
  tim-agent [@files...] [messages...]   interactive session in this directory (messages are sent first)
  tim-agent -p, --print "task" [@files...]   headless: run the task, print the final answer
  tim-agent -p -                 headless, task read from stdin
  tim-agent --session <id>       resume a pi-format session (full or 8+ char prefix)
  tim-agent -c, --continue       continue this folder's most recent session
  tim-agent -r, --resume         pick a session to resume (interactive picker)
  tim-agent --fork <id>          copy a session into this folder as a new one and continue it
  tim-agent --no-session         do not save the session (nothing written to disk)
  tim-agent --session-id <id>    this folder's session with the id, created if missing
  tim-agent --session-dir <dir>  where sessions are stored and looked up (else PI_CODING_AGENT_SESSION_DIR, sessionDir)
  tim-agent --agent-dir <dir>    pi config dir (models.json, settings, extensions, skills); default ~/.pi/agent
  tim-agent -m, --model <ref>    model alias or provider/model, optional :<thinking> (default: the session's, else pi's defaultModel)
  tim-agent --provider <name>    provider for --model
  tim-agent --api-key <key>      key for the selected model's provider, this run only
  tim-agent --models <patterns>  models Ctrl+P cycles (comma list, * globs)
  tim-agent --thinking <lvl>     off|minimal|low|medium|high|xhigh|max (default high)
  tim-agent -n, --name <name>    set the session display name
  tim-agent -y, --yes            with TIM_AGENT_CONFIRM=1: allow risky commands without asking
  tim-agent -t, --tools <list>   only these tools (comma list, * globs; +name/-name adjust the default set)
                                 (a thinking level after -t still sets thinking, as in older tim-agent)
  tim-agent -xt, --exclude-tools <l>   drop these tools (comma list, * globs; MCP tools included)
  tim-agent -nt, --no-tools | -nbt, --no-builtin-tools   start with no tools / without read, bash, edit, write
  tim-agent --system-prompt <text|file>          replace the base system prompt (rules files and skills still added)
  tim-agent --append-system-prompt <text|file>   add to the system prompt (repeatable)
  tim-agent -e, --extension <path>   load a pi extension or package dir (repeatable; works with -ne)
  tim-agent --skill <path>       load a skill file or folder (repeatable; works with -ns)
  tim-agent --prompt-template <path>   load a prompt template file or folder (repeatable; works with -np)
  tim-agent --theme <path>       a theme file or folder (repeatable); --use-theme <name> picks one; --no-themes
  tim-agent --no-mcp | -ne, --no-extensions | -ns, --no-skills | -np, --no-prompt-templates | -nc, --no-context-files
  tim-agent -a, --approve | -na, --no-approve    trust / ignore this project's .pi files for this run
  tim-agent --offline            no startup network calls (update check); same as PI_OFFLINE=1
  tim-agent --verbose            full startup listing (overrides quietStartup)
  tim-agent --tui-mode <mode>    fullscreen (default: scrollable view, search, mouse) or regular (terminal scrollback)
  tim-agent --export <session> [out.html]   export a session (file or id) to HTML and exit
  tim-agent --list-models [search]   models in models.json and on the LiteLLM proxy
  tim-agent install <npm:pkg | git:repo | path>   install a pi package and enable it (also: remove, list)
  tim-agent update [--force]     install the latest tim-agent release into every install on PATH (TUI: /update)
  tim-agent --mode json "task"   JSONL events on stdout (pi's json mode), then exit
  tim-agent --mode rpc           JSONL commands on stdin, responses + events on stdout (pi's rpc mode)
  tim-agent --session <id> --compact [-p <focus>]   compact a session now
  tim-agent -v, --version
  tim-agent -h, --help

Interactive (full-screen on a terminal; TIM_AGENT_UI=plain for the line mode):
  Type / for all commands: /model /thinking /new /resume /tree /fork /clone /copy
  /export /reload /mcp /settings /scoped-models /hotkeys /version /quit and more.
  While it works: Enter steers, Alt+Enter queues a follow-up, Alt+Up takes the queue back, Esc aborts.
  Ctrl+C clears the editor; twice quits. Ctrl+P cycles models, Ctrl+L picks one, Shift+Tab thinking.
  Ctrl+G edits the prompt in $VISUAL/$EDITOR, Ctrl+V pastes an image, Ctrl+O folds tool output,
  Ctrl+T hides thinking, Esc twice on an empty editor opens /tree. @file attaches a file.
Config: the litellm provider in ~/.pi/agent/models.json (TIM_AGENT_MODELS overrides the file); Hindsight from ~/.hindsight/config.
Env: TIM_AGENT_HINDSIGHT=0 disables memory; TIM_AGENT_PROGRAM_STATUS=1|0 forces OSC 7501;
  TIM_AGENT_PLUGINS: pi plugins to load, comma list (else ~/.config/tim-agent/plugins.json).
`;

export interface Args {
	print?: string;
	session?: string;
	continue?: boolean;
	resume?: boolean;
	fork?: string;
	noSession?: boolean;
	tools?: string;
	excludeTools?: string;
	appendSystemPrompt: string[];
	/** --system-prompt: replaces the base prompt (context files and skills still follow). */
	systemPrompt?: string;
	provider?: string;
	apiKey?: string;
	sessionId?: string;
	sessionDir?: string;
	agentDir?: string;
	/** --models: Ctrl+P scope (comma patterns, * globs). */
	models?: string;
	noTools?: boolean;
	noBuiltinTools?: boolean;
	extensions: string[];
	skills: string[];
	promptTemplates: string[];
	noPromptTemplates?: boolean;
	themes: string[];
	useTheme?: string;
	noThemes?: boolean;
	export?: { file: string; output?: string };
	verbose?: boolean;
	tuiMode?: "fullscreen" | "regular";
	/** Unknown --flags, for extensions' registerFlag (validated after they load). */
	extFlags?: Record<string, string | boolean>;
	/** -a / -na: trust or ignore project-local files for this run. */
	approve?: boolean;
	offline?: boolean;
	noMcp?: boolean;
	noExtensions?: boolean;
	noSkills?: boolean;
	noContextFiles?: boolean;
	listModels?: string | true;
	mode?: "text" | "json" | "rpc";
	model?: string;
	thinking?: string;
	name?: string;
	yes: boolean;
	compact?: boolean;
	help: boolean;
	version: boolean;
	rest: string[];
}

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function parseArgs(argv: string[]): Args {
	const a: Args = { yes: false, help: false, version: false, rest: [], appendSystemPrompt: [], extensions: [], skills: [], promptTemplates: [], themes: [] };
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const value = (): string => {
			const v = argv[++i];
			if (v === undefined || v === "") throw new Error(`${flag} needs a value`);
			return v;
		};
		switch (flag) {
			case "-h":
			case "--help":
				a.help = true;
				break;
			case "-v":
			case "--version":
				a.version = true;
				break;
			case "--compact":
				a.compact = true;
				break;
			case "-y":
			case "--yes":
				a.yes = true;
				break;
			case "-p":
			case "--print":
				a.print = value();
				break;
			case "--session":
				a.session = value();
				break;
			case "-c":
			case "--continue":
				a.continue = true;
				break;
			case "-r":
			case "--resume":
				a.resume = true;
				break;
			case "--fork":
				a.fork = value();
				break;
			case "--no-session":
				a.noSession = true;
				break;
			case "--mode": {
				const v = value();
				if (v !== "text" && v !== "json" && v !== "rpc") throw new Error("--mode must be text, json or rpc");
				a.mode = v;
				break;
			}
			case "--tools":
				a.tools = value();
				break;
			case "-xt":
			case "--exclude-tools":
				a.excludeTools = value();
				break;
			case "-nt":
			case "--no-tools":
				a.noTools = true;
				break;
			case "-nbt":
			case "--no-builtin-tools":
				a.noBuiltinTools = true;
				break;
			case "--system-prompt":
				a.systemPrompt = value();
				break;
			case "--provider":
				a.provider = value();
				break;
			case "--api-key":
				a.apiKey = value();
				break;
			case "--session-id": {
				const v = value();
				if (!/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(v)) throw new Error("--session-id: letters, numbers, . _ - (start and end with a letter or number)");
				a.sessionId = v;
				break;
			}
			case "--session-dir":
				a.sessionDir = value();
				break;
			case "--agent-dir":
				a.agentDir = value();
				break;
			case "--models":
				a.models = value();
				break;
			case "-e":
			case "--extension":
				a.extensions.push(value());
				break;
			case "--skill":
				a.skills.push(value());
				break;
			case "--prompt-template":
				a.promptTemplates.push(value());
				break;
			case "-np":
			case "--no-prompt-templates":
				a.noPromptTemplates = true;
				break;
			case "--theme":
				a.themes.push(value());
				break;
			case "--use-theme":
				a.useTheme = value();
				break;
			case "--no-themes":
				a.noThemes = true;
				break;
			case "--export": {
				const file = value();
				const next = argv[i + 1];
				a.export = { file, output: next !== undefined && !next.startsWith("-") ? (i++, next) : undefined };
				break;
			}
			case "--verbose":
				a.verbose = true;
				break;
			case "--tui-mode": {
				const v = value();
				if (v !== "fullscreen" && v !== "regular") throw new Error("--tui-mode must be fullscreen or regular");
				a.tuiMode = v;
				break;
			}
			case "-a":
			case "--approve":
				a.approve = true;
				break;
			case "-na":
			case "--no-approve":
				a.approve = false;
				break;
			case "--offline":
				a.offline = true;
				break;
			case "--append-system-prompt":
				a.appendSystemPrompt.push(value());
				break;
			case "--no-mcp":
				a.noMcp = true;
				break;
			case "-ne":
			case "--no-extensions":
				a.noExtensions = true;
				break;
			case "-ns":
			case "--no-skills":
				a.noSkills = true;
				break;
			case "-nc":
			case "--no-context-files":
				a.noContextFiles = true;
				break;
			case "--list-models": {
				const next = argv[i + 1];
				a.listModels = next !== undefined && !next.startsWith("-") ? (i++, next) : true;
				break;
			}
			case "--":
				a.rest.push(...argv.slice(i + 1));
				i = argv.length;
				break;
			case "-m":
			case "--model":
				a.model = value();
				break;
			case "-n":
			case "--name":
				a.name = value();
				break;
			case "-t": {
				// pi: -t is --tools; tim-agent used it for thinking. A level name keeps the old meaning.
				const v = value();
				if (THINKING.includes(v)) a.thinking = v;
				else a.tools = v;
				break;
			}
			case "--thinking": {
				const v = value();
				if (!THINKING.includes(v)) throw new Error(`--thinking must be one of ${THINKING.join("|")}`);
				a.thinking = v;
				break;
			}
			default:
				// --name / --name=value / --name value: maybe an extension's flag (pi.registerFlag),
				// checked once extensions are loaded. Single-dash unknowns are errors.
				if (flag.startsWith("--") && flag.length > 2) {
					const eq = flag.indexOf("=");
					const name = flag.slice(2, eq > 0 ? eq : undefined);
					a.extFlags ??= {};
					if (eq > 0) a.extFlags[name] = flag.slice(eq + 1);
					else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("-") && looksLikeFlagValue(argv[i + 1])) a.extFlags[name] = argv[++i];
					else a.extFlags[name] = true;
					break;
				}
				if (flag.startsWith("-") && flag !== "-") throw new Error(`unknown option ${flag}`);
				a.rest.push(flag);
		}
	}
	// pi: --model name:level sets the thinking level too (an explicit --thinking wins).
	if (a.model) {
		const i = a.model.lastIndexOf(":");
		if (i > 0 && THINKING.includes(a.model.slice(i + 1))) {
			a.thinking ??= a.model.slice(i + 1);
			a.model = a.model.slice(0, i);
		}
	}
	// pi: --provider restricts --model to one provider.
	if (a.provider) {
		if (!a.model) throw new Error("--provider needs --model");
		if (!a.model.includes("/") && a.provider !== "litellm") a.model = `${a.provider}/${a.model}`;
		else if (a.model.startsWith("litellm/")) a.model = a.model.slice("litellm/".length);
	}
	if (a.sessionId && (a.session || a.continue || a.resume)) throw new Error("--session-id cannot be combined with --session, --continue or --resume");
	if (a.fork && (a.session || a.continue || a.resume || a.noSession)) throw new Error("--fork cannot be combined with --session, --continue, --resume or --no-session");
	return a;
}

/** Glob patterns (comma list, * wildcards, case-insensitive) matched against names; exact and substring hits too. */
export function matchPatterns(names: string[], patterns: string): string[] {
	const out: string[] = [];
	for (const raw of patterns.split(",").map((x) => x.trim()).filter(Boolean)) {
		const p = raw.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
		const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
		let hits = names.filter((n) => re.test(n) || re.test(n.replace(/^litellm\//, "")));
		if (!hits.length && !p.includes("*")) hits = names.filter((n) => n.toLowerCase().includes(p.toLowerCase()));
		for (const h of hits) if (!out.includes(h)) out.push(h);
	}
	return out;
}

/** pi's --tools rules: plain names replace the set, +name/-name adjust it; * globs. */
export function selectTools(all: string[], tools?: string, exclude?: string, defaults: string[] = all): string[] {
	const glob = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
	const list = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
	let out = defaults.slice();
	const t = list(tools);
	if (t.length) {
		const plain = t.filter((x) => !/^[+-]/.test(x));
		if (plain.length) {
			// MCP tools stay unless an entry names mcp__ (pi).
			const keepMcp = !plain.some((x) => x.startsWith("mcp__"));
			out = all.filter((n) => plain.some((p) => glob(p).test(n)) || (keepMcp && n.startsWith("mcp__")));
		}
		for (const x of t.filter((y) => y.startsWith("+"))) for (const n of all) if (glob(x.slice(1)).test(n) && !out.includes(n)) out.push(n);
		for (const x of t.filter((y) => y.startsWith("-"))) out = out.filter((n) => !glob(x.slice(1)).test(n));
	}
	for (const x of list(exclude)) out = out.filter((n) => !glob(x).test(n));
	return out;
}

/** A word after an unknown --flag is its value unless it reads like the prompt (has spaces) or a file to attach (@path). */
function looksLikeFlagValue(v: string): boolean {
	return !/\s/.test(v) && !v.startsWith("@");
}
