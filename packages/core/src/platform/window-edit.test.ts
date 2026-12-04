import { describe, expect, it } from "bun:test";
import {
	type TextRange,
	type WindowTextField,
	editCommandForChord,
	editCommandForMenuPath,
	runWindowEditCommand,
} from "./window-edit.js";

const WINDOW = 7505;

/** A native text field as accessibility shows it: writing AXSelectedText replaces the selection and puts the caret after it. */
function textField(initial: string, selection: TextRange, options: { readonly accepts?: boolean } = {}) {
	const state = { value: initial, selection };
	const field: WindowTextField = {
		value: () => state.value,
		selectedRange: () => state.selection,
		selectedText: () =>
			state.value.slice(state.selection.location, state.selection.location + state.selection.length),
		setSelectedText: (text) => {
			if (options.accepts === false) return true;
			const { location, length } = state.selection;
			state.value = state.value.slice(0, location) + text + state.value.slice(location + length);
			state.selection = { location: location + text.length, length: 0 };
			return true;
		},
		setSelectedRange: (range) => {
			if (options.accepts === false) return true;
			state.selection = range;
			return true;
		},
	};
	return { field, state };
}

function pasteboard(initial?: string, options: { readonly sticks?: boolean } = {}) {
	const state = { text: initial };
	return {
		state,
		clipboard: {
			read: () => state.text,
			write: (text: string) => {
				if (options.sticks !== false) state.text = text;
			},
		},
	};
}

describe("#given the bound window's text field and the system pasteboard", () => {
	it("#when Copy runs #then the selection is on the pasteboard and the read-back is reported", () => {
		const { field } = textField("hello world", { location: 6, length: 5 });
		const { clipboard, state } = pasteboard("old");

		const report = runWindowEditCommand("Copy", WINDOW, field, clipboard);

		expect(state.text).toBe("world");
		expect(report).toEqual({
			command: "Copy",
			windowId: WINDOW,
			characters: 5,
			selection: { location: 6, length: 5 },
		});
	});

	it("#when the pasteboard does not read back what Copy wrote #then Copy fails instead of reporting success", () => {
		const { field } = textField("hello world", { location: 6, length: 5 });
		const { clipboard } = pasteboard("old", { sticks: false });

		expect(() => runWindowEditCommand("Copy", WINDOW, field, clipboard)).toThrow("pasteboard");
	});

	it("#when nothing is selected #then Copy and Cut are refused and the pasteboard is left alone", () => {
		const { field } = textField("hello world", { location: 3, length: 0 });
		const { clipboard, state } = pasteboard("old");

		expect(() => runWindowEditCommand("Copy", WINDOW, field, clipboard)).toThrow("nothing is selected");
		expect(() => runWindowEditCommand("Cut", WINDOW, field, clipboard)).toThrow("nothing is selected");
		expect(state.text).toBe("old");
	});

	it("#when Cut runs #then the selection is on the pasteboard and gone from the field", () => {
		const { field, state: text } = textField("hello world", { location: 5, length: 6 });
		const { clipboard, state } = pasteboard();

		const report = runWindowEditCommand("Cut", WINDOW, field, clipboard);

		expect(state.text).toBe(" world");
		expect(text.value).toBe("hello");
		expect(report.selection).toEqual({ location: 5, length: 0 });
	});

	it("#when the field ignores the Cut's removal #then Cut fails and says the text was only copied", () => {
		const { field } = textField("hello world", { location: 5, length: 6 }, { accepts: false });
		const { clipboard } = pasteboard();

		expect(() => runWindowEditCommand("Cut", WINDOW, field, clipboard)).toThrow("copied but not removed");
	});

	it("#when Paste runs #then the pasteboard text replaces the selection", () => {
		const { field, state: text } = textField("hello world", { location: 0, length: 5 });
		const { clipboard } = pasteboard("goodbye");

		const report = runWindowEditCommand("Paste", WINDOW, field, clipboard);

		expect(text.value).toBe("goodbye world");
		expect(report).toEqual({
			command: "Paste",
			windowId: WINDOW,
			characters: 7,
			selection: { location: 7, length: 0 },
		});
	});

	it("#when the field does not take the pasted text #then Paste fails", () => {
		const { field } = textField("hello world", { location: 0, length: 5 }, { accepts: false });
		const { clipboard } = pasteboard("goodbye");

		expect(() => runWindowEditCommand("Paste", WINDOW, field, clipboard)).toThrow("did not take");
	});

	it("#when the pasteboard holds no plain text #then Paste is refused", () => {
		const { field } = textField("hello", { location: 0, length: 0 });
		const { clipboard } = pasteboard(undefined);

		expect(() => runWindowEditCommand("Paste", WINDOW, field, clipboard)).toThrow("no plain text");
	});

	it("#when Select All runs #then the whole value is selected, read back from the field", () => {
		const { field } = textField("héllo 🌍", { location: 2, length: 0 });
		const { clipboard } = pasteboard();

		const report = runWindowEditCommand("Select All", WINDOW, field, clipboard);

		expect(report.selection).toEqual({ location: 0, length: "héllo 🌍".length });
	});

	it("#when the field keeps its old selection after Select All #then Select All fails", () => {
		const { field } = textField("hello", { location: 2, length: 0 }, { accepts: false });
		const { clipboard } = pasteboard();

		expect(() => runWindowEditCommand("Select All", WINDOW, field, clipboard)).toThrow("Select All");
	});
});

describe("#given menu paths and key chords #when they are matched to Edit commands", () => {
	it("#then only Edit's Copy, Cut, Paste and Select All and their plain Command chords match", () => {
		expect(editCommandForMenuPath(["Edit", "Copy"])).toBe("Copy");
		expect(editCommandForMenuPath(["Edit", "Select All"])).toBe("Select All");
		expect(editCommandForMenuPath(["File", "Copy"])).toBeUndefined();
		expect(editCommandForMenuPath(["Edit", "Paste and Match Style"])).toBeUndefined();
		expect(editCommandForChord("c", ["cmd"])).toBe("Copy");
		expect(editCommandForChord("X", ["command"])).toBe("Cut");
		expect(editCommandForChord("v", ["Cmd"])).toBe("Paste");
		expect(editCommandForChord("a", ["meta"])).toBe("Select All");
		expect(editCommandForChord("v", ["cmd", "shift"])).toBeUndefined();
		expect(editCommandForChord("c", [])).toBeUndefined();
	});
});
