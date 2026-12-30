// Reading JSON files people and other tools write: a UTF-8 BOM is common on Windows (Notepad,
// PowerShell 5, some editors) and JSON.parse rejects it with "Unexpected token '﻿'". Every
// config file ta reads goes through here so a BOM is notation, not a parse error.
export function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** JSON.parse of a file's text, with a leading BOM removed (generic: the caller knows the shape). */
export function parseJson<T = unknown>(text: string): T {
	return JSON.parse(stripBom(text)) as T;
}
