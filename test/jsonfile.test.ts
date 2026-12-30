// Config files written on Windows often start with a UTF-8 BOM; that must not be a parse error
// (x670: models.json with a BOM made every ta tab fail with "Unexpected token '﻿'").
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson, stripBom } from "../src/jsonfile.ts";
import { loadCatalog } from "../src/config.ts";
import { loadUserSettings } from "../src/user-settings.ts";

const BOM = "\uFEFF";

test("parseJson: a leading BOM is ignored, the rest is parsed as usual", () => {
	assert.deepEqual(parseJson(`${BOM}{"a":1}`), { a: 1 });
	assert.deepEqual(parseJson('{"a":1}'), { a: 1 });
	assert.equal(stripBom(`${BOM}x`), "x");
	assert.equal(stripBom("x"), "x");
	assert.throws(() => parseJson("{bad}"), SyntaxError);
});

test("models.json with a BOM loads (catalog and settings)", () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-bom-"));
	const models = join(dir, "models.json");
	writeFileSync(models, `${BOM}${JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "x", models: [{ id: "main" }] } } })}`);
	const cfg = join(dir, "cfg");
	mkdirSync(cfg, { recursive: true });
	const cat = loadCatalog(models, { TA_CONFIG_DIR: cfg } as NodeJS.ProcessEnv);
	assert.deepEqual(Object.keys(cat.providers), ["litellm"]);
	// loadUserSettings reads settings.json from the config folder (~/.config/ta, or TA_CONFIG_DIR).
	writeFileSync(join(cfg, "settings.json"), `${BOM}{"theme":"dark","homeProvider":"litellm"}`);
	const env = { TA_CONFIG_DIR: cfg } as NodeJS.ProcessEnv;
	assert.equal(loadUserSettings(env).theme, "dark");
	assert.equal(readFileSync(models, "utf8").charCodeAt(0), 0xfeff, "ta never rewrites the file");
});
