#!/usr/bin/env python3
"""TUI smoke test: real tim-agent CLI in a pty (shebang launch), fullscreen UI, slash commands,
one model reply, /quit. Usage: smoke.py [cli path]. Needs pyte (bench venv) and LiteLLM."""
import os, pty, time, select, sys, re
import pyte
CLI = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/tim-agent/dist/cli.js")
env = {k: v for k, v in os.environ.items() if not k.startswith(("HERDR", "TSM"))}
env.update(TERM="xterm-256color", COLORTERM="truecolor", TIM_AGENT_HINDSIGHT="0", TIM_AGENT_UPDATE_CHECK="0", TIM_AGENT_PLUGINS="")
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(CLI, [CLI, "--no-session", "-m", "main", "-t", "off"], env)
scr = pyte.Screen(120, 36); st = pyte.ByteStream(scr)
import fcntl, termios, struct; fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 1200, 720))
def pump(t):
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: d = os.read(fd, 65536)
            except OSError: return
            if b"\x1b[?u" in d: os.write(fd, b"\x1b[?7u")
            st.feed(d)
txt = lambda: "\n".join(scr.display)
def wait(rx, t):
    end = time.time() + t
    while time.time() < end:
        pump(0.3)
        if re.search(rx, txt()): return True
    return False
def typ(s):
    for ch in s: os.write(fd, ch.encode()); time.sleep(0.004)
results = []
def check(name, cmd, rx, t=20):
    if cmd is not None:
        typ(cmd); pump(0.4); os.write(fd, b"\r"); pump(0.6)
        if cmd.startswith("/") and not re.search(rx, txt()): os.write(fd, b"\r")
    ok = wait(rx, t); results.append(ok); print(("PASS " if ok else "FAIL ") + name)
    if not ok: print(txt()[-1200:])
pump(5)
check("starts (footer)", None, r"main", 15)
check("/hotkeys", "/hotkeys", r"cycle thinking", 15)
check("/name", "/name", r"name: \(none\)", 15)
check("model reply", "Reply with exactly one word: kiwi", r"(?m)^\s*kiwi\s*$", 90)
check("/session", "/session", r"session", 15)
typ("/quit"); pump(0.4); os.write(fd, b"\r")
ok = False
for _ in range(30):
    pump(0.2)
    try:
        p, status = os.waitpid(pid, os.WNOHANG)
        if p == pid: ok = True; break
    except ChildProcessError: ok = True; break
    if _ == 5: os.write(fd, b"\r")
results.append(ok); print(("PASS " if ok else "FAIL ") + "/quit exits")
if not ok: os.kill(pid, 9)
print(f"{sum(results)}/{len(results)} passed"); sys.exit(0 if all(results) else 1)
