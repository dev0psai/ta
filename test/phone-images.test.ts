// Photos sent from the phone over the tsm channel: a real ta in a terminal, a stand-in tsm and model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type ServerResponse } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PHONE_MAX_IMAGE_CHARS, phoneImages } from "../src/attach.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const img = (data = PNG, mimeType = "image/png") => ({ type: "image", data, mimeType });

test("phoneImages: type from the bytes, count, size and kind checked", () => {
	assert.deepEqual(phoneImages(undefined), []);
	assert.deepEqual(phoneImages([img(PNG, "image/jpeg")]), [img()]);
	assert.throws(() => phoneImages("x"), /must be a list/);
	assert.throws(() => phoneImages([1, 2, 3, 4, 5].map(() => img())), /at most 4/);
	assert.throws(() => phoneImages([{ type: "image" }]), /no data/);
	assert.throws(() => phoneImages([img(Buffer.from("not a picture").toString("base64"))]), /JPEG, PNG or WebP/);
	assert.throws(() => phoneImages([img("A".repeat(PHONE_MAX_IMAGE_CHARS + 4))]), /too big/);
});

const hasPython = spawnSync("python3", ["-c", "import pty"]).status === 0;
test("photos from the phone reach the model, the screen and the session file: prompt, photo only, steer", { skip: process.platform === "win32" || !hasPython, timeout: 90_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "ta-photo-")), sock = join(dir, "s.sock"), agent = join(dir, "agent"), work = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(work);
	// The model: records each request; the one that says "slow" waits until released.
	const reqs: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
	let release: (() => void) | undefined;
	const answer = (res: ServerResponse) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "eye", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
		chunk({ role: "assistant", content: "seen" }, null);
		chunk({}, "stop");
		res.end("data: [DONE]\n\n");
	};
	const http = createHttp((req, res) => {
		let b = "";
		req.on("data", (d) => (b += d));
		req.on("end", () => {
			if (req.method !== "POST") return void res.end("{}");
			const r = JSON.parse(b);
			reqs.push(r);
			if (JSON.stringify(r.messages.at(-1)).includes("slow")) release = () => answer(res);
			else answer(res);
		});
	});
	await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
	const port = (http.address() as { port: number }).port;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { litellm: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "x", api: "openai-completions", models: [{ id: "eye", contextWindow: 100000, input: ["text", "image"] }] } } }));
	// tsm.
	const got: Array<Record<string, any>> = [];
	let conn: Socket | undefined;
	const tsm = createServer((c) => {
		let buf = "";
		c.on("error", () => {});
		c.on("data", (d) => {
			buf += d.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const m = JSON.parse(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
				if (m.method === "tsm.agent.attach") {
					conn = c;
					c.write(`${JSON.stringify({ id: m.id, result: {} })}\n`);
				} else if (m.method) c.write(`${JSON.stringify({ id: m.id, result: {} })}\n`);
				else got.push(m);
			}
		});
	});
	await new Promise<void>((r) => tsm.listen(sock, r));
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, TERM: "xterm-256color", TA_AGENT_DIR: agent, TA_CONFIG_DIR: join(dir, "config"), TA_MODEL: "eye", TA_HINDSIGHT: "0", TA_PLUGINS: "", TA_UPDATE_CHECK: "0", TSM: sock, TSM_PANE: "p1", OSC7577_TOKEN: "tok" };
	for (const k of ["HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_ENV", "TA_PROVIDER", "TA_HOME_PROVIDER"]) delete env[k];
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const py = "import pty,sys,os,fcntl,termios,struct\npid,fd=pty.fork()\nif pid==0: os.execvp(sys.argv[1],sys.argv[1:])\nfcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',50,160,0,0))\nwhile True:\n  try: d=os.read(fd,65536)\n  except OSError: break\n  if not d: break\n  os.write(1,d)";
	const ta = spawn("python3", ["-c", py, process.execPath, "--no-warnings", cli, "--model", "eye"], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
	let screen = "";
	ta.stdout.on("data", (d) => (screen += d));
	ta.stderr.on("data", (d) => (screen += d));
	const until = async (f: () => unknown, what: string) => {
		for (let i = 0; i < 400; i++) {
			if (f()) return;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.fail(`${what}\n${screen.slice(-1500)}`);
	};
	let n = 0;
	const command = async (command: object) => {
		const id = `c${++n}`;
		conn?.write(`${JSON.stringify({ type: "command", id, command })}\n`);
		await until(() => got.some((m) => m.id === id), `answer to ${id}`);
		return got.find((m) => m.id === id)!;
	};
	const ends = () => got.filter((m) => m.event?.type === "agent_end").length;
	const pictures = (r: (typeof reqs)[number] | undefined) => JSON.stringify(r?.messages ?? []).split(PNG).length - 1;
	try {
		await until(() => got.some((m) => m.type === "hello"), "hello");
		assert.equal(got.find((m) => m.type === "hello")!.images, true, "tsm is told that photos work");
		// Right after the hello ta may still answer "not ready".
		let first = await command({ type: "prompt", message: "what is this", images: [img()] });
		for (let i = 0; i < 50 && first.error === "not ready"; i++) {
			await new Promise((r) => setTimeout(r, 200));
			first = await command({ type: "prompt", message: "what is this", images: [img()] });
		}
		assert.equal(first.ok, true, first.error);
		await until(() => ends() === 1, "first run ends");
		assert.equal(pictures(reqs.at(-1)), 1);
		await until(() => screen.includes("(1 image attached, from the phone)"), "shown on the screen");
		// A photo without text.
		assert.equal((await command({ type: "prompt", message: "", images: [img(), img()] })).ok, true);
		await until(() => ends() === 2, "second run ends");
		assert.equal(pictures(reqs.at(-1)), 3);
		// While a run is going: the photo goes with the next request of that run.
		assert.equal((await command({ type: "prompt", message: "slow" })).ok, true);
		await until(() => release, "the slow request");
		assert.equal((await command({ type: "steer", message: "", images: [img()] })).ok, true);
		release!();
		await until(() => ends() === 3, "third run ends");
		assert.equal(pictures(reqs.at(-1)), 4);
		// Refused with a reason; text with a photo is never a command.
		assert.match((await command({ type: "prompt", message: "" })).error, /message required/);
		assert.match((await command({ type: "prompt", message: "x", images: [img("AAAA")] })).error, /JPEG, PNG or WebP/);
		assert.equal((await command({ type: "prompt", message: "/new", images: [img()] })).ok, true);
		await until(() => ends() === 4, "fourth run ends");
		assert.equal(pictures(reqs.at(-1)), 5);
		// images.blockImages: refused with the reason, nothing reaches the model; text still works.
		const before = reqs.length;
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ images: { blockImages: true } }));
		for (const message of ["", "look"]) {
			const r = await command({ type: "prompt", message, images: [img()] });
			assert.equal(r.ok, false);
			assert.match(r.error, /images are turned off.*blockImages/);
		}
		assert.equal(reqs.length, before);
		assert.equal((await command({ type: "prompt", message: "text only" })).ok, true);
		await until(() => ends() === 5, "fifth run ends");
		const files = readdirSync(join(agent, "sessions"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
		assert.equal(files.length, 1);
		assert.equal(readFileSync(join(agent, "sessions", files[0]!), "utf8").split(PNG).length - 1, 5, "kept in the session file");
	} finally {
		ta.kill();
		conn?.destroy();
		tsm.close();
		http.closeAllConnections();
		http.close();
	}
});
