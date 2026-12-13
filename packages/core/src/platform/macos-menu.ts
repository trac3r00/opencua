import { setTimeout as sleep } from "node:timers/promises";
import type { KoffiFunc } from "koffi";
import { ToolFailure } from "../computer/tool-failure.js";
import { appNotAnswering } from "./ax-unanswered.js";
import {
	type AXUIElementRef,
	copyAttributeValue,
	createApplicationElement,
	performAction,
	releaseAXElement,
	setAttributeValue,
	windowIdOf,
} from "./macos-ffi/accessibility.js";
import {
	type CFArrayRef,
	cfArrayLength,
	cfArrayValueAt,
	cfBooleanTrue,
	cfRelease,
	cfRetain,
	fromCFBoolean,
	fromCFNumber,
	fromCFString,
	isCFBoolean,
	isCFNumber,
	isCFString,
} from "./macos-ffi/corefoundation.js";
import { koffi } from "./macos-ffi/koffi.js";
import { type StaleFilePanel, staleFilePanels } from "./stale-file-panels.js";
import type { WindowEditReport } from "./window-edit.js";

const MENU_SETTLE_MILLISECONDS = 80;
const ACTION_PRIORITY = ["AXPress", "AXPick", "AXShowMenu", "AXOpen"] as const;
/** How long, at most, an item may take to become enabled after its app is told it is active (~1.5 s). */
const MENU_ENABLE_POLLS = 60;
const MENU_ENABLE_POLL_MILLISECONDS = 25;
/** How long, at most, an app may take to report a window main after AXMain is set on it (~0.5 s). */
const MAIN_WINDOW_POLLS = 20;
const MAIN_WINDOW_POLL_MILLISECONDS = 25;

const applicationServices = koffi.load("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices");
const AX_UI_ELEMENT_REF = koffi.pointer("AXUIElementRefForMenu", koffi.opaque());
const AXUIElementCopyActionNames = applicationServices.func("AXUIElementCopyActionNames", "int32_t", [
	AX_UI_ELEMENT_REF,
	"_Out_ void **",
]) as KoffiFunc<(element: AXUIElementRef, actions: Array<CFArrayRef | null>) => number>;

export interface MenuAccessibility {
	createApplication(pid: number): AXUIElementRef;
	elementAttribute(element: AXUIElementRef, attribute: string): AXUIElementRef | null;
	copyChildren(element: AXUIElementRef): AXUIElementRef[];
	stringAttribute(element: AXUIElementRef, attribute: string): string | null;
	booleanAttribute(element: AXUIElementRef, attribute: string): boolean | null;
	numberAttribute(element: AXUIElementRef, attribute: string): number | null;
	actionNames(element: AXUIElementRef): string[];
	/** The app's windows (AXWindows). */
	windows(application: AXUIElementRef): AXUIElementRef[];
	windowId(element: AXUIElementRef): number | undefined;
	/** Set AXMain on a window; false when the app refused the write. */
	makeMain(window: AXUIElementRef): boolean;
	perform(element: AXUIElementRef, action: string): void;
	release(element: AXUIElementRef): void;
	delay(milliseconds: number): Promise<void>;
	/** The Open and Save panels app `pid` keeps off every display (see staleFilePanels), named when it does not answer. */
	panelsLeftOpen?(pid: number): readonly StaleFilePanel[];
}

export interface InvokeMenuResult {
	readonly resolvedPath: readonly string[];
	readonly action: string;
	/** An Edit command run on a bound window's own text field through accessibility, with what was read back. */
	readonly edit?: WindowEditReport;
	/**
	 * Whose selection a command that writes the clipboard (Copy, Cut) put there: the window it is for (`bound_window`:
	 * the clipboard holds that window's selected items or text, read before the command ran), or another window's
	 * (`other_window`: AppKit sends the command to the app's key window). Absent when the clipboard did not change or the
	 * window's selection could not be read.
	 */
	readonly copied?: "bound_window" | "other_window";
	/** The item's key equivalent as the app publishes it ("cmd+shift+e"); absent for an item without one. */
	readonly shortcut?: string;
}

/** `index` picks one of several items sharing the last segment's title, counted from 0 in menu order. */
export interface InvokeMenuOptions {
	readonly index?: number;
}

export async function invokeMenu(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
	options: InvokeMenuOptions = {},
): Promise<InvokeMenuResult> {
	const normalizedPath = normalizeMenuPath(path);
	const application = accessibility.createApplication(pid);
	// An enabled item is pressed directly, the way a key equivalent runs it: no menu opens over the
	// person's screen, and the app never enters menu tracking, where it stops answering. Opening the
	// menus hop by hop is what a menu-bar item or a submenu that must be shown first still needs.
	// Nothing was pressed while the menu bar went unanswered: the app is busy, and its stale panels are the usual cause.
	const named = (error: unknown): unknown =>
		error instanceof MenuBarUnanswered
			? appNotAnswering(pid, accessibility.panelsLeftOpen?.(pid) ?? [], "invoke_menu")
			: error;
	if (normalizedPath.length > 1) {
		try {
			const pressed = pressLeafDirectly(application, normalizedPath, accessibility, options);
			if (pressed !== undefined) {
				accessibility.release(application);
				return { resolvedPath: normalizedPath, action: "AXPress", ...pressed };
			}
		} catch (error) {
			accessibility.release(application);
			throw named(error);
		}
	}
	let finalAction = "";
	let shortcut: string | undefined;
	// Pressing a menu-bar item opens its menu and puts the app in menu tracking, where it answers
	// neither AppleScript nor most accessibility requests until the menu closes. A later hop that
	// fails must close that menu again, or the app stays wedged with a menu open.
	let openedMenu = false;
	try {
		for (let depth = 0; depth < normalizedPath.length; depth += 1) {
			const leaf = depth + 1 === normalizedPath.length;
			const target = resolvePrefix(
				application,
				menuPrefix(normalizedPath, depth + 1),
				accessibility,
				leaf ? options : undefined,
			);
			try {
				if (leaf) {
					assertLeafRunsCommand(target, normalizedPath, accessibility);
				}
				if (accessibility.booleanAttribute(target, "AXEnabled") === false) {
					throw menuFailure(depth, normalizedPath, disabledReason(application, accessibility));
				}
				const action = chooseMenuAction(accessibility.actionNames(target));
				if (action === undefined) {
					throw menuFailure(depth, normalizedPath, "has no usable native menu action");
				}
				if (leaf) {
					shortcut = keyEquivalentOf(target, accessibility);
				}
				try {
					accessibility.perform(target, action);
				} catch (error: unknown) {
					const details = error instanceof Error ? error.message : String(error);
					throw menuFailure(depth, normalizedPath, `native action ${action} failed: ${details}`);
				}
				finalAction = action;
				if (depth + 1 < normalizedPath.length) {
					openedMenu = true;
				}
			} finally {
				accessibility.release(target);
			}
			if (depth + 1 < normalizedPath.length) {
				await accessibility.delay(MENU_SETTLE_MILLISECONDS);
			}
		}
	} catch (error) {
		if (openedMenu && !closeOpenedMenu(application, normalizedPath, accessibility)) {
			const details = error instanceof Error ? error.message : String(error);
			throw new Error(`${details}; the menu it opened could not be closed, so the app may stay busy until Escape`);
		}
		throw named(error);
	} finally {
		accessibility.release(application);
	}
	return { resolvedPath: normalizedPath, action: finalAction, ...(shortcut === undefined ? {} : { shortcut }) };
}

/**
 * Press the item at the end of the path without opening its menus. Answers the item's key equivalent when it ran;
 * undefined when the item could not be resolved without opening a menu (the hop-by-hop walk is then the route). A
 * disabled item is refused here, the same refusal the walk gives, so no menu is opened for it.
 */
function pressLeafDirectly(
	application: AXUIElementRef,
	path: readonly string[],
	accessibility: MenuAccessibility,
	options: InvokeMenuOptions,
): Pick<InvokeMenuResult, "shortcut"> | undefined {
	let item: AXUIElementRef;
	try {
		item = resolvePrefix(application, path, accessibility, options);
	} catch (error: unknown) {
		// Duplicate titles are what the menu holds, not something opening it changes: no menu is opened for them. An app
		// that did not answer for its menu bar would not answer the walk either.
		if (isAmbiguity(error) || error instanceof MenuBarUnanswered) {
			throw error;
		}
		return undefined;
	}
	try {
		assertLeafRunsCommand(item, path, accessibility);
		if (accessibility.booleanAttribute(item, "AXEnabled") === false) {
			throw menuFailure(path.length - 1, path, disabledReason(application, accessibility));
		}
		if (!accessibility.actionNames(item).includes("AXPress")) {
			return undefined;
		}
		// Read before the press: once pressed, the app may be busy opening what the command opens.
		const shortcut = keyEquivalentOf(item, accessibility);
		try {
			accessibility.perform(item, "AXPress");
		} catch (cause) {
			// Unlike a lookup failure, a failed native call does not prove that nothing reached the app.
			const depth = path.length - 1;
			const details = cause instanceof Error ? cause.message : String(cause);
			throw new Error(
				`invoke_menu: path segment ${depth} ("${path[depth]}") native action AXPress failed: ${details}; failed at hop ${depth}`,
				{ cause },
			);
		}
		return shortcut === undefined ? {} : { shortcut };
	} finally {
		accessibility.release(item);
	}
}

/**
 * Refuse a path that ends on an item with a submenu (Safari's File > New Window with profiles): pressing it reports
 * success while nothing runs, so the agent is told the submenu's items to choose from instead.
 */
function assertLeafRunsCommand(item: AXUIElementRef, path: readonly string[], accessibility: MenuAccessibility): void {
	if (path.length < 2) {
		return;
	}
	let titles: string[] | undefined;
	for (const child of accessibility.copyChildren(item)) {
		if (titles === undefined && accessibility.stringAttribute(child, "AXRole") === "AXMenu") {
			titles = [];
			for (const entry of accessibility.copyChildren(child)) {
				const title = accessibility.stringAttribute(entry, "AXTitle");
				if (title !== null && title.length > 0) {
					titles.push(title);
				}
				accessibility.release(entry);
			}
		}
		accessibility.release(child);
	}
	if (titles !== undefined) {
		const items =
			titles.length > 0
				? `opens a submenu (${titles.join(", ")})`
				: "opens a submenu whose items load only while it is shown";
		throw menuFailure(path.length - 1, path, `${items}; add one of its items to the path`);
	}
}

/** Cancel the menu a menu-bar item opened, which also closes every submenu opened under it. */
function closeOpenedMenu(
	application: AXUIElementRef,
	path: readonly string[],
	accessibility: MenuAccessibility,
): boolean {
	let item: AXUIElementRef;
	try {
		item = resolvePrefix(application, menuPrefix(path, 1), accessibility);
	} catch {
		return false;
	}
	let closed = false;
	try {
		for (const child of accessibility.copyChildren(item)) {
			try {
				if (!closed && accessibility.stringAttribute(child, "AXRole") === "AXMenu") {
					accessibility.perform(child, "AXCancel");
					closed = true;
				}
			} catch {
				closed = false;
			} finally {
				accessibility.release(child);
			}
		}
	} finally {
		accessibility.release(item);
	}
	return closed;
}

function disabledReason(application: AXUIElementRef, accessibility: MenuAccessibility): string {
	return accessibility.booleanAttribute(application, "AXFrontmost") === false
		? "is disabled: the app is in the background, and macOS disables window commands such as Save, Close and Select All until the app is active; press the window's own button for it instead (find_elements, e.g. Reminders' Add Reminder)"
		: "is disabled";
}

/** AXMenuItemCmdModifiers bits. Command is implied unless the "no command" bit is set. */
const MENU_MODIFIER_SHIFT = 1;
const MENU_MODIFIER_OPTION = 2;
const MENU_MODIFIER_CONTROL = 4;
const MENU_MODIFIER_NO_COMMAND = 8;
const MENU_MODIFIER_KEYS = MENU_MODIFIER_SHIFT | MENU_MODIFIER_OPTION | MENU_MODIFIER_CONTROL;

export interface MenuKeyEquivalent {
	readonly path: readonly string[];
	readonly enabled: boolean;
}

// Keep the public path readable, but don't rely on titles alone: even a parent menu can be unnamed or duplicated.
// Store no AX references. The live titles and shortcut must still agree before the item can be pressed.
interface MenuPathSource {
	readonly titles: readonly string[];
	readonly shortcut?: { readonly indices: readonly number[]; readonly key: string; readonly mask: number };
}

const menuPathSources = new WeakMap<readonly string[], MenuPathSource>();

/**
 * The menu mask a Command chord corresponds to, or undefined when the chord has no Command key
 * (only Command chords are menu key equivalents).
 */
export function commandChordMask(modifiers: readonly string[]): number | undefined {
	const names = new Set(modifiers.map((modifier) => modifier.trim().toLowerCase()));
	if (![...names].some((name) => ["cmd", "command", "meta", "super"].includes(name))) {
		return undefined;
	}
	let mask = 0;
	if (names.has("shift")) {
		mask |= MENU_MODIFIER_SHIFT;
	}
	if (names.has("option") || names.has("alt")) {
		mask |= MENU_MODIFIER_OPTION;
	}
	if (names.has("control") || names.has("ctrl")) {
		mask |= MENU_MODIFIER_CONTROL;
	}
	return mask;
}

/**
 * The menu item a Command chord would trigger, read from the menu bar without opening any menu:
 * each item publishes its key equivalent (AXMenuItemCmdChar) and modifiers. Looks one submenu
 * level deep, which covers Format > Font > Bold style shortcuts.
 */
export function findMenuKeyEquivalent(
	pid: number,
	key: string,
	modifiers: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): MenuKeyEquivalent | undefined {
	const mask = commandChordMask(modifiers);
	if (mask === undefined || Array.from(key).length !== 1) {
		return undefined;
	}
	const application = accessibility.createApplication(pid);
	try {
		const menuBar = accessibility.elementAttribute(application, "AXMenuBar");
		if (menuBar === null) {
			return undefined;
		}
		try {
			return searchKeyEquivalent(menuBar, [], key.toLowerCase(), mask, [], accessibility);
		} finally {
			accessibility.release(menuBar);
		}
	} finally {
		accessibility.release(application);
	}
}

function matchesShortcut(item: AXUIElementRef, key: string, mask: number, accessibility: MenuAccessibility): boolean {
	const character = accessibility.stringAttribute(item, "AXMenuItemCmdChar");
	const modifiers = accessibility.numberAttribute(item, "AXMenuItemCmdModifiers") ?? 0;
	return character?.toLowerCase() === key && (modifiers & (MENU_MODIFIER_NO_COMMAND | MENU_MODIFIER_KEYS)) === mask;
}

function searchKeyEquivalent(
	parent: AXUIElementRef,
	path: readonly string[],
	key: string,
	mask: number,
	indices: readonly number[],
	accessibility: MenuAccessibility,
): MenuKeyEquivalent | undefined {
	const children = semanticChildren(parent, accessibility);
	try {
		for (const [index, child] of children.entries()) {
			const title = accessibility.stringAttribute(child, "AXTitle") ?? "";
			const itemPath = [...path, title];
			if (matchesShortcut(child, key, mask, accessibility)) {
				menuPathSources.set(itemPath, { titles: itemPath, shortcut: { indices: [...indices, index], key, mask } });
				return { path: itemPath, enabled: accessibility.booleanAttribute(child, "AXEnabled") !== false };
			}
			// The menu bar's items are menus; below them one submenu level is searched.
			if (indices.length < 2) {
				const found = searchKeyEquivalent(child, itemPath, key, mask, [...indices, index], accessibility);
				if (found !== undefined) {
					return found;
				}
			}
		}
		return undefined;
	} finally {
		for (const child of children) {
			accessibility.release(child);
		}
	}
}

/**
 * Press a menu item directly, without opening the menus above it, so an app in the background
 * runs the command without a menu appearing over the person's screen.
 */
export function pressMenuItem(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): void {
	const normalizedPath = normalizeMenuPath(path);
	const application = accessibility.createApplication(pid);
	try {
		const item = resolvePrefix(application, normalizedPath, accessibility);
		try {
			if (accessibility.booleanAttribute(item, "AXEnabled") === false) {
				throw menuFailure(normalizedPath.length - 1, normalizedPath, disabledReason(application, accessibility));
			}
			accessibility.perform(item, "AXPress");
		} finally {
			accessibility.release(item);
		}
	} finally {
		accessibility.release(application);
	}
}

/**
 * Whether the item at `path` is enabled, read without opening any menu; undefined when it cannot be
 * resolved that way (a submenu that only fills while it is shown).
 */
function menuItemEnabled(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
	options?: InvokeMenuOptions,
): boolean | undefined {
	const application = accessibility.createApplication(pid);
	try {
		let item: AXUIElementRef;
		try {
			item = resolvePrefix(application, path, accessibility, options);
		} catch (error: unknown) {
			if (isAmbiguity(error)) {
				throw error;
			}
			return undefined;
		}
		try {
			return accessibility.booleanAttribute(item, "AXEnabled") !== false;
		} finally {
			accessibility.release(item);
		}
	} finally {
		accessibility.release(application);
	}
}

/**
 * Wait, bounded, for the item at `path` to read enabled. An app told it is active re-validates its menus on
 * its next pass through its event loop, not at once, and re-validating retitles items as well as enabling
 * them (Save… becomes Save once a saved document's window is main), so an item that does not resolve yet
 * is waited for too. True once it reads enabled; false when it stays disabled (the command does not apply
 * to that window right now) or never resolves without opening a menu.
 */
async function waitForMenuItemEnabled(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility,
	options: InvokeMenuOptions,
): Promise<boolean> {
	for (let poll = 0; ; poll += 1) {
		if (menuItemEnabled(pid, path, accessibility, options) === true) {
			return true;
		}
		if (poll >= MENU_ENABLE_POLLS) {
			return false;
		}
		await accessibility.delay(MENU_ENABLE_POLL_MILLISECONDS);
	}
}

/**
 * The menu item a Command chord stands for, waited for (bounded, as waitForMenuItemEnabled) until it reads
 * enabled in an app just told it is active. It is looked up by its key on every poll, since re-validating
 * can retitle it. Undefined when none turns up enabled in time.
 */
export async function waitForKeyEquivalentEnabled(
	pid: number,
	key: string,
	modifiers: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): Promise<MenuKeyEquivalent | undefined> {
	for (let poll = 0; ; poll += 1) {
		const item = findMenuKeyEquivalent(pid, key, modifiers, accessibility);
		if (item?.enabled === true) {
			return item;
		}
		if (poll >= MENU_ENABLE_POLLS) {
			return undefined;
		}
		await accessibility.delay(MENU_ENABLE_POLL_MILLISECONDS);
	}
}

/**
 * Runs a window command for the window it is meant for (MacOSInputController.withWindowCommand): it asks
 * `wantsActivation` whether an app behind the person's should be told it is active first, and tells
 * `command` whether the app is held active while it runs. With the app held active, `command` asks
 * `beforePress` once the item has re-validated and right before the press: a throw there leaves it unpressed.
 */
export type WindowMenuRunner = (
	wantsActivation: () => boolean,
	command: (held: boolean, beforePress?: () => void) => Promise<InvokeMenuResult>,
) => Promise<InvokeMenuResult>;

/**
 * Invoke a menu path for one window of an app that may sit behind the person's. macOS validates window
 * commands (Save, Close, New Folder) against their app being active: in the background they read
 * disabled, and the enabled flags and titles an inactive app reports are only what it last validated, so
 * they are no evidence either way. When the app has the path's menu, it is therefore told it is active
 * first (the runner tells the person's own frontmost app nothing), and the item is pressed once it reads
 * enabled under its re-validated title. An item that stays disabled is refused with the reason: nothing
 * is pressed that would not run.
 */
export async function invokeWindowMenu(
	pid: number,
	path: readonly string[],
	runWindowCommand: WindowMenuRunner,
	accessibility: MenuAccessibility = nativeMenuAccessibility,
	options: InvokeMenuOptions = {},
): Promise<InvokeMenuResult> {
	const normalizedPath = normalizeMenuPath(path);
	return await runWindowCommand(
		() => menuItemEnabled(pid, menuPrefix(normalizedPath, 1), accessibility) !== undefined,
		async (held, beforePress) => {
			if (held) {
				await waitForMenuItemEnabled(pid, normalizedPath, accessibility, options);
				beforePress?.();
			}
			return await invokeMenu(pid, normalizedPath, accessibility, options);
		},
	);
}

/** File commands the app's document controller carries out itself, under either spelling of the ellipsis. */
const DOCUMENT_CONTROLLER_COMMANDS: ReadonlySet<string> = new Set(["New", "New…", "New...", "Open…", "Open..."]);

/**
 * Whether a menu path runs the same whichever window of its app is key or main, so it needs no window made key first:
 * the Apple menu and the app's own menu (the first two menu-bar items: About, Settings, Services, Hide, Quit), and
 * File > New, Open… and Open Recent, which go to the document controller. Every other path is taken to act on the
 * key window, including a File > New that only opens a submenu (Xcode's adds a file to the key workspace).
 */
export function menuCommandIsWindowIndependent(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): boolean {
	const [menu, item] = path;
	if (menu === "File") {
		if (path.length !== 2 || item === undefined) {
			return path.length === 3 && item === "Open Recent";
		}
		// A path can name an item without the ellipsis its menu shows (File > Open for TextEdit's Open…), as invoke_menu
		// resolves it: the item the menu shows decides, since Finder's own Open, with none, opens its key window's selection.
		return (
			DOCUMENT_CONTROLLER_COMMANDS.has(item) ||
			DOCUMENT_CONTROLLER_COMMANDS.has(fileMenuTitleFor(pid, item, accessibility) ?? "")
		);
	}
	const application = accessibility.createApplication(pid);
	try {
		const menuBar = accessibility.elementAttribute(application, "AXMenuBar");
		if (menuBar === null) {
			return false;
		}
		const items = accessibility.copyChildren(menuBar);
		try {
			return items.slice(0, 2).some((own) => accessibility.stringAttribute(own, "AXTitle") === menu);
		} finally {
			for (const own of items) {
				accessibility.release(own);
			}
			accessibility.release(menuBar);
		}
	} finally {
		accessibility.release(application);
	}
}

/** The title the File menu shows for `item`: `item` itself, else the item it names without its ellipsis. */
function fileMenuTitleFor(pid: number, item: string, accessibility: MenuAccessibility): string | undefined {
	const application = accessibility.createApplication(pid);
	try {
		const menuBar = accessibility.elementAttribute(application, "AXMenuBar");
		if (menuBar === null) {
			return undefined;
		}
		const barItems = accessibility.copyChildren(menuBar);
		try {
			const file = barItems.find((own) => accessibility.stringAttribute(own, "AXTitle") === "File");
			const titles = file === undefined ? [] : menuItemTitles(file, accessibility);
			return (
				titles.find((title) => title === item) ?? titles.find((title) => withoutTrailingEllipsis(title) === item)
			);
		} finally {
			for (const own of barItems) {
				accessibility.release(own);
			}
			accessibility.release(menuBar);
		}
	} finally {
		accessibility.release(application);
	}
}

/** The titles of a menu bar item's items, read through the menu that holds them. */
function menuItemTitles(barItem: AXUIElementRef, accessibility: MenuAccessibility): string[] {
	const menus = accessibility.copyChildren(barItem);
	try {
		return menus.flatMap((menu) => {
			const items = accessibility.copyChildren(menu);
			try {
				return items.map((own) => accessibility.stringAttribute(own, "AXTitle") ?? "");
			} finally {
				for (const own of items) {
					accessibility.release(own);
				}
			}
		});
	} finally {
		for (const menu of menus) {
			accessibility.release(menu);
		}
	}
}

/** The File-menu titles of a window's own close, for an app whose menu items name no action. */
const WINDOW_CLOSE_TITLES: ReadonlySet<string> = new Set(["Close", "Close Window"]);

/**
 * Whether the item at `path` is the window's own close. AppKit names a menu item after the action it sends
 * (AXIdentifier), the same in every language, and `performClose:` is the press of the window's close button; an item
 * that names no action is told by its title in the File menu. A tab's close and Close All send other actions.
 */
export function menuCommandClosesWindow(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): boolean {
	const item = menuItemNames(pid, path, accessibility);
	if (item === undefined) {
		return false;
	}
	if (item.action !== undefined) {
		return item.action === "performClose:";
	}
	return path.length === 2 && path[0] === "File" && WINDOW_CLOSE_TITLES.has(item.title);
}

/**
 * What the item at `path` is named after: the AppKit action it sends (AXIdentifier, the same in every language;
 * undefined when it names none) and its title. Undefined when no item is there.
 */
function menuItemNames(
	pid: number,
	path: readonly string[],
	accessibility: MenuAccessibility,
): { readonly action: string | undefined; readonly title: string } | undefined {
	const application = accessibility.createApplication(pid);
	try {
		let item: AXUIElementRef;
		try {
			item = resolvePrefix(application, path, accessibility);
		} catch {
			return undefined;
		}
		try {
			const action = accessibility.stringAttribute(item, "AXIdentifier");
			return {
				action: action !== null && action.length > 0 ? action : undefined,
				title: accessibility.stringAttribute(item, "AXTitle") ?? "",
			};
		} finally {
			accessibility.release(item);
		}
	} finally {
		accessibility.release(application);
	}
}

const FINDER_BUNDLE_ID = "com.apple.finder";
/** Finder's File commands that open its inline name editor, which Finder shows only while it is told it is active. */
const FINDER_EDITOR_COMMAND = /^(Rename|New Folder)\b/;
/** Finder's commands that open a window of their own in their press: an Info window, a new browser window. */
const FINDER_WINDOW_COMMANDS: ReadonlySet<string> = new Set(["Get Info", "Show Inspector", "New Finder Window"]);

/** AppKit actions that order a window or panel front in their press (Show Fonts, Show Colors, Spelling and Grammar). */
function ordersWindowFront(action: string): boolean {
	return action.startsWith("orderFront") || action === "makeKeyAndOrderFront:" || action === "showGuessPanel:";
}

/**
 * What a window command shows over the person's front app while its app is told it is active (see
 * MacOSInputController.withWindowCommand): Finder's inline name editor for Rename and New Folder; a window for Finder's
 * Get Info, Show Inspector and New Finder Window, and for any item whose AppKit action orders a window or panel front;
 * a sheet or panel ("panel") for an item its menu shows with an ellipsis (Save…, Save As…, Export…, Print…), which is
 * how a menu marks a command that asks for more before it runs, in every language. An app told it is active orders
 * that sheet, and the window it is attached to, front as it opens: TextEdit's Save sheet and its untitled document
 * came up over the person's app that way. Otherwise nothing that outlasts the press.
 */
export function windowCommandShows(
	pid: number,
	path: readonly string[],
	bundleId: string | undefined,
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): "command" | "window" | "editor" | "panel" {
	const title = path.at(-1) ?? "";
	if (bundleId === FINDER_BUNDLE_ID) {
		if (FINDER_EDITOR_COMMAND.test(title)) {
			return "editor";
		}
		if (FINDER_WINDOW_COMMANDS.has(withoutTrailingEllipsis(title))) {
			return "window";
		}
	}
	const item = menuItemNames(pid, path, accessibility);
	if (item?.action !== undefined && ordersWindowFront(item.action)) {
		return "window";
	}
	// The title the menu shows now decides (an app retitles Save as its main window changes); the path's own title
	// stands in only for an item that cannot be read without opening its menu.
	const shown = item?.title ?? title;
	return withoutTrailingEllipsis(shown) !== shown ? "panel" : "command";
}

/**
 * Close window `windowId` by pressing its own close button through accessibility: what the window's Close command
 * does, without the active app that command needs. An app that believes it is active makes its next window key and
 * orders it front when a window closes, over the person's app; one that does not leaves its windows where they are.
 * False, with nothing pressed, when the window or its button is not reachable, or the window shows several tabs: the
 * button closes them all, the command only one.
 */
export function closeWindowByButton(
	pid: number,
	windowId: number,
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): boolean {
	const application = accessibility.createApplication(pid);
	try {
		let pressed = false;
		for (const window of accessibility.windows(application)) {
			try {
				if (pressed || accessibility.windowId(window) !== windowId || showsSeveralTabs(window, accessibility)) {
					continue;
				}
				const button = accessibility.elementAttribute(window, "AXCloseButton");
				if (button !== null) {
					try {
						accessibility.perform(button, "AXPress");
						pressed = true;
					} finally {
						accessibility.release(button);
					}
				}
			} finally {
				accessibility.release(window);
			}
		}
		return pressed;
	} finally {
		accessibility.release(application);
	}
}

function showsSeveralTabs(window: AXUIElementRef, accessibility: MenuAccessibility): boolean {
	let several = false;
	for (const child of accessibility.copyChildren(window)) {
		if (!several && accessibility.stringAttribute(child, "AXRole") === "AXTabGroup") {
			const tabs = accessibility.copyChildren(child);
			several = tabs.filter((tab) => accessibility.stringAttribute(tab, "AXRole") === "AXRadioButton").length > 1;
			for (const tab of tabs) {
				accessibility.release(tab);
			}
		}
		accessibility.release(child);
	}
	return several;
}

/**
 * Make `windowId` its app's main window before a menu command or its key equivalent runs for it. AppKit sends a menu
 * action to the key window and then to the main window, and document commands (Save, Close, Duplicate) act on the
 * main window's document: with two documents of one app driven by different agents, one agent's File > Save landed on
 * the other's document, which was main. Setting AXMain asks AppKit to make the window main; it is not activation (the
 * front app does not change, and callers keep the focus-steal guard armed for an app that activates itself anyway)
 * and not AXRaise. When `mayChange` is false (the app is the person's own front app, whose main window is theirs) the
 * window is only checked. Resolves whether the main window was changed; rejects, with nothing sent, while another
 * window stays main. An app that reports no main window has no other window for the command to land on.
 */
export async function ensureMainWindow(
	pid: number,
	windowId: number,
	mayChange: boolean,
	accessibility: MenuAccessibility = nativeMenuAccessibility,
): Promise<boolean> {
	const application = accessibility.createApplication(pid);
	try {
		const main = mainWindowId(application, accessibility);
		if (main === undefined || main === windowId) {
			return false;
		}
		if (mayChange && setWindowMain(application, windowId, accessibility)) {
			for (let poll = 0; poll < MAIN_WINDOW_POLLS; poll += 1) {
				if (mainWindowId(application, accessibility) === windowId) {
					return true;
				}
				await accessibility.delay(MAIN_WINDOW_POLL_MILLISECONDS);
			}
		}
		const current = mainWindowId(application, accessibility) ?? main;
		throw new ToolFailure(
			`Menu command refused: window ${windowId} is not the app's main window (window ${current} is), and macOS runs menu commands and their shortcuts on the main window, so it would act on that window instead. Nothing was sent. ${
				mayChange
					? "The app did not make the bound window main."
					: "The app is the person's front app, so its main window is left as they have it."
			} Use the window's own controls, or call ask_user.`,
			{
				code: "WINDOW_NOT_MAIN",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Use the window's own controls, or retry once the window is main.",
			},
		);
	} finally {
		accessibility.release(application);
	}
}

function mainWindowId(application: AXUIElementRef, accessibility: MenuAccessibility): number | undefined {
	const window = accessibility.elementAttribute(application, "AXMainWindow");
	if (window === null) {
		return undefined;
	}
	try {
		return accessibility.windowId(window);
	} finally {
		accessibility.release(window);
	}
}

function setWindowMain(application: AXUIElementRef, windowId: number, accessibility: MenuAccessibility): boolean {
	let set = false;
	for (const window of accessibility.windows(application)) {
		if (!set && accessibility.windowId(window) === windowId) {
			set = accessibility.makeMain(window);
		}
		accessibility.release(window);
	}
	return set;
}

export type BackgroundKeyPlan =
	| { readonly kind: "keys" }
	| { readonly kind: "menu"; readonly path: readonly string[] }
	| { readonly kind: "select-all" }
	| { readonly kind: "copy-selection" }
	| { readonly kind: "paste-text" }
	| { readonly kind: "refuse"; readonly message: string };

/**
 * How background delivery carries out a Command chord for an app that is not the active one.
 *
 * AppKit matches menu key equivalents only for the active app, so a posted Cmd+S reaches a
 * background app and does nothing — and window commands (Save, Select All, Copy) are disabled
 * until it is active anyway. An enabled menu item is pressed through accessibility; Select All,
 * Copy and Paste in a text field are done through accessibility on the field itself; anything
 * else is refused with the reason rather than reported as if the key had worked.
 */
export function planBackgroundKeyEquivalent(input: {
	readonly frontmost: boolean;
	readonly key: string;
	readonly modifiers: readonly string[];
	readonly item: MenuKeyEquivalent | undefined;
}): BackgroundKeyPlan {
	if (input.frontmost) {
		return { kind: "keys" };
	}
	if (input.item === undefined) {
		if (input.key.toLowerCase() === "z" && commandChordMask(input.modifiers) === 0) {
			return {
				kind: "refuse",
				message:
					"Undo is unavailable: no matching Undo menu command was found in the background app. No key was sent. Background delivery never brings the app forward; call ask_user if the person needs to perform Undo.",
			};
		}
		return { kind: "keys" };
	}
	if (input.item.enabled) {
		return { kind: "menu", path: input.item.path };
	}
	if (commandChordMask(input.modifiers) === 0) {
		switch (input.key.toLowerCase()) {
			case "a":
				return { kind: "select-all" };
			case "c":
				return { kind: "copy-selection" };
			case "v":
				return { kind: "paste-text" };
		}
	}
	const chord = [...input.modifiers, input.key].join("+");
	return {
		kind: "refuse",
		message: `${chord} would do nothing: ${input.item.path.join(" > ")} is disabled while the app is in the background, and background delivery never brings an app forward. Replace text with set_value, or call ask_user so the person can bring the app forward (or run with OPENCUA_DELIVERY=attended) for window commands such as Save.`,
	};
}

export function normalizeMenuPath(path: readonly string[]): string[] {
	if (path.length < 1 || path.length > 16) {
		throw new Error("invoke_menu: path must contain between 1 and 16 segments");
	}
	const source = menuPathSources.get(path);
	if (source?.shortcut !== undefined) {
		const observed = [...source.titles];
		menuPathSources.set(observed, source);
		return observed;
	}
	const result = path.map((segment, index) => {
		const normalized = segment.trim();
		if (normalized.length === 0) {
			throw new Error(`invoke_menu: path segment ${index} is empty`);
		}
		return normalized;
	});
	// The driver uses trimmed names for command policy. Keep the caller's spelling for exact AX title matches.
	if (source !== undefined || result.some((segment, index) => segment !== path[index])) {
		menuPathSources.set(result, source ?? { titles: [...path] });
	}
	return result;
}

function menuPrefix(path: readonly string[], length: number): readonly string[] {
	const prefix = path.slice(0, length);
	const source = menuPathSources.get(path);
	if (source !== undefined) menuPathSources.set(prefix, source);
	return prefix;
}

export function chooseMenuAction(actions: readonly string[]): string | undefined {
	return ACTION_PRIORITY.find((action) => actions.includes(action));
}

/**
 * The item `prefix` names. `leaf` is given when the prefix ends at the path's own last item: its `index` then picks one
 * of several items sharing that title, and an ambiguity names how to pick.
 */
function resolvePrefix(
	application: AXUIElementRef,
	prefix: readonly string[],
	accessibility: MenuAccessibility,
	leaf?: InvokeMenuOptions,
): AXUIElementRef {
	const menuBar = accessibility.elementAttribute(application, "AXMenuBar");
	if (menuBar === null) {
		// Every app element answers its role; one that names none did not answer at all, which is no missing menu bar.
		if (accessibility.stringAttribute(application, "AXRole") === null) {
			throw new MenuBarUnanswered();
		}
		throw new Error("invoke_menu: target exposes no AXMenuBar; failed at hop 0");
	}
	let current = menuBar;
	const source = menuPathSources.get(prefix);
	const shortcut = source?.shortcut;
	try {
		for (let depth = 0; depth < prefix.length; depth += 1) {
			const children = semanticChildren(current, accessibility);
			const segment = prefix[depth] ?? "";
			if (shortcut !== undefined) {
				const next = children[shortcut.indices[depth] ?? -1];
				let matched = false;
				try {
					matched =
						next !== undefined &&
						(accessibility.stringAttribute(next, "AXTitle") ?? "") === segment &&
						(depth + 1 < shortcut.indices.length ||
							matchesShortcut(next, shortcut.key, shortcut.mask, accessibility));
				} finally {
					for (const child of children) {
						if (!matched || child !== next) accessibility.release(child);
					}
				}
				if (!matched || next === undefined) {
					throw menuFailure(depth, prefix, "no longer matches the observed shortcut");
				}
				accessibility.release(current);
				current = next;
				continue;
			}
			const alternate = segment.length > OPTION_ALTERNATE_MARK.length && segment.startsWith(OPTION_ALTERNATE_MARK);
			const title = alternate ? segment.slice(OPTION_ALTERNATE_MARK.length) : segment;
			const titled = (wanted: (itemTitle: string) => boolean) =>
				children.filter((child) => wanted(accessibility.stringAttribute(child, "AXTitle") ?? ""));
			const original = alternate ? title : (source?.titles[depth] ?? title);
			let exact = titled((itemTitle) => itemTitle === original);
			if (exact.length === 0 && original !== title) {
				exact = titled((itemTitle) => itemTitle === title);
			}
			// An app retitles an item as the main window changes (TextEdit's Save is "Save…" for a document never
			// saved), so the title observed before the window was made main can differ by the ellipsis alone.
			const matches =
				exact.length > 0
					? exact
					: titled((itemTitle) => withoutTrailingEllipsis(itemTitle) === withoutTrailingEllipsis(title));
			const atLeaf = leaf !== undefined && depth + 1 === prefix.length;
			const index = atLeaf ? leaf.index : undefined;
			const base = index === undefined ? (matches.length === 1 ? matches[0] : undefined) : matches[index];
			const next = alternate && base !== undefined ? optionAlternateOf(children, base, accessibility) : base;
			if (next === undefined) {
				let reason = "has no Option alternate (no item right after it with its shortcut plus Option)";
				if (base === undefined) {
					reason =
						matches.length > 0
							? ambiguityReason(matches, index, atLeaf, accessibility)
							: depth + 1 === prefix.length && !alternate
								? `was not found (for an item shown only while Option is held, prefix its base item with "${OPTION_ALTERNATE_MARK}", e.g. "${OPTION_ALTERNATE_MARK}Paste Item")`
								: "was not found";
					if (matches.length === 0) {
						const near = nearMenuTitles(
							title,
							children.map((child) => accessibility.stringAttribute(child, "AXTitle") ?? ""),
						);
						reason += near.length === 0 ? "" : `; items here: ${near.map((item) => `"${item}"`).join(", ")}`;
					}
				}
				for (const child of children) {
					accessibility.release(child);
				}
				const kind = base !== undefined ? "other" : matches.length === 0 ? "not-found" : "ambiguous";
				throw menuFailure(depth, prefix, reason, kind);
			}
			for (const child of children) {
				if (child !== next) {
					accessibility.release(child);
				}
			}
			accessibility.release(current);
			current = next;
		}
		return current;
	} catch (error) {
		accessibility.release(current);
		throw error;
	}
}

/**
 * Marks a path segment as the Option alternate of the item it names ("⌥Paste Item" is Finder's Move Item Here): AppKit
 * shows an alternate only while Option is held and retitles it as it is shown ("Move 3 Items Here"), so it is reached
 * through the item it stands in for.
 */
const OPTION_ALTERNATE_MARK = "⌥";

/** AppKit pairs an alternate with the item right before it: the same key equivalent, with Option added. */
function optionAlternateOf(
	siblings: readonly AXUIElementRef[],
	base: AXUIElementRef,
	accessibility: MenuAccessibility,
): AXUIElementRef | undefined {
	const following = siblings[siblings.indexOf(base) + 1];
	if (following === undefined) {
		return undefined;
	}
	const key = (item: AXUIElementRef) => accessibility.stringAttribute(item, "AXMenuItemCmdChar")?.toLowerCase() ?? "";
	const modifiers = (item: AXUIElementRef) => accessibility.numberAttribute(item, "AXMenuItemCmdModifiers") ?? 0;
	const baseModifiers = modifiers(base);
	return key(following) === key(base) &&
		(baseModifiers & MENU_MODIFIER_OPTION) === 0 &&
		modifiers(following) === (baseModifiers | MENU_MODIFIER_OPTION)
		? following
		: undefined;
}

function semanticChildren(parent: AXUIElementRef, accessibility: MenuAccessibility): AXUIElementRef[] {
	const result: AXUIElementRef[] = [];
	for (const child of accessibility.copyChildren(parent)) {
		if (accessibility.stringAttribute(child, "AXRole") === "AXMenu") {
			result.push(...accessibility.copyChildren(child));
			accessibility.release(child);
		} else {
			result.push(child);
		}
	}
	return result;
}

function withoutTrailingEllipsis(title: string): string {
	return title.replace(/\s*(?:…|\.\.\.)$/u, "");
}

const MAX_NEAR_MENU_TITLES = 8;

/** The titles beside a missing item, those sharing a word with it first: what the caller most likely meant. */
function nearMenuTitles(wanted: string, titles: readonly string[]): string[] {
	const words = wanted.toLowerCase().split(/\s+/u).filter(Boolean);
	const listed = [...new Set(titles.filter((title) => title.trim().length > 0))];
	const shares = (title: string) => words.some((word) => title.toLowerCase().includes(word));
	return [...listed.filter(shares), ...listed.filter((title) => !shares(title))].slice(0, MAX_NEAR_MENU_TITLES);
}

/** The app answered neither for its menu bar nor for its own role: it did not answer, so nothing was pressed. */
class MenuBarUnanswered extends Error {
	constructor() {
		super("invoke_menu: the app did not answer for its menu bar; failed at hop 0. Nothing was sent.");
	}
}

/** A menu path that named no single item. It fails while the path is still being read, so nothing was pressed. */
class MenuPathError extends ToolFailure {
	constructor(
		message: string,
		readonly kind: "not-found" | "ambiguous" | "other",
	) {
		super(`${message}. Nothing was sent.`, {
			code:
				kind === "not-found" ? "MENU_ITEM_NOT_FOUND" : kind === "ambiguous" ? "MENU_ITEM_AMBIGUOUS" : "MENU_PATH",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent: the menu path named no single item. Correct the path (titles are matched as the menu shows them now; get_app_state with include_menu_bar lists them) and retry.",
		});
	}
}

function isAmbiguity(error: unknown): boolean {
	return error instanceof MenuPathError && error.kind === "ambiguous";
}

function menuFailure(
	depth: number,
	path: readonly string[],
	reason: string,
	kind: MenuPathError["kind"] = "other",
): Error {
	return new MenuPathError(
		`invoke_menu: path segment ${depth} ("${path[depth] ?? ""}") ${reason}; failed at hop ${depth}`,
		kind,
	);
}

/** Why several same-titled items stopped the path, listing each with the index that picks it. */
function ambiguityReason(
	matches: readonly AXUIElementRef[],
	index: number | undefined,
	atLeaf: boolean,
	accessibility: MenuAccessibility,
): string {
	const candidates = matches.map((match, position) => `[${position}] ${describeMenuItem(match, accessibility)}`);
	const shared = `${matches.length} items share this title (${candidates.join(", ")})`;
	if (index !== undefined) {
		return `has no occurrence at index ${index}: ${shared}`;
	}
	return atLeaf ? `is ambiguous: ${shared}; pass index to choose one` : `is ambiguous: ${shared}`;
}

/** An item's key equivalent as a press_keys combo ("cmd+shift+e"); undefined for an item that publishes none. */
function keyEquivalentOf(item: AXUIElementRef, accessibility: MenuAccessibility): string | undefined {
	const character = accessibility.stringAttribute(item, "AXMenuItemCmdChar");
	if (character === null || character.trim().length === 0) {
		return undefined;
	}
	const modifiers = accessibility.numberAttribute(item, "AXMenuItemCmdModifiers") ?? 0;
	return [
		...((modifiers & MENU_MODIFIER_NO_COMMAND) === 0 ? ["cmd"] : []),
		...((modifiers & MENU_MODIFIER_CONTROL) === 0 ? [] : ["ctrl"]),
		...((modifiers & MENU_MODIFIER_OPTION) === 0 ? [] : ["option"]),
		...((modifiers & MENU_MODIFIER_SHIFT) === 0 ? [] : ["shift"]),
		character.toLowerCase(),
	].join("+");
}

/** An item's shortcut and state, which is what tells same-titled items apart. */
function describeMenuItem(item: AXUIElementRef, accessibility: MenuAccessibility): string {
	const parts: string[] = [];
	const character = accessibility.stringAttribute(item, "AXMenuItemCmdChar");
	if (character !== null && character.length > 0) {
		const modifiers = accessibility.numberAttribute(item, "AXMenuItemCmdModifiers") ?? 0;
		const names = [
			...((modifiers & MENU_MODIFIER_CONTROL) === 0 ? [] : ["ctrl"]),
			...((modifiers & MENU_MODIFIER_OPTION) === 0 ? [] : ["option"]),
			...((modifiers & MENU_MODIFIER_SHIFT) === 0 ? [] : ["shift"]),
			...((modifiers & MENU_MODIFIER_NO_COMMAND) === 0 ? ["cmd"] : []),
		];
		parts.push([...names, character].join("+"));
	}
	if (accessibility.booleanAttribute(item, "AXEnabled") === false) {
		parts.push("disabled");
	}
	return parts.length === 0 ? "no shortcut" : parts.join(" ");
}

function copyElementAttribute(element: AXUIElementRef, attribute: string): AXUIElementRef | null {
	try {
		return copyAttributeValue(element, attribute);
	} catch {
		return null;
	}
}

function nativeCopyChildren(element: AXUIElementRef): AXUIElementRef[] {
	const value = copyElementAttribute(element, "AXChildren");
	if (value === null) {
		return [];
	}
	try {
		const children: AXUIElementRef[] = [];
		for (let index = 0; index < cfArrayLength(value); index += 1) {
			const child = cfArrayValueAt(value, index);
			if (child !== null) {
				children.push(cfRetain(child));
			}
		}
		return children;
	} finally {
		cfRelease(value);
	}
}

function nativeStringAttribute(element: AXUIElementRef, attribute: string): string | null {
	const value = copyElementAttribute(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		return isCFString(value) ? fromCFString(value) : null;
	} finally {
		cfRelease(value);
	}
}

function nativeBooleanAttribute(element: AXUIElementRef, attribute: string): boolean | null {
	const value = copyElementAttribute(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		return isCFBoolean(value) ? fromCFBoolean(value) : null;
	} finally {
		cfRelease(value);
	}
}

function nativeNumberAttribute(element: AXUIElementRef, attribute: string): number | null {
	const value = copyElementAttribute(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		return isCFNumber(value) ? fromCFNumber(value) : null;
	} finally {
		cfRelease(value);
	}
}

function nativeWindows(application: AXUIElementRef): AXUIElementRef[] {
	const value = copyElementAttribute(application, "AXWindows");
	if (value === null) {
		return [];
	}
	try {
		const windows: AXUIElementRef[] = [];
		for (let index = 0; index < cfArrayLength(value); index += 1) {
			const window = cfArrayValueAt(value, index);
			if (window !== null) {
				windows.push(cfRetain(window));
			}
		}
		return windows;
	} finally {
		cfRelease(value);
	}
}

function nativeMakeMain(window: AXUIElementRef): boolean {
	try {
		setAttributeValue(window, "AXMain", cfBooleanTrue());
		return true;
	} catch {
		return false;
	}
}

function nativeActionNames(element: AXUIElementRef): string[] {
	const out: Array<CFArrayRef | null> = [null];
	if (AXUIElementCopyActionNames(element, out) !== 0) {
		return [];
	}
	const actions = out[0];
	if (actions === undefined || actions === null) {
		return [];
	}
	try {
		const names: string[] = [];
		for (let index = 0; index < cfArrayLength(actions); index += 1) {
			const action = cfArrayValueAt(actions, index);
			if (action !== null && isCFString(action)) {
				names.push(fromCFString(action));
			}
		}
		return names;
	} finally {
		cfRelease(actions);
	}
}

// Arrow wrappers resolve the native functions when a menu is used rather than when this module
// loads, so importing it (the host computer does) costs nothing until a menu is touched.
const nativeMenuAccessibility: MenuAccessibility = {
	createApplication: (pid) => createApplicationElement(pid),
	elementAttribute: copyElementAttribute,
	copyChildren: nativeCopyChildren,
	stringAttribute: nativeStringAttribute,
	booleanAttribute: nativeBooleanAttribute,
	numberAttribute: nativeNumberAttribute,
	actionNames: nativeActionNames,
	windows: nativeWindows,
	windowId: (element) => windowIdOf(element),
	makeMain: nativeMakeMain,
	perform: (element, action) => performAction(element, action),
	release: (element) => releaseAXElement(element),
	delay: async (milliseconds) => await sleep(milliseconds),
	panelsLeftOpen: (pid) => staleFilePanels(pid),
};
