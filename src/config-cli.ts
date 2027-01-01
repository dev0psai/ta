// ta config: choose which extensions (plugins) load. The list is kept in plugins.json.

import { agentDir } from "./config.ts";
import { availablePlugins, pluginSpecs, savePluginSpecs } from "./pi-ext.ts";

const norm = (s: string) => s.replace(/@[^@/]+$/, "");

export async function configCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
	const [verb, ...names] = argv;
	const specs = pluginSpecs(env, !!verb && verb !== "list");
	const all = [...new Set([...availablePlugins(agentDir(env)), ...specs.map(norm)])].sort();
	if ((verb === "on" || verb === "off" || verb === "enable" || verb === "disable") && names.length) {
		const on = verb === "on" || verb === "enable";
		let next = specs;
		for (const n of names) next = on ? [...next.filter((s) => norm(s) !== norm(n)), n] : next.filter((s) => norm(s) !== norm(n));
		const file = savePluginSpecs(next, env);
		process.stdout.write(`${on ? "enabled" : "disabled"} ${names.join(", ")} in ${file} (next session)\n`);
		return 0;
	}
	if (verb && verb !== "list") {
		process.stderr.write("usage: ta config [list] | on|off <extension...>\n");
		return 2;
	}
	// Interactive picker on a terminal (pi config), a plain list otherwise.
	if (process.stdin.isTTY && process.stdout.isTTY && verb !== "list") {
		const chosen = new Set(specs.map(norm));
		const { emitKeypressEvents } = await import("node:readline");
		emitKeypressEvents(process.stdin);
		process.stdin.setRawMode(true);
		let i = 0;
		const draw = () => {
			process.stdout.write(`\x1b[2J\x1b[H Extensions (Space toggles, Enter saves, Esc cancels)\n\n`);
			all.forEach((a, k) => process.stdout.write(`${k === i ? "❯" : " "} ${chosen.has(a) ? "●" : "○"} ${a}\n`));
		};
		draw();
		const saved = await new Promise<boolean>((done) => {
			process.stdin.on("keypress", (_s, key: { name?: string; ctrl?: boolean }) => {
				if (key.name === "up") i = (i + all.length - 1) % all.length;
				else if (key.name === "down") i = (i + 1) % all.length;
				else if (key.name === "space") chosen.has(all[i]) ? chosen.delete(all[i]) : chosen.add(all[i]);
				else if (key.name === "return") return done(true);
				else if (key.name === "escape" || (key.ctrl && key.name === "c")) return done(false);
				draw();
			});
		});
		process.stdin.setRawMode(false);
		process.stdin.pause();
		if (!saved) {
			process.stdout.write("unchanged\n");
			return 0;
		}
		// Keep version pins of entries that stay on.
		const next = [...specs.filter((s) => chosen.has(norm(s))), ...[...chosen].filter((c) => !specs.some((s) => norm(s) === c))];
		process.stdout.write(`saved ${savePluginSpecs(next, env)} (next session)\n`);
		return 0;
	}
	const on = new Set(specs.map(norm));
	for (const a of all) process.stdout.write(`${on.has(a) ? "●" : "○"} ${a}\n`);
	return 0;
}
