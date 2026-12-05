/**
 * Edit > Copy, Cut, Paste and Select All carried out on one window's text field through accessibility, the way the app
 * would run them but without that window being key: AppKit sends the menu commands and their Command chords to the key
 * window, which with several agents in one app is usually another agent's window.
 */
export type EditCommand = "Copy" | "Cut" | "Paste" | "Select All";

export interface TextRange {
	readonly location: number;
	readonly length: number;
}

/** A native text field's AXValue, AXSelectedTextRange and AXSelectedText; a setter is false when the app refused it. */
export interface WindowTextField {
	value(): string;
	selectedRange(): TextRange | undefined;
	selectedText(): string | undefined;
	setSelectedText(text: string): boolean;
	setSelectedRange(range: TextRange): boolean;
}

export interface TextClipboard {
	read(): string | undefined;
	write(text: string): void;
}

/** What ran, on which window, how many UTF-16 characters it moved, and the field's selection read back afterwards. */
export interface WindowEditReport {
	readonly command: EditCommand;
	readonly windowId: number;
	readonly characters: number;
	readonly selection: TextRange | undefined;
}

const EDIT_COMMANDS: readonly EditCommand[] = ["Copy", "Cut", "Paste", "Select All"];
const CHORD_COMMANDS: Readonly<Record<string, EditCommand>> = { c: "Copy", x: "Cut", v: "Paste", a: "Select All" };
const COMMAND_MODIFIERS: ReadonlySet<string> = new Set(["cmd", "command", "meta", "super"]);

export function editCommandForMenuPath(path: readonly string[]): EditCommand | undefined {
	return path.length === 2 && path[0] === "Edit" ? EDIT_COMMANDS.find((command) => command === path[1]) : undefined;
}

/** The Edit command a plain Command chord (no Shift, Option or Control) stands for. */
export function editCommandForChord(key: string, modifiers: readonly string[]): EditCommand | undefined {
	const plainCommand =
		modifiers.length === 1 && COMMAND_MODIFIERS.has(modifiers[0]?.trim().toLowerCase() ?? "") && key.length === 1;
	return plainCommand ? CHORD_COMMANDS[key.toLowerCase()] : undefined;
}

/** Run `command` on `field`, verified by reading the pasteboard or the field back; throws, saying why, when it did not take. */
export function runWindowEditCommand(
	command: EditCommand,
	windowId: number,
	field: WindowTextField,
	clipboard: TextClipboard,
): WindowEditReport {
	const refuse = (reason: string): Error => new Error(`Edit > ${command} in window ${windowId}: ${reason}`);
	const report = (characters: number): WindowEditReport => ({
		command,
		windowId,
		characters,
		selection: field.selectedRange(),
	});
	switch (command) {
		case "Copy":
		case "Cut": {
			const text = field.selectedText();
			if (text === undefined || text.length === 0) {
				throw refuse("nothing is selected in its text field; select the text first (select_text)");
			}
			clipboard.write(text);
			if (clipboard.read() !== text) {
				throw refuse("the pasteboard did not read back the copied text");
			}
			if (command === "Cut" && (!field.setSelectedText("") || field.selectedText() !== "")) {
				throw refuse("the selection was copied but not removed: the field did not accept the change");
			}
			return report(text.length);
		}
		case "Paste": {
			const text = clipboard.read();
			if (text === undefined || text.length === 0) {
				throw refuse("the pasteboard holds no plain text to paste");
			}
			const before = field.value();
			const range = field.selectedRange() ?? { location: before.length, length: 0 };
			const expected = before.slice(0, range.location) + text + before.slice(range.location + range.length);
			if (!field.setSelectedText(text) || field.value() !== expected) {
				throw refuse("the field did not take the pasted text");
			}
			return report(text.length);
		}
		case "Select All": {
			const length = field.value().length;
			const selected = field.setSelectedRange({ location: 0, length }) ? field.selectedRange() : undefined;
			if (selected?.location !== 0 || selected.length !== length) {
				throw refuse("Select All did not take: the field kept another selection");
			}
			return report(length);
		}
	}
}
