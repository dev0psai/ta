// OAuth sign-in for remote MCP servers (MCP authorization spec, as pi does it):
//   1. the server answers 401; its WWW-Authenticate resource_metadata (or
//      /.well-known/oauth-protected-resource) names the authorization server
//   2. authorization server metadata (RFC 8414, then OpenID discovery)
//   3. client: oauth.clientId from mcp.json, else dynamic registration (RFC 7591)
//   4. authorization code + PKCE S256 + resource (RFC 8707), redirect to
//      http://127.0.0.1:<port>/callback caught by a one-shot local server;
//      over SSH the redirected URL can be pasted instead
//   5. tokens kept in ~/.config/ta/mcp-auth.json (0600), refreshed when
//      they expire or the server rejects them. ta's own file, never the data folder's.
// Only for HTTP servers without an Authorization header.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { configDir } from "./user-settings.ts";
import { parseJson, readJsonObject, updateJsonFile } from "./jsonfile.ts";

export interface OAuthConfig {
	clientId?: string;
	clientSecret?: string;
	clientName?: string;
	callbackPort?: number;
	scope?: string;
	authServerMetadataUrl?: string;
}

interface Stored {
	tokens?: { access_token: string; refresh_token?: string; expires_at?: number; token_type?: string; scope?: string };
	client?: { client_id: string; client_secret?: string; redirect_uri: string };
	tokenEndpoint?: string;
	resource?: string;
}

type Meta = { authorization_endpoint: string; token_endpoint: string; registration_endpoint?: string; code_challenge_methods_supported?: string[]; scopes_supported?: string[] };

export function authFile(env: NodeJS.ProcessEnv = process.env): string {
	return env.TA_MCP_AUTH || join(configDir(env), "mcp-auth.json");
}

function loadAll(env: NodeJS.ProcessEnv): Record<string, Stored> {
	try {
		return parseJson(readFileSync(authFile(env), "utf8"));
	} catch {
		return {};
	}
}

/** Sign-ins as stored, for a change: throws on a file it cannot read (see readJsonObject). */
function loadForUpdate(env: NodeJS.ProcessEnv): Record<string, Stored> {
	return readJsonObject<Record<string, Stored>>(authFile(env));
}

/** Change one server's entry under the file's lock (undefined removes it). */
function saveOne(k: string, entry: Stored | undefined, env: NodeJS.ProcessEnv): void {
	updateJsonFile<Record<string, Stored>>(authFile(env), (all) => {
		const next = { ...all };
		if (entry) next[k] = entry;
		else delete next[k];
		return next;
	}, 0o600);
}

const key = (server: string, url: string) => `${server}|${url}`;

export function hasCredentials(server: string, url: string, env: NodeJS.ProcessEnv = process.env): boolean {
	return !!loadAll(env)[key(server, url)]?.tokens?.access_token;
}

export function logout(server: string, url: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const all = loadForUpdate(env);
	const had = key(server, url) in all;
	if (!had) return false;
	saveOne(key(server, url), undefined, env);
	return had;
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function getJson(url: string): Promise<Record<string, unknown> | undefined> {
	try {
		const r = await fetch(url, { headers: { Accept: "application/json", "MCP-Protocol-Version": "2025-06-18" }, signal: AbortSignal.timeout(15_000) });
		return r.ok ? ((await r.json()) as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** resource_metadata="..." from a 401 WWW-Authenticate header. */
export function resourceMetadataUrl(wwwAuthenticate: string | null | undefined): string | undefined {
	return /resource_metadata="([^"]+)"/.exec(wwwAuthenticate ?? "")?.[1];
}

/** Find the authorization server for an MCP URL (RFC 9728, with the spec's fallbacks). */
export async function discover(mcpUrl: string, o: { wwwAuthenticate?: string | null; cfg?: OAuthConfig } = {}): Promise<{ meta: Meta; resource: string; scope?: string }> {
	const u = new URL(mcpUrl);
	let resource = `${u.origin}${u.pathname}`.replace(/\/$/, "");
	let issuer: string | undefined;
	let scope: string | undefined;
	if (!o.cfg?.authServerMetadataUrl) {
		const candidates = [resourceMetadataUrl(o.wwwAuthenticate), `${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`, `${u.origin}/.well-known/oauth-protected-resource`].filter(Boolean) as string[];
		for (const c of candidates) {
			const prm = await getJson(c);
			const servers = prm?.authorization_servers as string[] | undefined;
			if (servers?.length) {
				issuer = servers[0];
				if (typeof prm?.resource === "string") resource = prm.resource;
				scope = (prm?.scopes_supported as string[] | undefined)?.join(" ");
				break;
			}
		}
	}
	const metaUrls = o.cfg?.authServerMetadataUrl
		? [o.cfg.authServerMetadataUrl]
		: (() => {
				const iss = new URL(issuer ?? u.origin);
				const path = iss.pathname === "/" ? "" : iss.pathname.replace(/\/$/, "");
				return [`${iss.origin}/.well-known/oauth-authorization-server${path}`, `${iss.origin}/.well-known/openid-configuration${path}`, `${iss.origin}${path}/.well-known/openid-configuration`];
			})();
	for (const m of metaUrls) {
		const meta = (await getJson(m)) as Meta | undefined;
		if (meta?.authorization_endpoint && meta.token_endpoint) return { meta, resource, scope };
	}
	throw new Error(`no OAuth authorization server metadata found for ${mcpUrl}`);
}

/** One-shot callback server on 127.0.0.1 (port 0 = any free port). */
function callbackServer(port: number): Promise<{ server: Server; port: number; code: Promise<URL> }> {
	return new Promise((resolveStart, rejectStart) => {
		let deliver!: (u: URL) => void;
		const code = new Promise<URL>((r) => (deliver = r));
		const server = createServer((req, res) => {
			const u = new URL(req.url ?? "/", "http://127.0.0.1");
			if (!u.pathname.startsWith("/callback")) {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
				u.searchParams.get("error") ? `<p>Sign-in failed: ${u.searchParams.get("error")}. You can close this tab.</p>` : "<p>ta: signed in. You can close this tab.</p>",
			);
			deliver(u);
		});
		server.once("error", rejectStart);
		server.listen(port, "127.0.0.1", () => resolveStart({ server, port: (server.address() as { port: number }).port, code }));
	});
}

async function tokenRequest(endpoint: string, body: Record<string, string>, client: { client_id: string; client_secret?: string }): Promise<Stored["tokens"]> {
	const params = new URLSearchParams(body);
	const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
	if (client.client_secret) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64")}`;
	else params.set("client_id", client.client_id);
	const r = await fetch(endpoint, { method: "POST", headers, body: params, signal: AbortSignal.timeout(30_000) });
	const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
	if (!r.ok || typeof j.access_token !== "string") throw new Error(`token endpoint: ${j.error_description ?? j.error ?? `HTTP ${r.status}`}`);
	return {
		access_token: j.access_token,
		refresh_token: typeof j.refresh_token === "string" ? j.refresh_token : undefined,
		expires_at: typeof j.expires_in === "number" ? Date.now() + j.expires_in * 1000 : undefined,
		token_type: typeof j.token_type === "string" ? j.token_type : "Bearer",
		scope: typeof j.scope === "string" ? j.scope : undefined,
	};
}

export interface LoginUi {
	/** Show the authorization URL (and open it in a browser if possible). */
	open: (url: string) => void;
	/** Optional: resolves with a pasted redirect URL (browser on another machine). */
	paste?: Promise<string | undefined>;
}

/** Browser sign-in; stores the tokens. */
export async function login(server: string, mcpUrl: string, cfg: OAuthConfig = {}, ui: LoginUi, env: NodeJS.ProcessEnv = process.env, wwwAuthenticate?: string | null): Promise<void> {
	const { meta, resource, scope: prmScope } = await discover(mcpUrl, { wwwAuthenticate, cfg });
	// Fail before the browser opens, not after the user has signed in.
	const prev = loadForUpdate(env)[key(server, mcpUrl)];
	const cb = await callbackServer(cfg.callbackPort ?? 0);
	try {
		const redirect_uri = `http://127.0.0.1:${cb.port}/callback`;
		let client: Stored["client"];
		if (cfg.clientId) client = { client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri };
		else if (prev?.client && prev.client.redirect_uri === redirect_uri) client = prev.client;
		else {
			if (!meta.registration_endpoint) throw new Error("the server does not support dynamic client registration: set oauth.clientId in mcp.json");
			const r = await fetch(meta.registration_endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ client_name: cfg.clientName ?? "ta", redirect_uris: [redirect_uri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
				signal: AbortSignal.timeout(30_000),
			});
			const j = (await r.json().catch(() => ({}))) as { client_id?: string; client_secret?: string; error_description?: string };
			if (!r.ok || !j.client_id) throw new Error(`client registration failed: ${j.error_description ?? `HTTP ${r.status}`}`);
			client = { client_id: j.client_id, client_secret: j.client_secret, redirect_uri };
		}
		const verifier = b64url(randomBytes(32));
		const state = b64url(randomBytes(16));
		const a = new URL(meta.authorization_endpoint);
		a.searchParams.set("response_type", "code");
		a.searchParams.set("client_id", client.client_id);
		a.searchParams.set("redirect_uri", redirect_uri);
		a.searchParams.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
		a.searchParams.set("code_challenge_method", "S256");
		a.searchParams.set("state", state);
		a.searchParams.set("resource", resource);
		const scope = cfg.scope ?? prmScope;
		if (scope) a.searchParams.set("scope", scope);
		ui.open(a.toString());
		const pasted = ui.paste?.then((s) => (s ? new URL(s.trim()) : new Promise<URL>(() => {})));
		const back = await Promise.race([cb.code, ...(pasted ? [pasted] : []), new Promise<URL>((_, rej) => setTimeout(() => rej(new Error("sign-in timed out (5 min)")), 300_000).unref())]);
		if (back.searchParams.get("error")) throw new Error(`authorization denied: ${back.searchParams.get("error_description") ?? back.searchParams.get("error")}`);
		if (back.searchParams.get("state") !== state) throw new Error("state mismatch in the redirect (possible CSRF): try again");
		const code = back.searchParams.get("code");
		if (!code) throw new Error("no authorization code in the redirect");
		const tokens = await tokenRequest(meta.token_endpoint, { grant_type: "authorization_code", code, redirect_uri, code_verifier: verifier, resource }, client);
		saveOne(key(server, mcpUrl), { tokens, client: cfg.clientId ? { ...client, client_secret: undefined } : client, tokenEndpoint: meta.token_endpoint, resource }, env);
	} finally {
		cb.server.close();
	}
}

/**
 * A valid access token for the server, refreshed if it expired (or `force`).
 * undefined when not signed in or the refresh failed (sign in again).
 */
export async function accessToken(server: string, mcpUrl: string, cfg: OAuthConfig = {}, env: NodeJS.ProcessEnv = process.env, force = false): Promise<string | undefined> {
	const all = loadAll(env);
	const s = all[key(server, mcpUrl)];
	const t = s?.tokens;
	if (!t?.access_token) return undefined;
	const stale = force || (t.expires_at !== undefined && t.expires_at - 10_000 < Date.now());
	if (!stale) return t.access_token;
	if (!t.refresh_token || !s.tokenEndpoint || !s.client) return force ? undefined : t.access_token;
	try {
		const client = cfg.clientSecret ? { ...s.client, client_secret: cfg.clientSecret } : s.client;
		const fresh = await tokenRequest(s.tokenEndpoint, { grant_type: "refresh_token", refresh_token: t.refresh_token, ...(s.resource ? { resource: s.resource } : {}) }, client);
		const tokens = { ...fresh!, refresh_token: fresh!.refresh_token ?? t.refresh_token };
		try {
			// Only this server's entry changes; other sign-ins survive.
			saveOne(key(server, mcpUrl), { ...(loadForUpdate(env)[key(server, mcpUrl)] ?? s), tokens }, env);
		} catch {
			// The file could not be read: use the new token for this session without writing.
		}
		return tokens.access_token;
	} catch {
		return undefined;
	}
}

export function storedFileExists(env: NodeJS.ProcessEnv = process.env): boolean {
	return existsSync(authFile(env));
}
