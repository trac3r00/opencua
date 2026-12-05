import { type AXTreeElement, parseKeyChord } from "@opencua/core";
import type { Point } from "@opencua/core";
import { keySequenceEntries } from "./tool-schemas.js";

/**
 * Finder's file list as the accessibility tree shows it: rows (AXRow) holding a cell whose text field or text names the
 * file. Several agents work in Finder at once, and its selection can move between an observation and the next key
 * (an Escape or a click snapped it to another row), so commands that act on the selection check it first.
 */
export const FINDER_BUNDLE_ID = "com.apple.finder";

const NAME_ROLES: ReadonlySet<string> = new Set(["AXTextField", "AXStaticText"]);
const RETURN_RENAMES = "Return (rename)";
const RETURN_KEYS: ReadonlySet<string> = new Set(["return", "enter"]);
const OPEN_KEYS: ReadonlySet<string> = new Set(["o", "down", "arrowdown"]);
const TRASH_KEYS: ReadonlySet<string> = new Set(["delete", "backspace"]);
const COMMAND_MODIFIERS: ReadonlySet<string> = new Set(["cmd", "command", "meta", "super"]);

type Elements = ReadonlyMap<number, AXTreeElement>;

/** The first cell of a list row holds its name; the cells after it show its date, size and kind. */
function nameCell(elements: Elements, row: AXTreeElement): AXTreeElement | undefined {
	return row.children.map((id) => elements.get(id)).find((child) => child?.role === "AXCell");
}

function nameText(elements: Elements, within: AXTreeElement): string | undefined {
	const queue = [...within.children];
	while (queue.length > 0) {
		const child = elements.get(queue.shift() ?? -1);
		if (child === undefined) continue;
		const text = child.value ?? child.label;
		if (NAME_ROLES.has(child.role) && text !== null && text !== "") return text;
		queue.push(...child.children);
	}
	return undefined;
}

function contains(frame: AXTreeElement["frame"], inner: AXTreeElement["frame"]): boolean {
	const x = inner.x + inner.width / 2;
	const y = inner.y + inner.height / 2;
	return x >= frame.x && y >= frame.y && x < frame.x + frame.width && y < frame.y + frame.height;
}

/**
 * The name Finder is editing in place, and the row it belongs to. While a name is edited the row's name cell holds
 * nothing (read live: the next text in the row is its date), and the editor is a text field outside the window's
 * tree, drawn over that row.
 */
function renaming(elements: Elements): { readonly row: AXTreeElement; readonly editor: AXTreeElement } | undefined {
	const children = new Set([...elements.values()].flatMap((element) => element.children));
	for (const editor of elements.values()) {
		if (editor.role !== "AXTextField" || children.has(editor.id)) continue;
		const row = rows(elements).find((candidate) => {
			const cell = nameCell(elements, candidate);
			return cell !== undefined && nameText(elements, cell) === undefined && contains(candidate.frame, editor.frame);
		});
		if (row !== undefined) return { row, editor };
	}
	return undefined;
}

/** The name in Finder's inline rename editor while one is open: what Return would commit. */
export function finderRenameValue(elements: Elements): string | undefined {
	const edit = renaming(elements);
	return edit === undefined ? undefined : (edit.editor.value ?? "");
}

/** The id of Finder's inline rename editor while one is open: a field whose text reaches the file only on Return. */
export function finderRenameEditorId(elements: Elements): number | undefined {
	return renaming(elements)?.editor.id;
}

/**
 * A Finder menu command that ends with a name being edited in place: File > New Folder names the folder it made, File >
 * Rename the selected item.
 */
export function opensFinderNameEditor(path: readonly string[]): boolean {
	return /^(New Folder|Rename)\b/.test(path.at(-1) ?? "");
}

/**
 * The app File > Open With hands the selected documents to, by the name its windows are listed under: Finder notes the
 * default app (or a version) in parentheses after the name. None for an item that asks for an app first (Other...).
 */
export function appOpenedWithMenu(path: readonly string[]): string | undefined {
	const item = path.at(-1) ?? "";
	return path.at(-2) === "Open With" && !/(\u2026|\.\.\.)$/.test(item) ? item.replace(/ \([^)]*\)$/, "") : undefined;
}

/** Return while a name is being edited commits that name: it is no command on the selection. */
export function commitsFinderRename(command: string, elements: Elements): boolean {
	return command === RETURN_RENAMES && renaming(elements) !== undefined;
}

function rowName(elements: Elements, row: AXTreeElement): string | undefined {
	if (row.label !== null && row.label !== "") return row.label;
	const cell = nameCell(elements, row);
	const name = nameText(elements, cell ?? row);
	if (name !== undefined || cell === undefined) return name;
	const edit = renaming(elements);
	return edit?.row.id === row.id && edit.editor.value !== null && edit.editor.value !== ""
		? edit.editor.value
		: undefined;
}

function rows(elements: Elements): AXTreeElement[] {
	return [...elements.values()].filter((element) => element.role === "AXRow");
}

function names(elements: Elements, of: readonly AXTreeElement[]): string[] {
	return of.flatMap((row) => rowName(elements, row) ?? []);
}

export function finderItemNames(elements: Elements): string[] {
	return names(elements, rows(elements));
}

export function selectedFinderItems(elements: Elements): string[] {
	return names(
		elements,
		rows(elements).filter((row) => row.selected === true),
	);
}

function rowOf(elements: Elements, id: number): AXTreeElement | undefined {
	const parentOf = new Map<number, AXTreeElement>();
	for (const element of elements.values()) {
		for (const child of element.children) parentOf.set(child, element);
	}
	let current = elements.get(id);
	while (current !== undefined && current.role !== "AXRow") current = parentOf.get(current.id);
	return current;
}

/** The name of the row that is or holds element `id` (a click on a row's name field targets that row). */
export function finderItemOf(elements: Elements, id: number): string | undefined {
	const row = rowOf(elements, id);
	return row === undefined ? undefined : rowName(elements, row);
}

function rowAt(elements: Elements, point: Point): AXTreeElement | undefined {
	return rows(elements).find(
		({ frame }) =>
			point.x >= frame.x &&
			point.y >= frame.y &&
			point.x < frame.x + frame.width &&
			point.y < frame.y + frame.height,
	);
}

/** The files a drag from `point` carries: the selection when it starts on a selected row, else the row under it. */
export function draggedFinderItems(elements: Elements, point: Point): string[] {
	const under = rowAt(elements, point);
	if (under === undefined) return [];
	return under.selected === true ? selectedFinderItems(elements) : names(elements, [under]);
}

/** The item a drop at `point` lands on: the name of the row there (a folder takes what is dropped on it). */
export function finderDropTarget(elements: Elements, point: Point): string | undefined {
	const under = rowAt(elements, point);
	return under === undefined ? undefined : rowName(elements, under);
}

/** Where a Finder drag starts when it moves files; undefined for an Option drag, which copies them and leaves them listed. */
export function finderDragFrom(drag: {
	readonly from_x: number;
	readonly from_y: number;
	readonly modifiers?: readonly string[] | undefined;
}): Point | undefined {
	const copies = drag.modifiers?.some((modifier) => /^(option|opt|alt)$/i.test(modifier.trim())) === true;
	return copies ? undefined : { x: drag.from_x, y: drag.from_y };
}

/** The Finder command a key sequence runs on the selection (Return renames, Cmd-O opens), if any. */
export function selectionCommandOfKeys(
	keys: string | readonly (string | { readonly key: string })[],
): string | undefined {
	for (const entry of keySequenceEntries(keys)) {
		const key = typeof entry === "string" ? entry : entry.key;
		const chord = chordOf(key);
		if (chord === undefined) continue;
		const name = chord.key.toLowerCase();
		const command = chord.modifiers.some((modifier) => COMMAND_MODIFIERS.has(modifier.toLowerCase()));
		if (chord.modifiers.length === 0 && RETURN_KEYS.has(name)) return RETURN_RENAMES;
		if (command && OPEN_KEYS.has(name)) return `${key} (open)`;
		if (command && TRASH_KEYS.has(name)) return `${key} (move to Trash)`;
	}
	return undefined;
}

/** Whether a key sequence holds a Command chord: a shortcut, which can open a sheet or window of the app. */
export function hasCommandChord(keys: string | readonly (string | { readonly key: string })[]): boolean {
	return keySequenceEntries(keys).some((entry) => {
		const chord = chordOf(typeof entry === "string" ? entry : entry.key);
		return chord?.modifiers.some((modifier) => COMMAND_MODIFIERS.has(modifier.toLowerCase())) === true;
	});
}

/** Whether a key sequence ends on a dialog's Cancel (Escape, Command-period): a cancelled panel opens nothing. */
export function cancelsDialog(keys: string | readonly (string | { readonly key: string })[]): boolean {
	const last = keySequenceEntries(keys).at(-1);
	const chord = last === undefined ? undefined : chordOf(typeof last === "string" ? last : last.key);
	if (chord === undefined) return false;
	const name = chord.key.toLowerCase();
	const command = chord.modifiers.some((modifier) => COMMAND_MODIFIERS.has(modifier.toLowerCase()));
	return (
		(chord.modifiers.length === 0 && (name === "escape" || name === "esc")) ||
		(command && (name === "." || name === "period"))
	);
}

/** A malformed chord is no Finder command: the key dispatch itself refuses it and reports why. */
function chordOf(key: string): ReturnType<typeof parseKeyChord> | undefined {
	try {
		return parseKeyChord(key);
	} catch {
		return undefined;
	}
}

/** The menu path of a Finder command that acts on the selection (File > Rename, Open, Move to Trash), if it is one. */
export function selectionCommandOfMenu(path: readonly string[]): string | undefined {
	const item = path.at(-1) ?? "";
	return /^(Rename|Open|Move to Trash)\b/.test(item) ? path.join(" > ") : undefined;
}

export function finderSelectionRefusal(
	command: string,
	current: readonly string[],
	expected: readonly string[],
	expectedAs: "targeted" | "observed selected",
): string | undefined {
	const same = current.length === expected.length && current.every((name) => expected.includes(name));
	if (same) return undefined;
	const list = (items: readonly string[]) =>
		items.length === 0 ? "nothing" : items.map((name) => `"${name}"`).join(", ");
	return `${command} refused: Finder's selection is now ${list(current)}, but ${list(expected)} was ${expectedAs}; the selection moved (another click, Escape or agent), so the command would act on the wrong item. Nothing was sent. Select the intended row again, observe, and retry.`;
}

export function finderNameFieldRefusal(elements: Elements, field: AXTreeElement): string | undefined {
	if (field.role !== "AXTextField" || rowOf(elements, field.id) === undefined) return undefined;
	return `set_value refused: element ${field.id} is the name Finder shows in a file row; writing it changes only what Finder displays, never the file on disk. Select the row, run invoke_menu File > Rename, set_value on the inline editor it opens, then press Return. Nothing was sent.`;
}
