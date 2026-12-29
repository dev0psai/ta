// pi mcp <add|remove|list|login|logout>: edit mcp.json (the one pi reads) and check servers, outside a session.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir } from "./config.ts";
import { loadMcpConfig, McpHub } from "./mcp.ts";
import { login as oauthLogin, logout as oauthLogout } from "./mcp-oauth.ts";
import { isTrusted, loadUserSettings } from "./user-settings.ts";
import { projectDir } from "./naming.ts";

const USAGE = `usage:
  tim-agent mcp add <server> [-l] [--env K=V] [--cwd DIR] [--exposure MODE] [--description TEXT] -- <command> [args...]
  tim-agent mcp add <server> [-l] --url <url> [--header K=V] [--bearer-token-env-var NAME] [--oauth-client-id ID] ...
  tim-agent mcp remove <server> [-l]
  tim-agent mcp list [--json]
  tim-agent mcp login <server> [--timeout SECONDS]
  tim-agent mcp logout <server>
`;

function file(local: boolean, env: NodeJS.ProcessEnv): string {
	return local ? join(projectDir(process.cwd()), "mcp.json") : join(agentDir(env), "mcp.json");
}

function readJson(f: string): { mcpServers?: Record<string, Record<string, unknown>>; [k: string]: unknown } {
	if (!existsSync(f)) return { $schema: "https://pi.dev/schemas/mcp.schema.json", mcpServers: {} };
	return JSON.parse(readFileSync(f, "utf8"));
}

function writeJson(f: string, j: unknown): void {
	mkdirSync(dirname(f), { recursive: true });
	writeFileSync(f, `${JSON.stringify(j, null, 2)}\n`);
}

export async function mcpCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
	const [verb, ...rest] = argv;
	const out = (s: string) => process.stdout.write(s);
	const local = rest.includes("-l") || rest.includes("--local");
	const opt = (name: string) => {
		const i = rest.indexOf(name);
		return i >= 0 ? rest[i + 1] : undefined;
	};
	const many = (name: string) => rest.flatMap((x, i) => (x === name && rest[i + 1] ? [rest[i + 1]] : []));
	const kv = (list: string[]) => Object.fromEntries(list.map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]).filter(([k]) => k));
	const name = rest.find((x, i) => !x.startsWith("-") && !(i > 0 && rest[i - 1].startsWith("--") && !["--local"].includes(rest[i - 1])));
	try {
		if (verb === "add") {
			if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("server name: letters, digits, _ and - only");
			const dd = rest.indexOf("--");
			const url = opt("--url");
			const spec: Record<string, unknown> = {};
			if (url) {
				spec.url = url;
				const headers = kv(many("--header"));
				if (Object.keys(headers).length) spec.headers = headers;
				const bearer = opt("--bearer-token-env-var");
				if (bearer) spec.headers = { ...(spec.headers as object), Authorization: `Bearer \${${bearer}}` };
				const oauth: Record<string, unknown> = {};
				for (const [flag, key] of [["--oauth-client-id", "clientId"], ["--oauth-client-secret", "clientSecret"], ["--oauth-callback-port", "callbackPort"], ["--oauth-client-name", "clientName"], ["--oauth-client-registration", "clientRegistration"]] as const) {
					const v = opt(flag);
					if (v !== undefined) oauth[key] = key === "callbackPort" ? Number(v) : v;
				}
				if (Object.keys(oauth).length) spec.oauth = oauth;
			} else {
				if (dd < 0 || !rest[dd + 1]) throw new Error("give the command after --, or --url");
				spec.command = rest[dd + 1];
				const args = rest.slice(dd + 2);
				if (args.length) spec.args = args;
				const e = kv(many("--env"));
				if (Object.keys(e).length) spec.env = e;
				if (opt("--cwd")) spec.cwd = opt("--cwd");
			}
			if (opt("--exposure")) spec.exposure = opt("--exposure");
			if (opt("--description")) spec.description = opt("--description");
			const f = file(local, env);
			const j = readJson(f);
			j.mcpServers = { ...(j.mcpServers ?? {}), [name]: spec };
			writeJson(f, j);
			out(`${name}: added to ${f} (check it with: ta mcp list)\n`);
			return 0;
		}
		if (verb === "remove") {
			if (!name) throw new Error("which server?");
			const f = file(local, env);
			const j = readJson(f);
			if (!j.mcpServers?.[name]) {
				out(`${name}: not in ${f}\n`);
				return 1;
			}
			delete j.mcpServers[name];
			writeJson(f, j);
			out(`${name}: removed from ${f} (stored sign-in kept)\n`);
			return 0;
		}
		const cwd = process.cwd();
		const specs = loadMcpConfig(agentDir(env), cwd, isTrusted(cwd, env));
		if (verb === "list" || verb === undefined) {
			const hub = new McpHub(specs, env, cwd, new Set(loadUserSettings(env).mcpDisabled ?? []));
			await Promise.race([hub.connectAll(), new Promise((r) => setTimeout(r, 30_000))]);
			const list = hub.list();
			hub.close();
			if (rest.includes("--json")) out(`${JSON.stringify(list, null, 2)}\n`);
			else if (!list.length) out(`no MCP servers (${join(agentDir(env), "mcp.json")})\n`);
			else for (const s of list) out(`${s.state === "connected" ? "●" : s.state === "off" ? "○" : "✗"} ${s.name}  ${s.transport} · ${s.state}${s.tools ? ` · ${s.tools} tools` : ""}${s.error ? `\n    ${s.error}` : ""}\n`);
			return list.some((s) => s.state !== "connected" && s.state !== "off") ? 1 : 0;
		}
		if (verb === "login" || verb === "logout") {
			const s = specs.find((x) => x.name === name);
			if (!s?.url) throw new Error(`${name ?? "?"}: not an HTTP server in mcp.json`);
			if (verb === "logout") {
				out(oauthLogout(s.name, s.url, env) ? `${s.name}: signed out\n` : `${s.name}: no stored sign-in\n`);
				return 0;
			}
			const { createInterface } = await import("node:readline/promises");
			const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
			const timeout = Number(opt("--timeout") ?? 300) * 1000;
			try {
				await Promise.race([
					oauthLogin(s.name, s.url, (s as { oauth?: object }).oauth ?? {}, {
						open: (u) => {
							out(`Sign in to ${s.name}: ${u}\n`);
							const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
							spawn(cmd, process.platform === "win32" ? ["/c", "start", "", u] : [u], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
						},
						paste: rl ? rl.question("Waiting for the browser… or paste the redirected URL: ").then((v) => v.trim() || undefined) : new Promise(() => {}),
					}, env),
					new Promise((_, rej) => setTimeout(() => rej(new Error("sign-in timed out")), timeout)),
				]);
			} finally {
				rl?.close();
			}
			out(`${s.name}: signed in\n`);
			return 0;
		}
		process.stderr.write(USAGE);
		return 2;
	} catch (e) {
		process.stderr.write(`ta mcp: ${(e as Error).message}\n`);
		return 1;
	}
}
