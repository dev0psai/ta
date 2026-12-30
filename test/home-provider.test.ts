// The home provider: bare aliases belong to it (default litellm). TA_HOME_PROVIDER or settings
// "homeProvider" changes it; unknown names fall back to litellm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogRefs, homeProvider, loadCatalog, parseRef, refOf, setHomeProvider } from "../src/config.ts";

function catalogFile() {
	const dir = mkdtempSync(join(tmpdir(), "ta-home-"));
	const file = join(dir, "models.json");
	const prov = (name: string) => ({ name, baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "x", models: [{ id: "main" }, { id: "fast" }] });
	writeFileSync(file, JSON.stringify({ providers: { litellm: prov("litellm"), bifrost: prov("bifrost") } }));
	const cfg = join(dir, "cfg");
	mkdirSync(cfg, { recursive: true });
	writeFileSync(join(dir, "empty.json"), "{}");
	return { dir, file, cfg };
}

function envFor(cfg: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return { TA_CONFIG_DIR: cfg, ...extra } as NodeJS.ProcessEnv;
}

test("default: litellm is home (main = litellm/main); other providers keep provider/model", () => {
	const { file, cfg } = catalogFile();
	try {
		const cat = loadCatalog(file, envFor(cfg));
		assert.equal(homeProvider(), "litellm");
		assert.equal(refOf("litellm", "main"), "main");
		assert.equal(refOf("bifrost", "main"), "bifrost/main");
		assert.deepEqual(parseRef(cat, "main"), { provider: "litellm", id: "main" });
		assert.equal(catalogRefs(cat)[0], "main");
	} finally {
		setHomeProvider(undefined);
	}
});

test("TA_HOME_PROVIDER=bifrost moves the bare alias to bifrost", () => {
	const { file, cfg } = catalogFile();
	try {
		const cat = loadCatalog(file, envFor(cfg, { TA_HOME_PROVIDER: "bifrost" }));
		assert.equal(homeProvider(), "bifrost");
		assert.equal(refOf("bifrost", "main"), "main");
		assert.equal(refOf("litellm", "main"), "litellm/main");
		assert.deepEqual(parseRef(cat, "main"), { provider: "bifrost", id: "main" });
		assert.equal(catalogRefs(cat)[0], "main");
		assert.ok(catalogRefs(cat).includes("litellm/main"));
	} finally {
		setHomeProvider(undefined);
	}
});

test("settings homeProvider works; TA_HOME_PROVIDER wins; unknown names fall back to litellm", () => {
	const { cfg, file } = catalogFile();
	try {
		writeFileSync(join(cfg, "settings.json"), JSON.stringify({ homeProvider: "bifrost" }));
		loadCatalog(file, envFor(cfg));
		assert.equal(homeProvider(), "bifrost");
		loadCatalog(file, envFor(cfg, { TA_HOME_PROVIDER: "litellm" }));
		assert.equal(homeProvider(), "litellm", "env wins over settings");
		loadCatalog(file, envFor(cfg, { TA_HOME_PROVIDER: "no-such-provider" }));
		assert.equal(homeProvider(), "litellm", "unknown falls back");
	} finally {
		setHomeProvider(undefined);
	}
});
