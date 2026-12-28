import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadThemeJson, Theme } from "../src/theme.ts";

const rgb = (ansi: string) => ansi.match(/38;2;(\d+);(\d+);(\d+)/)?.slice(1).join(",");

test("builtin dark theme matches pi 1.9.1 token colours (truecolor)", () => {
	const t = new Theme({ colors: {} }, "dark", "builtin", "truecolor");
	assert.equal(rgb(t.fg("success", "x")), "104,183,141");
	assert.equal(rgb(t.fg("warning", "x")), "205,154,34");
	assert.equal(rgb(t.fg("accent", "x")), "167,152,215");
	assert.equal(rgb(t.fg("mdHeading", "x")), "205,154,34");
	assert.match(t.bg("userMessageBg", "x"), /48;2;33;59;73/);
});

test("custom theme from ~/.pi/agent/themes, selected by settings.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-theme-"));
	mkdirSync(join(dir, "themes"));
	writeFileSync(join(dir, "themes", "mine.json"), JSON.stringify({ vars: { hot: "#ff0000" }, colors: { accent: "hot" } }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "mine" }));
	const j = loadThemeJson(dir, { TIM_AGENT_THEME: "pi" });
	assert.equal(j.name, "mine");
	const t = new Theme(j.json, j.name, j.source, "truecolor");
	assert.equal(rgb(t.fg("accent", "x")), "255,0,0");
	assert.equal(rgb(t.fg("success", "x")), "104,183,141"); // missing token: pi dark value
});

test("default is ta's own theme, not pi's", () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-theme-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
	const j = loadThemeJson(dir, {});
	assert.equal(j.name, "tim");
	const t = new Theme(j.json, j.name, j.source, "truecolor");
	assert.equal(rgb(t.fg("accent", "x")), "47,200,180");
	assert.equal(t.bg("toolPendingBg", "x"), "\x1b[49mx\x1b[49m"); // no filled tool boxes
});

test("TIM_AGENT_THEME=pi follows pi settings; auto picks dark without COLORFGBG", () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-theme-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark/light" }));
	assert.equal(loadThemeJson(dir, { TIM_AGENT_THEME: "pi" }).name, "dark");
	assert.equal(loadThemeJson(dir, { TIM_AGENT_THEME: "nope" }).source, "builtin");
});

test("256-colour terminals get indexed colours", () => {
	const t = new Theme({ colors: {} }, "dark", "builtin", "256color");
	assert.match(t.fg("accent", "x"), /38;5;\d+/);
});
