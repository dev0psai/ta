// pi's HTTP client settings: httpProxy (as HTTP_PROXY/HTTPS_PROXY) and
// httpIdleTimeoutMs (undici header/body timeouts, default 5 min, 0 = none).
// undici is loaded only when needed: Node's own fetch already uses 5-minute
// timeouts and no proxy, so the common case costs nothing at startup.

import { piSettings } from "./config.ts";

const DEFAULT_MS = 300_000;

export function idleTimeoutMs(v: unknown): number | undefined {
	if (typeof v === "string") {
		const t = v.trim().toLowerCase();
		if (t === "disabled") return 0;
		return t ? idleTimeoutMs(Number(t)) : undefined;
	}
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

export async function configureHttp(env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const s = piSettings(env);
	const proxy = typeof s.httpProxy === "string" ? s.httpProxy.trim() : "";
	if (proxy) {
		env.HTTP_PROXY ??= proxy;
		env.HTTPS_PROXY ??= proxy;
	}
	const ms = idleTimeoutMs(s.httpIdleTimeoutMs) ?? DEFAULT_MS;
	const proxied = !!(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy);
	if (!proxied && ms === DEFAULT_MS) return;
	const undici = await import("undici");
	const t = ms === 0 ? 0 : ms;
	undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({ allowH2: false, proxyTunnel: true, bodyTimeout: t, headersTimeout: t, connect: { autoSelectFamilyAttemptTimeout: 2000 } } as never));
	// Same undici for fetch and the dispatcher (pi: Node's bundled fetch may not decompress through npm undici).
	(undici as unknown as { install?: () => void }).install?.();
}
