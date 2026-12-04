import { describe, expect, it } from "bun:test";
import type { AXUIElementRef } from "./macos-ffi/accessibility.js";
import {
	type MenuAccessibility,
	type WindowMenuRunner,
	chooseMenuAction,
	ensureMainWindow,
	findMenuKeyEquivalent,
	invokeMenu,
	invokeWindowMenu,
	menuCommandIsWindowIndependent,
	planBackgroundKeyEquivalent,
	waitForKeyEquivalentEnabled,
} from "./macos-menu.js";

interface MenuNode {
	readonly role: string;
	readonly title?: string;
	readonly enabled?: boolean;
	readonly actions?: readonly string[];
	readonly children?: readonly MenuNode[];
	readonly cmdChar?: string;
	readonly cmdModifiers?: number;
	readonly frontmost?: boolean;
}

describe("invokeMenu #given a live native menu hierarchy #when an exact path is invoked #then every hop resolves and acts in order", () => {
	it("flattens transparent AXMenu containers and uses the preferred action", async () => {
		const menu = node("AXMenuBar", undefined, [
			node("AXMenuBarItem", "File", [node("AXMenu", undefined, [node("AXMenuItem", "Open", [])])]),
		]);
		const fake = fakeAccessibility(menu);

		const result = await invokeMenu(42, [" File ", "Open"], fake.accessibility);

		expect(result).toEqual({ resolvedPath: ["File", "Open"], action: "AXPress" });
		// The item is pressed directly, as its key equivalent would run it: the File menu never opens.
		expect(fake.performed).toEqual(["Open:AXPress"]);
		expect(fake.delays).toEqual([]);
	});
});

describe("invokeMenu #given duplicate exact titles #when resolving a hop #then ambiguity is refused", () => {
	const closeWindows = () =>
		node("AXMenuBar", undefined, [
			node("AXMenuBarItem", "File", [
				node("AXMenu", undefined, [item("Close Window", "W", 1, true), item("Close Window", "W", 0, false)]),
			]),
		]);

	it("reports the failed hop with each candidate's index, opens no menu and invokes neither item", async () => {
		const fake = fakeAccessibility(closeWindows());

		await expect(invokeMenu(42, ["File", "Close Window"], fake.accessibility)).rejects.toThrow(
			'invoke_menu: path segment 1 ("Close Window") is ambiguous: 2 items share this title ([0] shift+cmd+W, [1] cmd+W disabled); pass index to choose one; failed at hop 1',
		);
		expect(fake.performed).toEqual([]);
		expect(fake.delays).toEqual([]);
	});

	it("#when an index is given #then that occurrence is pressed", async () => {
		const menu = closeWindows();
		const fake = fakeAccessibility(menu);

		const result = await invokeMenu(42, ["File", "Close Window"], fake.accessibility, { index: 0 });

		expect(result).toEqual({ resolvedPath: ["File", "Close Window"], action: "AXPress" });
		expect(fake.pressed.map((pressed) => pressed.cmdModifiers)).toEqual([1]);
	});

	it("#when the index names no occurrence #then the candidates are listed and nothing is pressed", async () => {
		const fake = fakeAccessibility(closeWindows());

		await expect(invokeMenu(42, ["File", "Close Window"], fake.accessibility, { index: 2 })).rejects.toThrow(
			/has no occurrence at index 2: 2 items share this title \(\[0\] shift\+cmd\+W, \[1\] cmd\+W disabled\)/,
		);
		expect(fake.performed).toEqual([]);
	});
});

describe("invokeMenu #given an Option alternate (Finder's Move Item Here, which AppKit retitles while the menu is shown)", () => {
	const OPTION = 2;
	const editMenu = () =>
		node("AXMenuBar", undefined, [
			node("AXMenuBarItem", "Edit", [
				node("AXMenu", undefined, [
					item("Copy", "C", 0, true),
					item("Paste Item", "V", 0, true),
					item("Move Item Here", "V", OPTION, true),
				]),
			]),
		]);

	it("#when the path names its base item with an Option mark #then the alternate is pressed", async () => {
		const fake = fakeAccessibility(editMenu());

		await invokeMenu(42, ["Edit", "⌥Paste Item"], fake.accessibility);

		expect(fake.pressed.map((pressed) => pressed.title)).toEqual(["Move Item Here"]);
	});

	it("#when the base item has no Option alternate #then nothing is pressed and the failure says so", async () => {
		const fake = fakeAccessibility(editMenu());

		await expect(invokeMenu(42, ["Edit", "⌥Copy"], fake.accessibility)).rejects.toThrow("has no Option alternate");
		expect(fake.pressed.filter((pressed) => pressed.role === "AXMenuItem")).toEqual([]);
	});

	it("#when the path names the title shown with Option held #then the not-found failure points at the Option mark", async () => {
		const fake = fakeAccessibility(editMenu());

		await expect(invokeMenu(42, ["Edit", "Move 3 Items Here"], fake.accessibility)).rejects.toThrow(
			'prefix its base item with "⌥"',
		);
		expect(fake.pressed.filter((pressed) => pressed.role === "AXMenuItem")).toEqual([]);
	});
});

describe("invokeMenu #given a path whose last item opens a submenu (Safari's File > New Window with profiles)", () => {
	it("#when it is invoked #then it fails closed, names the submenu's items and presses nothing", async () => {
		const newWindow: MenuNode = {
			role: "AXMenuItem",
			title: "New Window",
			enabled: true,
			actions: ["AXPress", "AXCancel"],
			children: [node("AXMenu", undefined, [node("AXMenuItem", "Personal", []), node("AXMenuItem", "Work", [])])],
		};
		const menu = node("AXMenuBar", undefined, [
			node("AXMenuBarItem", "File", [node("AXMenu", undefined, [newWindow])]),
		]);
		const fake = fakeAccessibility(menu);

		await expect(invokeMenu(42, ["File", "New Window"], fake.accessibility)).rejects.toThrow(
			'invoke_menu: path segment 1 ("New Window") opens a submenu (Personal, Work); add one of its items to the path; failed at hop 1',
		);
		expect(fake.performed).toEqual([]);
	});
});

describe("ensureMainWindow #given a menu command bound to one of an app's two documents", () => {
	const menuBar = node("AXMenuBar", undefined, []);

	it("#when the other document is main #then the bound one is made main through AXMain alone", async () => {
		const fake = fakeAccessibility(menuBar, false, { windows: [71, 72], main: 71 });

		const changed = await ensureMainWindow(42, 72, true, fake.accessibility);

		expect(changed).toBe(true);
		expect(fake.mainWindow()).toBe(72);
		// No AXRaise and no activation: setting AXMain is the only write.
		expect(fake.performed).toEqual(["72:AXMain=true"]);
	});

	it("#when the bound document is already main #then nothing is written", async () => {
		const fake = fakeAccessibility(menuBar, false, { windows: [71, 72], main: 72 });

		await expect(ensureMainWindow(42, 72, true, fake.accessibility)).resolves.toBe(false);
		expect(fake.performed).toEqual([]);
	});

	it("#when the app keeps the other document main #then the command is refused after a bounded wait, naming both", async () => {
		const fake = fakeAccessibility(menuBar, false, { windows: [71, 72], main: 71, refuseMain: [72] });

		await expect(ensureMainWindow(42, 72, true, fake.accessibility)).rejects.toThrow(
			/window 72 is not the app's main window \(window 71 is\)/,
		);
		expect(fake.mainWindow()).toBe(71);
		expect(fake.delays.reduce((total, milliseconds) => total + milliseconds, 0)).toBeLessThanOrEqual(1_000);
	});

	it("#when the app is the person's front app #then its main window is left alone and the command is refused", async () => {
		const fake = fakeAccessibility(menuBar, true, { windows: [71, 72], main: 71 });

		await expect(ensureMainWindow(42, 72, false, fake.accessibility)).rejects.toThrow(
			/window 72 is not the app's main/,
		);
		expect(fake.performed).toEqual([]);
		expect(fake.mainWindow()).toBe(71);
	});

	it("#when the app reports no main window #then the command goes ahead untouched", async () => {
		const fake = fakeAccessibility(menuBar, false, { windows: [71, 72] });

		await expect(ensureMainWindow(42, 72, true, fake.accessibility)).resolves.toBe(false);
		expect(fake.performed).toEqual([]);
	});
});

describe("menuCommandIsWindowIndependent #given TextEdit's menu bar", () => {
	const textEdit = () =>
		fakeAccessibility(
			node("AXMenuBar", undefined, [
				node("AXMenuBarItem", "Apple", []),
				node("AXMenuBarItem", "TextEdit", []),
				node("AXMenuBarItem", "File", []),
				node("AXMenuBarItem", "Edit", []),
			]),
		).accessibility;

	it.each([
		[["File", "New"]],
		[["File", "Open…"]],
		[["File", "Open..."]],
		[["File", "Open Recent", "notes.txt"]],
		[["TextEdit", "Settings…"]],
		[["TextEdit", "Services", "Make New Sticky Note"]],
		[["Apple", "About This Mac"]],
	])("#when the path is %j #then the app carries it out whichever window is key", (path) => {
		expect(menuCommandIsWindowIndependent(42, path, textEdit())).toBe(true);
	});

	it.each([
		[["File", "Save…"]],
		[["File", "Close"]],
		[["File", "New", "File…"]],
		[["File", "New Tab"]],
		[["Edit", "Paste"]],
		[["Format", "Font", "Bold"]],
	])("#when the path is %j #then it acts on the key window", (path) => {
		expect(menuCommandIsWindowIndependent(42, path, textEdit())).toBe(false);
	});

	it("#when the app exposes no menu bar #then nothing is taken to be window-independent", () => {
		const accessibility = { ...textEdit(), elementAttribute: () => null };

		expect(menuCommandIsWindowIndependent(42, ["TextEdit", "Settings…"], accessibility)).toBe(false);
	});
});

describe("chooseMenuAction #given several native actions #when selecting one #then documented priority wins", () => {
	it("prefers AXPress, AXPick, AXShowMenu, then AXOpen", () => {
		expect(chooseMenuAction(["AXOpen", "AXShowMenu", "AXPick"])).toBe("AXPick");
		expect(chooseMenuAction(["AXOpen"])).toBe("AXOpen");
		expect(chooseMenuAction([])).toBeUndefined();
	});
});

describe("invokeMenu #given a background app whose menu item is disabled #when the path is invoked #then no menu is left open", () => {
	it("cancels the menu it opened and says the app being in the background is why", async () => {
		const menu = node("AXMenuBar", undefined, [
			node("AXMenuBarItem", "Edit", [node("AXMenu", undefined, [item("Select All", "A", 0, false)])]),
		]);
		const fake = fakeAccessibility(menu, false);

		await expect(invokeMenu(42, ["Edit", "Select All"], fake.accessibility)).rejects.toThrow(
			/"Select All"\) is disabled: the app is in the background/,
		);
		// The disabled item is refused before any menu opens, so the app never enters menu tracking.
		expect(fake.performed).toEqual([]);
	});
});

describe("findMenuKeyEquivalent #given menu items publishing their key equivalents #when a Command chord is looked up", () => {
	const menu = node("AXMenuBar", undefined, [
		node("AXMenuBarItem", "File", [
			node("AXMenu", undefined, [item("Save", "S", 0, false), item("Save As…", "S", 1, false)]),
		]),
		node("AXMenuBarItem", "Edit", [node("AXMenu", undefined, [item("Select All", "A", 0, false)])]),
		node("AXMenuBarItem", "Format", [
			node("AXMenu", undefined, [
				{ ...node("AXMenuItem", "Font", [node("AXMenu", undefined, [item("Bold", "B", 0, true)])]) },
			]),
		]),
	]);

	it("#then it names the item, its path and whether it is enabled, without opening a menu", () => {
		const fake = fakeAccessibility(menu, false);

		expect(findMenuKeyEquivalent(42, "a", ["cmd"], fake.accessibility)).toEqual({
			path: ["Edit", "Select All"],
			enabled: false,
		});
		expect(findMenuKeyEquivalent(42, "b", ["command"], fake.accessibility)).toEqual({
			path: ["Format", "Font", "Bold"],
			enabled: true,
		});
		expect(fake.performed).toEqual([]);
	});

	it("#then the modifiers must match exactly, so Cmd+S and Shift+Cmd+S are different items", () => {
		const fake = fakeAccessibility(menu, false);

		expect(findMenuKeyEquivalent(42, "s", ["cmd"], fake.accessibility)?.path).toEqual(["File", "Save"]);
		expect(findMenuKeyEquivalent(42, "s", ["shift", "cmd"], fake.accessibility)?.path).toEqual(["File", "Save As…"]);
		expect(findMenuKeyEquivalent(42, "s", ["option", "cmd"], fake.accessibility)).toBeUndefined();
		expect(findMenuKeyEquivalent(42, "a", ["shift"], fake.accessibility)).toBeUndefined();
	});
});

describe("planBackgroundKeyEquivalent #given a Command chord for an app in the background", () => {
	const disabled = (path: string[]) => ({ path, enabled: false });

	it("#when the app is the active one #then real keys are sent as usual", () => {
		expect(
			planBackgroundKeyEquivalent({
				frontmost: true,
				key: "s",
				modifiers: ["cmd"],
				item: disabled(["File", "Save"]),
			}),
		).toEqual({ kind: "keys" });
	});

	it("#when the chord matches an enabled item #then that item is pressed through accessibility", () => {
		expect(
			planBackgroundKeyEquivalent({
				frontmost: false,
				key: "b",
				modifiers: ["cmd"],
				item: { path: ["Format", "Font", "Bold"], enabled: true },
			}),
		).toEqual({ kind: "menu", path: ["Format", "Font", "Bold"] });
	});

	it("#when Select All, Copy or Paste is disabled #then the field itself is used through accessibility", () => {
		const plan = (key: string) =>
			planBackgroundKeyEquivalent({ frontmost: false, key, modifiers: ["cmd"], item: disabled(["Edit", key]) }).kind;
		expect([plan("a"), plan("c"), plan("v")]).toEqual(["select-all", "copy-selection", "paste-text"]);
	});

	it("#when any other window command is disabled #then it is refused instead of reported as done", () => {
		const plan = planBackgroundKeyEquivalent({
			frontmost: false,
			key: "s",
			modifiers: ["cmd"],
			item: disabled(["File", "Save"]),
		});
		expect(plan.kind).toBe("refuse");
		expect(plan.kind === "refuse" ? plan.message : "").toContain("File > Save is disabled");
	});

	it("#when no menu item owns the chord #then real keys are sent", () => {
		expect(planBackgroundKeyEquivalent({ frontmost: false, key: "k", modifiers: ["cmd"], item: undefined })).toEqual({
			kind: "keys",
		});
	});

	it("#when background Undo has no matching menu command #then it refuses rather than posting an unverified chord", () => {
		const plan = planBackgroundKeyEquivalent({
			frontmost: false,
			key: "z",
			modifiers: ["cmd"],
			item: undefined,
		});

		expect(plan.kind).toBe("refuse");
	});

	it("#when Undo has an enabled menu command #then the real app command remains available", () => {
		expect(
			planBackgroundKeyEquivalent({
				frontmost: false,
				key: "z",
				modifiers: ["cmd"],
				item: { path: ["Edit", "Undo Typing"], enabled: true },
			}),
		).toEqual({ kind: "menu", path: ["Edit", "Undo Typing"] });
	});
});

describe("invokeWindowMenu #given a window command for an app behind the person's", () => {
	/** File > Save (Cmd+S), whose state the test changes the way an app does once told it is active. */
	function saveMenu(
		enabled: boolean,
		title = "Save",
	): { readonly save: { enabled: boolean; title: string } & MenuNode; readonly menu: MenuNode } {
		const save = {
			role: "AXMenuItem",
			title,
			enabled,
			actions: ["AXPress"],
			children: [],
			cmdChar: "S",
			cmdModifiers: 0,
		};
		return {
			save,
			menu: node("AXMenuBar", undefined, [node("AXMenuBarItem", "File", [node("AXMenu", undefined, [save])])]),
		};
	}

	/**
	 * Stands in for MacOSInputController.withWindowCommand: an app `behind` the person's is told it is active
	 * when the command wants that; the person's own frontmost app is told nothing.
	 */
	function runner(
		onActivate: () => void = () => undefined,
		behind = true,
	): {
		readonly run: WindowMenuRunner;
		readonly asked: boolean[];
	} {
		const asked: boolean[] = [];
		return {
			asked,
			run: async (wantsActivation, command) => {
				const wanted = wantsActivation();
				asked.push(wanted);
				const activate = wanted && behind;
				if (activate) {
					onActivate();
				}
				return await command(activate);
			},
		};
	}

	it("#when the item is disabled only because the app is in the background #then the app is told it is active and the item is pressed", async () => {
		const { save, menu } = saveMenu(false);
		const fake = fakeAccessibility(menu, false);
		const { run, asked } = runner(() => {
			save.enabled = true;
		});

		const result = await invokeWindowMenu(42, ["File", "Save"], run, fake.accessibility);

		expect(asked).toEqual([true]);
		expect(result).toEqual({ resolvedPath: ["File", "Save"], action: "AXPress" });
		expect(fake.performed).toEqual(["Save:AXPress"]);
	});

	it("#when the app enables the item a little after it is told it is active #then the press waits for it", async () => {
		const { save, menu } = saveMenu(false);
		const fake = fakeAccessibility(menu, false);
		let waits = 0;
		const accessibility: MenuAccessibility = {
			...fake.accessibility,
			delay: async () => {
				waits += 1;
				if (waits === 3) {
					save.enabled = true;
				}
			},
		};

		await invokeWindowMenu(42, ["File", "Save"], runner().run, accessibility);

		expect(waits).toBe(3);
		expect(fake.performed).toEqual(["Save:AXPress"]);
	});

	it("#when the item stays disabled even with the app told it is active #then it is refused after a bounded wait and nothing is pressed", async () => {
		const { menu } = saveMenu(false);
		const fake = fakeAccessibility(menu, false);

		await expect(invokeWindowMenu(42, ["File", "Save"], runner().run, fake.accessibility)).rejects.toThrow(
			/"Save"\) is disabled/,
		);

		expect(fake.performed).toEqual([]);
		expect(fake.delays.length).toBeGreaterThan(0);
		expect(fake.delays.reduce((total, milliseconds) => total + milliseconds, 0)).toBeLessThanOrEqual(2_000);
	});

	it("#when the item reads enabled in the background #then the app is still told it is active first, since that flag is only what it last validated", async () => {
		const { menu } = saveMenu(true);
		const fake = fakeAccessibility(menu, false);
		const { run, asked } = runner();

		await invokeWindowMenu(42, ["File", "Save"], run, fake.accessibility);

		expect(asked).toEqual([true]);
		expect(fake.performed).toEqual(["Save:AXPress"]);
		expect(fake.delays).toEqual([]);
	});

	it("#when the app is the person's frontmost one and the item is disabled #then it is refused at once, with no wait", async () => {
		const { menu } = saveMenu(false);
		const fake = fakeAccessibility(menu, true);
		const { run } = runner(() => undefined, false);

		await expect(invokeWindowMenu(42, ["File", "Save"], run, fake.accessibility)).rejects.toThrow(
			/"Save"\) is disabled; failed at hop 1/,
		);

		expect(fake.performed).toEqual([]);
		expect(fake.delays).toEqual([]);
	});

	it("#when telling the app it is active retitles the item (Save… becomes Save) #then it is found and pressed under its new title", async () => {
		const { save, menu } = saveMenu(false, "Save…");
		const fake = fakeAccessibility(menu, false);
		const { run } = runner(() => {
			save.title = "Save";
			save.enabled = true;
		});

		const result = await invokeWindowMenu(42, ["File", "Save"], run, fake.accessibility);

		expect(result.resolvedPath).toEqual(["File", "Save"]);
		expect(fake.performed).toEqual(["Save:AXPress"]);
	});

	it("#when the app has no such menu #then no activation is asked for and the path is refused", async () => {
		const { menu } = saveMenu(true);
		const fake = fakeAccessibility(menu, false);
		const { run, asked } = runner();

		await expect(invokeWindowMenu(42, ["Window", "Zoom"], run, fake.accessibility)).rejects.toThrow(
			/"Window"\) was not found/,
		);

		expect(asked).toEqual([false]);
	});

	it("#when a chord's item turns enabled and retitled a moment after activation #then the wait finds it by its key", async () => {
		const { save, menu } = saveMenu(false, "Save…");
		const fake = fakeAccessibility(menu, false);
		let waits = 0;
		const accessibility: MenuAccessibility = {
			...fake.accessibility,
			delay: async () => {
				waits += 1;
				if (waits === 2) {
					save.title = "Save";
					save.enabled = true;
				}
			},
		};

		const item = await waitForKeyEquivalentEnabled(42, "s", ["cmd"], accessibility);

		expect(item).toEqual({ path: ["File", "Save"], enabled: true });
		expect(waits).toBe(2);
	});
});

describe("invokeMenu #given a leaf that only opens (no press action) #when the path is invoked #then the menus are walked hop by hop", () => {
	it("falls back to opening each hop when the item cannot be pressed directly", async () => {
		const open: MenuNode = { role: "AXMenuItem", title: "Recent", enabled: true, actions: ["AXOpen"], children: [] };
		const menu = node("AXMenuBar", undefined, [node("AXMenuBarItem", "File", [node("AXMenu", undefined, [open])])]);
		const fake = fakeAccessibility(menu);

		const result = await invokeMenu(42, ["File", "Recent"], fake.accessibility);

		expect(result.action).toBe("AXOpen");
		expect(fake.performed).toEqual(["File:AXPress", "Recent:AXOpen"]);
	});
});

function node(role: string, title: string | undefined, children: readonly MenuNode[]): MenuNode {
	return { role, ...(title === undefined ? {} : { title }), enabled: true, actions: ["AXPress"], children };
}

function item(title: string, cmdChar: string, cmdModifiers: number, enabled: boolean): MenuNode {
	return { role: "AXMenuItem", title, enabled, actions: ["AXPress"], children: [], cmdChar, cmdModifiers };
}

interface WindowsSpec {
	readonly windows: readonly number[];
	readonly main?: number;
	/** Windows the app will not make main (a panel, or an app that ignores AXMain). */
	readonly refuseMain?: readonly number[];
}

function fakeAccessibility(
	menuBar: MenuNode,
	frontmost = true,
	windowsSpec: WindowsSpec = { windows: [] },
): {
	readonly accessibility: MenuAccessibility;
	readonly performed: string[];
	readonly pressed: MenuNode[];
	readonly delays: number[];
	readonly mainWindow: () => number | undefined;
} {
	const application: MenuNode = { role: "AXApplication", frontmost };
	const performed: string[] = [];
	const pressed: MenuNode[] = [];
	const delays: number[] = [];
	const windows = new Map(windowsSpec.windows.map((id) => [id, { role: "AXWindow", windowId: id }] as const));
	let main = windowsSpec.main;
	const reference = (value: object): AXUIElementRef => value;
	return {
		performed,
		pressed,
		delays,
		mainWindow: () => main,
		accessibility: {
			createApplication: () => reference(application),
			elementAttribute: (element, attribute) => {
				if (element !== application) return null;
				if (attribute === "AXMenuBar") return reference(menuBar);
				const mainWindow = main === undefined ? undefined : windows.get(main);
				return attribute === "AXMainWindow" && mainWindow !== undefined ? reference(mainWindow) : null;
			},
			windows: () => [...windows.values()].map(reference),
			windowId: (element) => (element as { readonly windowId?: number }).windowId,
			makeMain: (element) => {
				const id = (element as { readonly windowId?: number }).windowId;
				performed.push(`${id}:AXMain=true`);
				if (id !== undefined && !windowsSpec.refuseMain?.includes(id)) {
					main = id;
				}
				return true;
			},
			copyChildren: (element) => ((element as MenuNode).children ?? []).map(reference),
			stringAttribute: (element, attribute) => {
				const item = element as MenuNode;
				if (attribute === "AXMenuItemCmdChar") {
					return item.cmdChar ?? null;
				}
				return attribute === "AXRole" ? item.role : attribute === "AXTitle" ? (item.title ?? null) : null;
			},
			booleanAttribute: (element, attribute) => {
				const item = element as MenuNode;
				if (attribute === "AXFrontmost") {
					return item.frontmost ?? null;
				}
				return attribute === "AXEnabled" ? (item.enabled ?? null) : null;
			},
			numberAttribute: (element, attribute) =>
				attribute === "AXMenuItemCmdModifiers" ? ((element as MenuNode).cmdModifiers ?? null) : null,
			actionNames: (element) => [...((element as MenuNode).actions ?? [])],
			perform: (element, action) => {
				pressed.push(element as MenuNode);
				performed.push(`${(element as MenuNode).title ?? (element as MenuNode).role}:${action}`);
			},
			release: () => undefined,
			delay: async (milliseconds) => {
				delays.push(milliseconds);
			},
		},
	};
}
