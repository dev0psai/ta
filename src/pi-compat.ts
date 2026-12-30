// Value imports from "@earendil-works/pi-coding-agent" (and the older @mariozechner name) that
// extensions use. ta maps those specifiers to this file (see pi-ext.ts): most extensions only
// import types from the package, and the one value a custom editor needs is CustomEditor.
import { Editor } from "@earendil-works/pi-tui";

/**
 * pi's CustomEditor: an Editor that dispatches app keybindings to handlers a plugin registered
 * with onAction(). ta's TUI checks those handlers before its own actions, so an editor can
 * override a key (for example app.model.cycleForward in vim mode).
 */
export class CustomEditor extends Editor {
	keybindings: { matches(data: string, action: string): boolean };
	actionHandlers = new Map<string, () => void>();
	onPasteImage: (() => void) | undefined;
	onEscape: (() => void) | undefined;
	onCtrlD: (() => void) | undefined;
	onExtensionShortcut: ((data: string) => boolean | undefined) | undefined;
	workingStatusIndicator: unknown;

	constructor(tui: never, theme: never, keybindings: { matches(data: string, action: string): boolean }, options?: Record<string, unknown>) {
		super(tui, theme, options as never);
		this.keybindings = keybindings;
	}

	onAction(action: string, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	setWorkingStatusIndicator(indicator: unknown): void {
		this.workingStatusIndicator = indicator;
	}

	override handleInput(data: string): void {
		if (this.onExtensionShortcut?.(data)) return;
		for (const [action, handler] of this.actionHandlers) {
			if (this.keybindings?.matches?.(data, action)) {
				handler();
				return;
			}
		}
		super.handleInput(data);
	}
}

export default {};
