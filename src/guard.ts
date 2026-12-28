// Risk gate for bash. Freehand has none; pi asks through dialogs. We match a
// short list of destructive patterns and ask (interactive) or refuse (headless
// unless --yes). Not a sandbox: it catches accidents, not a determined model.

export interface Risk {
	reason: string;
}

const RULES: Array<[RegExp, string]> = [
	[/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME|\*|\.\.?)(\s|$|\/)/, "recursive delete of a broad path"],
	[/\bgit\s+push\b[^|;&]*\s(--force|-f)(\s|$)|\bgit\s+push\b[^|;&]*--force-with-lease/, "force push"],
	[/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*[fdx])/, "discards uncommitted work"],
	[/\b(mkfs|dd\s+if=|diskutil\s+(erase|partition)|fdisk|parted)\b/, "disk-level write"],
	[/\b(shutdown|reboot|halt|poweroff)\b/, "power state change"],
	[/\bsudo\b/, "runs as root"],
	[/\b(launchctl\s+(unload|bootout|remove)|systemctl\s+(stop|disable|mask|restart))\b/, "stops a system service"],
	[/\bkill(all)?\s+(-9\s+)?(-1|1)\b|\bpkill\s+-9\b/, "kills processes broadly"],
	[/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z)?sh\b/, "pipes a download into a shell"],
	[/\bchmod\s+(-R\s+)?(777|a\+w)\b/, "makes files world-writable"],
	[/>\s*\/(etc|usr|bin|sbin|System)\//, "writes into a system directory"],
	[/\b(DROP\s+(TABLE|DATABASE)|TRUNCATE\s+TABLE)\b/i, "destructive SQL"],
];

export function assess(command: string): Risk | undefined {
	for (const [re, reason] of RULES) if (re.test(command)) return { reason };
	return undefined;
}
