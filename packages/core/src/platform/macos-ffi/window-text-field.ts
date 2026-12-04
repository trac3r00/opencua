import type { WindowTextField } from "../window-edit.js";
import {
	type AXUIElementRef,
	K_AX_ROLE_ATTRIBUTE,
	K_AX_SELECTED_TEXT_RANGE_ATTRIBUTE,
	K_AX_VALUE_ATTRIBUTE,
	TEXT_ENTRY_ROLES,
	copyOptionalAttributeValue,
	copyRangeAttribute,
	copyStringAttribute,
	copyWindowElementForPid,
	focusedTextEntryElement,
	releaseAXElement,
	setAttributeValue,
	windowIdOf,
} from "./accessibility.js";
import { cfArrayLength, cfArrayValueAt, cfRelease, cfRetain, isCFArray, toCFString } from "./corefoundation.js";
import { createCFRangeValue } from "./select-text.js";

/** Enough for a document window's controls; a window this large is not one whose field can be told apart anyway. */
const MAX_WINDOW_ELEMENTS = 2_000;
/** Web content takes text only from real key events, and a sheet's fields are not the document's. */
const SKIPPED_SUBTREE_ROLES: ReadonlySet<string> = new Set(["AXWebArea", "AXSheet"]);
/** Views whose focus is a selection of items (Finder's files), for which Edit commands are the app's own, not text's. */
const ITEM_LIST_ROLES: ReadonlySet<string> = new Set(["AXOutline", "AXTable", "AXList", "AXBrowser"]);

/**
 * Whether window `windowId`'s first responder is a list of items (a Finder window's files) rather than a text field:
 * Edit > Copy there copies the selected items, which only the app's own menu item does. A name field left in the
 * window by an earlier rename can still report AXFocused, so the list's focus decides.
 */
export function windowFocusIsListSelection(pid: number, windowId: number): boolean {
	const window = copyWindowElementForPid(pid, windowId);
	if (window === null) {
		return false;
	}
	const lists: AXUIElementRef[] = [];
	try {
		collectElements(window, ITEM_LIST_ROLES, lists);
		return lists.some((list) => copyStringAttribute(list, "AXFocused") === "true");
	} finally {
		for (const list of lists) releaseAXElement(list);
		releaseAXElement(window);
	}
}

/**
 * Run `use` on the native text field of window `windowId` that an Edit command in that window would act on: the app's
 * focused field when it lies in that window, else the window's field that reports AXFocused (its first responder),
 * else its only text area, else its only text field. Undefined when the window has no such single field.
 */
export function withWindowTextField<T>(
	pid: number,
	windowId: number,
	use: (field: WindowTextField) => T,
): T | undefined {
	const element = windowTextElement(pid, windowId);
	if (element === null) {
		return undefined;
	}
	try {
		return use(nativeTextField(element));
	} finally {
		releaseAXElement(element);
	}
}

function windowTextElement(pid: number, windowId: number): AXUIElementRef | null {
	const focused = focusedTextEntryElement(pid);
	if (focused !== null) {
		if (windowIdOf(focused) === windowId) {
			return focused;
		}
		releaseAXElement(focused);
	}
	const window = copyWindowElementForPid(pid, windowId);
	if (window === null) {
		return null;
	}
	const fields: AXUIElementRef[] = [];
	try {
		collectElements(window, TEXT_ENTRY_ROLES, fields);
		const chosen =
			only(fields.filter((field) => copyStringAttribute(field, "AXFocused") === "true")) ??
			only(fields.filter((field) => copyStringAttribute(field, K_AX_ROLE_ATTRIBUTE) === "AXTextArea")) ??
			only(fields);
		return chosen === undefined ? null : cfRetain(chosen);
	} finally {
		for (const field of fields) releaseAXElement(field);
		releaseAXElement(window);
	}
}

function only<T>(items: readonly T[]): T | undefined {
	return items.length === 1 ? items[0] : undefined;
}

/** Breadth-first over the window's elements, retaining every element of one of `roles` into `found`. */
function collectElements(window: AXUIElementRef, roles: ReadonlySet<string>, found: AXUIElementRef[]): void {
	const queue: AXUIElementRef[] = [cfRetain(window)];
	let visited = 0;
	try {
		while (queue.length > 0 && visited < MAX_WINDOW_ELEMENTS) {
			const element = queue.shift();
			if (element === undefined) break;
			visited += 1;
			const role = copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "";
			if (roles.has(role)) {
				found.push(element);
				continue;
			}
			if (!SKIPPED_SUBTREE_ROLES.has(role)) {
				const children = copyOptionalAttributeValue(element, "AXChildren");
				if (children !== null) {
					if (isCFArray(children)) {
						for (let index = 0; index < cfArrayLength(children); index += 1) {
							const child = cfArrayValueAt(children, index);
							if (child !== null) queue.push(cfRetain(child));
						}
					}
					cfRelease(children);
				}
			}
			releaseAXElement(element);
		}
	} finally {
		for (const element of queue) releaseAXElement(element);
	}
}

/** The field's attributes; a write the app refuses throws with its AXError. */
function nativeTextField(element: AXUIElementRef): WindowTextField {
	return {
		value: () => copyStringAttribute(element, K_AX_VALUE_ATTRIBUTE) ?? "",
		selectedRange: () => copyRangeAttribute(element, K_AX_SELECTED_TEXT_RANGE_ATTRIBUTE) ?? undefined,
		selectedText: () => copyStringAttribute(element, "AXSelectedText") ?? undefined,
		setSelectedText: (text) => {
			const value = toCFString(text);
			try {
				setAttributeValue(element, "AXSelectedText", value);
			} finally {
				cfRelease(value);
			}
			return true;
		},
		setSelectedRange: (range) => {
			const value = createCFRangeValue(range);
			try {
				setAttributeValue(element, K_AX_SELECTED_TEXT_RANGE_ATTRIBUTE, value);
			} finally {
				cfRelease(value);
			}
			return true;
		},
	};
}
