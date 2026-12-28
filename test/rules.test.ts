// Rules files: tim-agent loads what pi loads (AGENTS.override.md, AGENTS.md,
// CLAUDE.md in the agent dir and every directory down to cwd, APPEND_SYSTEM.md)
// plus its own ~/.config/tim-agent/AGENTS.md, and resumed sessions pick up
// rules that are new or changed since the session's prompt was built.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { contextFiles, staleContextFiles, systemPrompt } from "../src/prompt.ts";
import { Runtime } from "../src/run.ts";

function layout() {
	const root = mkdtempSync(join(tmpdir(), "ta-rules-"));
	const agent = join(root, "agent");
	const proj = join(root, "proj");
	const sub = join(proj, "sub");
	mkdirSync(agent, { recursive: true });
	mkdirSync(join(sub, ".pi"), { recursive: true });
	const own = join(root, "own-AGENTS.md");
	return { root, agent, proj, sub, own };
}

test("rules: pi global + own + APPEND_SYSTEM + every directory, pi's precedence", () => {
	const { agent, proj, sub, own } = layout();
	writeFileSync(join(agent, "AGENTS.md"), "PI-GLOBAL");
	writeFileSync(own, "TA-OWN");
	writeFileSync(join(agent, "APPEND_SYSTEM.md"), "APPEND-GLOBAL");
	writeFileSync(join(sub, ".pi", "APPEND_SYSTEM.md"), "APPEND-PROJECT");
	writeFileSync(join(proj, "CLAUDE.md"), "PROJ-CLAUDE");
	writeFileSync(join(sub, "AGENTS.md"), "SUB-AGENTS");
	writeFileSync(join(sub, "AGENTS.override.md"), "SUB-OVERRIDE");
	const texts = contextFiles(sub, agent, { TIM_AGENT_AGENTS_MD: own }).map((f) => f.text);
	// Both global files: pi's no longer replaced by tim-agent's.
	assert.deepEqual(texts.slice(0, 2), ["PI-GLOBAL", "TA-OWN"]);
	// Project APPEND_SYSTEM.md wins over the agent dir's (not combined).
	assert.ok(texts.includes("APPEND-PROJECT") && !texts.includes("APPEND-GLOBAL"));
	// Parent dir's CLAUDE.md; in sub, AGENTS.override.md replaces AGENTS.md.
	assert.ok(texts.includes("PROJ-CLAUDE"));
	assert.ok(texts.includes("SUB-OVERRIDE") && !texts.includes("SUB-AGENTS"));
	// Root-to-cwd order: parent before child.
	assert.ok(texts.indexOf("PROJ-CLAUDE") < texts.indexOf("SUB-OVERRIDE"));
});

test("rules: the same file is loaded once (agent dir inside cwd chain, empty files skipped)", () => {
	const { agent, own } = layout();
	writeFileSync(join(agent, "AGENTS.md"), "ONCE");
	writeFileSync(own, "  \n");
	const files = contextFiles(agent, agent, { TIM_AGENT_AGENTS_MD: own });
	assert.deepEqual(files.map((f) => f.text), ["ONCE"]);
});

test("rules: staleContextFiles finds new and edited files only", () => {
	const files = [
		{ path: "/a", text: "rule A\nline two" },
		{ path: "/b", text: "rule B" },
	];
	const prompt = systemPrompt("/x", [{ path: "/a", text: "rule A\n  line two" }]);
	assert.deepEqual(staleContextFiles(files, prompt).map((f) => f.path), ["/b"]);
	assert.equal(staleContextFiles(files, systemPrompt("/x", files)).length, 0);
});

test("rules: a resumed session gets new rules once, persisted as a system update", () => {
	const { agent, proj, own } = layout();
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "x", models: [{ id: "small", contextWindow: 10000 }] } } }));
	const env = { ...process.env, TIM_AGENT_PI_DIR: agent, TIM_AGENT_HINDSIGHT: "0", TIM_AGENT_PLUGINS: "", TIM_AGENT_AGENTS_MD: own };
	writeFileSync(join(agent, "AGENTS.md"), "RULE-ONE");
	const first = new Runtime({ cwd: proj, model: "small", env });
	(first as unknown as { persist(): void }).persist(); // write the system prompt, as a first turn would
	const id = first.session.id;
	assert.match(first.agent.state.systemPrompt, /RULE-ONE/);

	// Rules change after the session started.
	writeFileSync(join(agent, "AGENTS.md"), "RULE-ONE-EDITED");
	writeFileSync(own, "RULE-TWO");
	process.removeAllListeners("exit"); // release the session lock held by `first`
	const lockFile = `${first.session.path}.lock`;
	try {
		writeFileSync(lockFile, "");
	} catch {}
	const resumed = new Runtime({ cwd: proj, session: id, env });
	const prompt = getCurrentSystemPrompt(resumed.agent.state.messages as never);
	assert.match(prompt, /RULE-ONE-EDITED/);
	assert.match(prompt, /RULE-TWO/);
	(resumed as unknown as { persist(): void }).persist();
	const updates = readFileSync(resumed.session.path, "utf8").split("\n").filter((l) => l.includes("tim_agent_rules"));
	assert.equal(updates.length, 1, "rules update written once");

	// Resuming again with unchanged rules adds nothing.
	writeFileSync(lockFile, "");
	const again = new Runtime({ cwd: proj, session: id, env });
	(again as unknown as { persist(): void }).persist();
	assert.equal(readFileSync(again.session.path, "utf8").split("\n").filter((l) => l.includes("tim_agent_rules")).length, 1);
});
