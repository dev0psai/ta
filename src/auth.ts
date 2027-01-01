// Login credentials (<agentDir>/auth.json): OAuth subscriptions (openai-codex,
// github-copilot, anthropic, ...) and API keys saved by /login. The file is shared
// with pi and locked the way pi locks it (proper-lockfile on the resolved path), so
// a refresh-token rotation by one never loses a token the other just wrote.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore, Provider } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { agentDir } from "./config.ts";
import { readJsonObject, writeJsonFile } from "./jsonfile.ts";

const WRITE = { encoding: "utf-8", mode: 0o600 } as const;

export function authPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), "auth.json");
}

function parse(text: string | undefined): Record<string, Credential> {
	if (!text?.trim()) return {};
	try {
		const d = JSON.parse(text);
		return d && typeof d === "object" ? d : {};
	} catch {
		return {};
	}
}

/** Read auth.json without locking (startup listing). */
export function readAuth(env: NodeJS.ProcessEnv = process.env): Record<string, Credential> {
	const p = authPath(env);
	return existsSync(p) ? parse(readFileSync(p, "utf8")) : {};
}

export class FileCredentialStore implements CredentialStore {
	private readonly path: string;
	constructor(path: string) {
		this.path = path;
	}

	private ensure() {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		if (!existsSync(this.path)) writeFileSync(this.path, "{}", WRITE);
	}

	private async locked<T>(fn: (data: Record<string, Credential>) => Promise<{ result: T; next?: Record<string, Credential> }>, signal?: AbortSignal): Promise<T> {
		this.ensure();
		const target = realpathSync(this.path);
		const deadline = Date.now() + 30_000;
		let release: (() => Promise<void>) | undefined;
		let delay = 10;
		while (!release) {
			signal?.throwIfAborted();
			try {
				release = await lockfile.lock(target, { retries: 0, stale: 30_000, realpath: false });
			} catch (e) {
				if ((e as { code?: string }).code !== "ELOCKED" || Date.now() > deadline) throw e;
				await new Promise((r) => setTimeout(r, delay * (1 + Math.random())));
				delay = Math.min(delay * 2, 1000);
			}
		}
		try {
			// Under the lock, but pi writes in place: a broken file throws here instead of becoming {}.
			const { result, next } = await fn(readJsonObject<Record<string, Credential>>(target, "auth.json"));
			if (next) writeJsonFile(target, next, 0o600);
			return result;
		} finally {
			await release().catch(() => {});
		}
	}

	async read(providerId: string): Promise<Credential | undefined> {
		return existsSync(this.path) ? parse(readFileSync(this.path, "utf8"))[providerId] : undefined;
	}

	async list(): Promise<readonly CredentialInfo[]> {
		const d = existsSync(this.path) ? parse(readFileSync(this.path, "utf8")) : {};
		return Object.entries(d).map(([providerId, c]) => ({ providerId, type: c.type }));
	}

	modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: { signal?: AbortSignal }): Promise<Credential | undefined> {
		return this.locked(async (data) => {
			const next = await fn(data[providerId]);
			if (next === undefined) return { result: data[providerId] };
			return { result: next, next: { ...data, [providerId]: next } };
		}, options?.signal);
	}

	delete(providerId: string, options?: { signal?: AbortSignal }): Promise<void> {
		return this.locked(async (data) => {
			if (!(providerId in data)) return { result: undefined };
			const { [providerId]: _gone, ...rest } = data;
			return { result: undefined, next: rest };
		}, options?.signal);
	}
}

/**
 * One built-in pi-ai provider by its id, without loading the other ~40 (each is a module plus its
 * JSON model list). pi-ai exports every provider as its own subpath, and the provider factory is
 * `<camelCase id>Provider`; the exports are also searched by result for anything named differently.
 */
export async function builtinProviderById(id: string): Promise<Provider | undefined> {
	if (!/^[a-z0-9-]+$/.test(id)) return undefined;
	let mod: Record<string, unknown>;
	try {
		mod = (await import(`@earendil-works/pi-ai/providers/${id}`)) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const camel = id.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
	const named = mod[`${camel}Provider`];
	const tryMake = (fn: unknown): Provider | undefined => {
		if (typeof fn !== "function") return undefined;
		try {
			const p = (fn as () => { id?: string })();
			return p && typeof p === "object" && p.id === id ? (p as Provider) : undefined;
		} catch {
			return undefined;
		}
	};
	const hit = tryMake(named);
	if (hit) return hit;
	for (const [k, v] of Object.entries(mod)) if (/Provider$/.test(k)) {
		const p = tryMake(v);
		if (p) return p;
	}
	return undefined;
}

let builtins: Promise<Provider[]> | undefined;
/** pi-ai's built-in providers (openai-codex, anthropic, github-copilot, ...), loaded on first use. */
export function builtinProviderList(): Promise<Provider[]> {
	builtins ??= import("@earendil-works/pi-ai/providers/all").then((m) => (m as unknown as { builtinProviders(): Provider[] }).builtinProviders());
	return builtins;
}

export interface LoginUi {
	/** Show a line (progress, instructions, a URL). */
	say(text: string): void;
	/** Ask for text; resolves undefined on cancel. */
	ask(message: string, secret?: boolean, signal?: AbortSignal): Promise<string | undefined>;
	/** Pick one option id; undefined on cancel. */
	choose(message: string, options: ReadonlyArray<{ id: string; label: string; description?: string }>): Promise<string | undefined>;
	open(url: string): void;
}

/** Providers /login offers: pi-ai built-ins with their auth methods, signed-in ones marked. */
export async function loginChoices(env: NodeJS.ProcessEnv = process.env): Promise<Array<{ id: string; name: string; oauth: boolean; apiKey: boolean; signedIn?: string }>> {
	const stored = readAuth(env);
	return (await builtinProviderList())
		.map((p) => {
			const a = (p as unknown as { auth: { oauth?: { name?: string; login?: unknown }; apiKey?: { login?: unknown } } }).auth;
			return { id: p.id, name: a.oauth?.name ?? p.name ?? p.id, oauth: !!a.oauth, apiKey: !!a.apiKey?.login, signedIn: stored[p.id]?.type };
		})
		.filter((p) => p.oauth || p.apiKey)
		.sort((a, b) => Number(!!b.signedIn) - Number(!!a.signedIn) || Number(b.oauth) - Number(a.oauth) || a.name.localeCompare(b.name));
}

/** /login <provider>: runs pi-ai's sign-in flow and stores the credential in auth.json. */
export async function loginProvider(providerId: string, ui: LoginUi, o: { env?: NodeJS.ProcessEnv; apiKey?: boolean; signal?: AbortSignal } = {}): Promise<string> {
	const env = o.env ?? process.env;
	const p = (await builtinProviderList()).find((x) => x.id === providerId);
	if (!p) throw new Error(`unknown provider ${providerId} (/login lists them)`);
	const { createModels } = await import("@earendil-works/pi-ai");
	const models = createModels({ credentials: new FileCredentialStore(authPath(env)) });
	models.setProvider(p);
	const a = (p as unknown as { auth: { oauth?: unknown; apiKey?: { login?: unknown } } }).auth;
	const type = o.apiKey || !a.oauth ? "api_key" : "oauth";
	if (type === "api_key" && !a.apiKey?.login) throw new Error(`${p.name ?? p.id} has no API-key login`);
	await models.login(p.id, type, {
		signal: o.signal,
		prompt: async (q) => {
			let v: string | undefined;
			if (q.type === "select") v = await ui.choose(q.message, q.options);
			else v = await ui.ask(q.message, q.type === "secret", q.signal);
			if (v === undefined) throw new Error("login cancelled");
			return v;
		},
		notify: (e) => {
			if (e.type === "auth_url") {
				ui.say(`${e.instructions ? `${e.instructions}\n` : ""}${e.url}`);
				ui.open(e.url);
			} else if (e.type === "device_code") {
				ui.say(`Open ${e.verificationUri} and enter the code ${e.userCode}`);
				if (e.openBrowserOnConfirm !== false) ui.open(e.verificationUri);
			} else if (e.type === "info") ui.say([e.message, ...(e.links ?? []).map((l) => `${l.label ? `${l.label}: ` : ""}${l.url}`)].join("\n"));
			else if (e.type === "progress") ui.say(e.message);
		},
	});
	return p.name ?? p.id;
}

/** /logout <provider>: removes the stored credential. True if one was stored. */
export async function logoutProvider(providerId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	if (!(providerId in readAuth(env))) return false;
	await new FileCredentialStore(authPath(env)).delete(providerId);
	return true;
}
