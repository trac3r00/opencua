import { type AXTreeElement, type AppState, normalizeAxTree } from "@opencua/core";
import type { FakeGuardedComputer } from "./protocol-test-harness.js";

/**
 * Trees and observation headers shaped like the ones three real apps answered in a recorded benchmark (TextEdit's
 * Save sheet, a Finder list window, Reminders with a long list), for tests that measure what a reply costs a model.
 * Ids start at 1000 so they never collide with the fake computer's own elements.
 */
export interface AppFixture {
	readonly name: string;
	readonly elements: AXTreeElement[];
	/** Where the window is and how large its image is; undefined for an app-level read, which has no window. */
	readonly window?: { readonly id: number; readonly bounds: readonly [number, number, number, number] };
	readonly state: Partial<AppState>;
}

/** Has the fake computer show `fixture` as the app it answers for, its tree normalized as the native computer's walk is. */
export function showFixture(computer: FakeGuardedComputer, fixture: AppFixture): void {
	computer.extraElements.push(...normalizeAxTree(fixture.elements));
	computer.stateExtras = fixture.state;
	if (fixture.window === undefined) {
		computer.windowless = true;
		return;
	}
	const [x, y, width, height] = fixture.window.bounds;
	computer.windowId = fixture.window.id;
	computer.windowBounds = { x, y, width, height };
	computer.screenshotSize = { width, height };
}

const DISPLAYS = [
	{ id: 3, isMain: true, x: 0, y: 0, width: 2560, height: 1440, scaleFactor: 1 },
	{ id: 2, isMain: false, x: 2560, y: 0, width: 2560, height: 1440, scaleFactor: 1 },
];
const DISPLAY = { width: 2560, height: 1440, scaleFactor: 1, id: 3, isMain: true, x: 0, y: 0 };

class Tree {
	readonly elements: AXTreeElement[] = [];
	private next = 1000;

	add(
		role: string,
		label: string | null,
		frame: readonly [number, number, number, number],
		more: { readonly value?: string | null; readonly actions?: string[]; readonly children?: number[] } = {},
	): number {
		const id = this.next;
		this.next += 1;
		this.elements.push({
			id,
			role,
			label,
			value: more.value ?? null,
			frame: { x: frame[0], y: frame[1], width: frame[2], height: frame[3] },
			actions: more.actions ?? [],
			children: more.children ?? [],
		});
		return id;
	}

	/** A container: it comes before its children in walk order and lists the ids `build` returns. */
	parent(role: string, label: string | null, frame: readonly [number, number, number, number], build: () => number[]) {
		const index = this.elements.length;
		const id = this.next;
		this.next += 1;
		this.elements.push({
			id,
			role,
			label,
			value: null,
			frame: { x: frame[0], y: frame[1], width: frame[2], height: frame[3] },
			actions: [],
			children: [],
		});
		const children = build();
		const placed = this.elements[index];
		if (placed !== undefined) {
			placed.children = children;
		}
		return id;
	}
}

function windowCandidate(
	id: number,
	title: string,
	bounds: readonly [number, number, number, number],
	displayId?: number,
) {
	return {
		id,
		title,
		bounds: { x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3] },
		...(displayId === undefined ? {} : { displayId, displayIds: [displayId] }),
	};
}

function header(windowId: number, title: string): Partial<AppState> {
	return {
		frontmost: false,
		observationKey: `9:[true,${windowId},false,null,30,250]`,
		display: DISPLAY,
		displays: DISPLAYS,
		contentKind: "ax",
		windowDisplayId: 3,
		windowDisplayIds: [3],
		windowId,
		windowTitle: title,
	};
}

const SAVE_SIDEBAR = [
	"Recents",
	"Applications",
	"Desktop",
	"Documents",
	"Downloads",
	"Developer",
	"iCloud Drive",
	"Shared",
	"CMS-MBP",
	"Macintosh HD",
	"Network",
	"Red",
	"Orange",
	"Work",
];
const SAVE_FILES = [
	["bench", "Today at 9:41 AM", "--", "Folder"],
	["docs", "Yesterday at 4:12 PM", "--", "Folder"],
	["evidence", "Dec 2, 2026 at 11:05 AM", "--", "Folder"],
	["live", "Dec 1, 2026 at 8:30 PM", "--", "Folder"],
	["max-build", "Nov 30, 2026 at 2:14 PM", "--", "Folder"],
	["omo.jsonc", "Yesterday at 9:53 AM", "657 bytes", "Document"],
	["omo.jsonc.bak.2026-12-04T14-53-04-201Z", "Yesterday at 9:53 AM", "640 bytes", "Document"],
	["plans", "Nov 28, 2026 at 10:02 AM", "--", "Folder"],
	["qa", "Nov 27, 2026 at 6:45 PM", "--", "Folder"],
	["scratch", "Today at 8:02 AM", "--", "Folder"],
	["ulw-loop", "Nov 20, 2026 at 1:11 PM", "--", "Folder"],
	["ulw-research", "Nov 23, 2026 at 12:58 AM", "--", "Folder"],
	["vendor-lead", "Nov 18, 2026 at 3:33 PM", "--", "Folder"],
	["work", "Today at 9:40 AM", "--", "Folder"],
] as const;

/** TextEdit's Save sheet, expanded: name and tag fields, a sidebar, a file list, and the buttons. */
export function textEditSaveSheet(): AppFixture {
	const tree = new Tree();
	tree.parent("AXSheet", null, [0, 0, 880, 448], () => [
		tree.add("AXStaticText", null, [318, 22, 76, 16], { value: "Save As:" }),
		tree.add("AXTextField", null, [402, 19, 232, 26], { value: "Untitled", actions: ["AXShowMenu", "AXConfirm"] }),
		tree.add("AXStaticText", null, [352, 60, 42, 16], { value: "Tags:" }),
		tree.add("AXTextField", "tag editor", [402, 55, 232, 27], { value: "", actions: ["AXShowMenu", "AXConfirm"] }),
		tree.add("AXButton", "collapse", [640, 20, 24, 24], { actions: ["AXPress"] }),
		tree.add("AXButton", "back", [176, 98, 28, 24], { actions: ["AXPress"] }),
		tree.add("AXButton", "forward", [206, 98, 28, 24], { actions: ["AXPress"] }),
		tree.add("AXMenuButton", "View", [244, 98, 44, 24], { actions: ["AXPress", "AXShowMenu"] }),
		tree.add("AXMenuButton", "group", [294, 98, 44, 24], { actions: ["AXPress", "AXShowMenu"] }),
		tree.add("AXPopUpButton", "Where:", [352, 98, 260, 24], { value: ".omo", actions: ["AXPress", "AXShowMenu"] }),
		tree.add("AXTextField", "search", [667, 96, 194, 27], { actions: ["AXShowMenu", "AXConfirm"] }),
		tree.parent("AXScrollArea", null, [0, 132, 168, 262], () => [
			tree.parent("AXOutline", "sidebar", [0, 132, 168, 262], () =>
				SAVE_SIDEBAR.map((name, row) =>
					tree.parent("AXRow", null, [0, 132 + row * 24, 168, 24], () => [
						tree.parent("AXCell", null, [8, 132 + row * 24, 152, 24], () => [
							tree.add("AXStaticText", null, [32, 136 + row * 24, 120, 16], { value: name }),
						]),
					]),
				),
			),
		]),
		tree.parent("AXScrollArea", null, [169, 132, 711, 262], () => [
			tree.parent("AXOutline", "list view", [169, 132, 711, 262], () =>
				SAVE_FILES.map(([name, modified, size, kind], row) =>
					tree.parent("AXRow", null, [169, 156 + row * 20, 711, 20], () => [
						tree.parent("AXCell", null, [176, 156 + row * 20, 330, 20], () => [
							tree.add("AXTextField", null, [200, 158 + row * 20, 300, 16], {
								value: name,
								actions: ["AXOpen", "AXShowMenu", "AXConfirm"],
							}),
						]),
						tree.add("AXStaticText", null, [510, 158 + row * 20, 170, 16], { value: modified }),
						tree.add("AXStaticText", null, [684, 158 + row * 20, 80, 16], { value: size }),
						tree.add("AXStaticText", null, [768, 158 + row * 20, 100, 16], { value: kind }),
					]),
				),
			),
		]),
		tree.add("AXStaticText", null, [300, 410, 86, 16], { value: "File Format:" }),
		tree.add("AXPopUpButton", "File Format:", [392, 406, 220, 24], {
			value: "Rich Text Document",
			actions: ["AXPress", "AXShowMenu"],
		}),
		tree.add("AXButton", "New Folder", [16, 408, 96, 24], { actions: ["AXPress"] }),
		tree.add("AXButton", "Cancel", [700, 408, 76, 24], { actions: ["AXPress"] }),
		tree.add("AXButton", "Save", [784, 408, 76, 24], { actions: ["AXPress"] }),
	]);
	// Every window the app ever showed that the WindowServer still lists, as the bench session's replies carried them.
	const leftovers = [46170, 46075, 45887, 46656, 46495].flatMap((id, index) => [
		windowCandidate(id, "Save", [200, 201, 880, 448], 3),
		windowCandidate(id - 4 - index, index % 2 === 0 ? "Untitled" : "Harbor Lights", [338, 133, 603, 505], 3),
	]);
	return {
		name: "TextEdit Save sheet",
		elements: tree.elements,
		window: { id: 46676, bounds: [200, 201, 880, 448] },
		state: {
			...header(46676, "Save"),
			overlays: [
				{ elementId: 1000, role: "AXSheet", title: "save", frame: { x: 0, y: 0, width: 880, height: 448 } },
			],
			windowCandidates: [
				windowCandidate(46676, "Save", [200, 201, 880, 448], 3),
				windowCandidate(46667, "Harbor Lights", [338, 133, 603, 505], 3),
				...leftovers,
				windowCandidate(44939, "bench-sentence.rtf", [338, 133, 603, 505], 3),
				windowCandidate(36112, "", [1050, 388, 460, 183], 3),
				windowCandidate(35120, "", [3720, 988, 460, 183], 2),
				windowCandidate(35090, "Save Panel Accessory View", [4395, 1181, 725, 64], 2),
				windowCandidate(35115, "Save Panel Accessory View", [3665, 1191, 725, 64], 2),
				windowCandidate(25085, "", [0, 1440, 53, 48]),
				windowCandidate(24900, "Winter Retreat Meeting Notes", [338, 133, 603, 505], 3),
			],
		},
	};
}

const FINDER_SIDEBAR = [
	"AirDrop",
	"Recents",
	"Applications",
	"Desktop",
	"Documents",
	"Downloads",
	"Developer",
	"Pictures",
	"Movies",
	"Music",
	"iCloud Drive",
	"Shared",
	"CMS-MBP",
	"Macintosh HD",
	"Network",
	"Red",
	"Orange",
	"Yellow",
	"Green",
	"Blue",
	"Purple",
	"All Tags…",
];

/** A Finder list window on a folder of 40 files: about half of its rows lie below the window's last visible row. */
export function finderListWindow(): AppFixture {
	const tree = new Tree();
	tree.parent("AXWindow", "bench-files", [0, 0, 920, 505], () => [
		tree.add("AXButton", null, [7, 6, 14, 16], { actions: ["AXPress"] }),
		tree.add("AXButton", null, [27, 6, 14, 16], { actions: ["AXPress"] }),
		tree.add("AXButton", null, [47, 6, 14, 16], { actions: ["AXPress"] }),
		tree.parent("AXToolbar", null, [0, 0, 920, 52], () => [
			tree.add("AXButton", "Back", [196, 12, 32, 28], { actions: ["AXPress"] }),
			tree.add("AXButton", "Forward", [230, 12, 32, 28], { actions: ["AXPress"] }),
			tree.add("AXStaticText", null, [276, 18, 120, 16], { value: "bench-files" }),
			tree.add("AXRadioGroup", "View", [560, 12, 132, 28]),
			tree.add("AXMenuButton", "Group", [700, 12, 44, 28], { actions: ["AXPress", "AXShowMenu"] }),
			tree.add("AXButton", "Share", [750, 12, 32, 28], { actions: ["AXPress", "AXShowMenu"] }),
			tree.add("AXButton", "Edit Tags", [786, 12, 32, 28], { actions: ["AXPress"] }),
			tree.add("AXMenuButton", "Action", [822, 12, 44, 28], { actions: ["AXPress", "AXShowMenu"] }),
			tree.add("AXButton", "Search", [872, 12, 32, 28], { actions: ["AXPress"] }),
		]),
		tree.parent("AXScrollArea", null, [0, 52, 180, 453], () => [
			tree.parent("AXOutline", "sidebar", [0, 52, 180, 453], () =>
				FINDER_SIDEBAR.map((name, row) =>
					tree.parent("AXRow", null, [0, 60 + row * 24, 180, 24], () => [
						tree.parent("AXCell", null, [8, 60 + row * 24, 164, 24], () => [
							tree.add("AXStaticText", null, [34, 64 + row * 24, 130, 16], { value: name }),
						]),
					]),
				),
			),
		]),
		tree.parent("AXScrollArea", null, [181, 52, 739, 431], () => [
			tree.parent("AXOutline", "list view", [181, 76, 739, 407], () =>
				Array.from({ length: 40 }, (_unused, row) =>
					tree.parent("AXRow", null, [181, 76 + row * 20, 739, 20], () => [
						tree.parent("AXCell", null, [190, 76 + row * 20, 380, 20], () => [
							tree.add("AXTextField", null, [214, 78 + row * 20, 340, 16], {
								value: `report-${String(row + 1).padStart(2, "0")}-quarterly-summary.txt`,
								actions: ["AXOpen", "AXShowMenu", "AXConfirm"],
							}),
						]),
						tree.add("AXStaticText", null, [574, 78 + row * 20, 170, 16], {
							value: `Dec ${(row % 28) + 1}, 2026 at ${(row % 12) + 1}:${String((row * 7) % 60).padStart(2, "0")} PM`,
						}),
						tree.add("AXStaticText", null, [748, 78 + row * 20, 70, 16], { value: `${row * 3 + 1} KB` }),
						tree.add("AXStaticText", null, [822, 78 + row * 20, 90, 16], { value: "Plain Text" }),
					]),
				),
			),
		]),
		tree.add("AXStaticText", null, [181, 485, 739, 18], { value: "40 items, 212.4 GB available" }),
	]);
	return {
		name: "Finder list window",
		elements: tree.elements,
		window: { id: 45517, bounds: [338, 133, 920, 505] },
		state: {
			...header(45517, "bench-files"),
			windowCandidates: [
				windowCandidate(45517, "bench-files", [338, 133, 920, 505], 3),
				windowCandidate(46544, "", [0, 1440, 0, 0]),
				windowCandidate(44102, "Downloads", [420, 180, 920, 436], 3),
				windowCandidate(20311, "", [0, 0, 2560, 1440], 3),
				windowCandidate(20315, "", [2560, 0, 2560, 1440], 2),
			],
		},
	};
}

/** The raw names Reminders gives a row's custom actions, each listed twice, as its replies in the bench carried them. */
const customActions = (...names: readonly string[]): string[] =>
	[...names, ...names].map((name) => `Name:${name}\nTarget:0x0\nSelector:(null)`);

const REMINDER_LISTS = ["Reminders", "Family", "Work", "Groceries", "Travel", "Bills", "Reading", "OpenCUA Bench"];

/** Reminders showing All: 61 reminders in one list, most of them below the window's last visible row. */
export function remindersAllList(): AppFixture {
	const tree = new Tree();
	tree.parent("AXWindow", "Reminders", [0, 0, 1280, 1344], () => [
		tree.add("AXButton", null, [19, 19, 14, 16], { actions: ["AXPress"] }),
		tree.add("AXButton", null, [39, 19, 14, 16], { actions: ["AXPress"] }),
		tree.add("AXButton", null, [59, 19, 14, 16], { actions: ["AXPress"] }),
		tree.add("AXTextField", "Search", [18, 58, 248, 30], { actions: ["AXShowMenu", "AXConfirm"] }),
		...["Today, 2 reminders", "Scheduled, 9 reminders", "All, 61 reminders", "Flagged, 0 reminders", "Completed"].map(
			(label, index) =>
				tree.add("AXButton", label, [18 + (index % 2) * 128, 100 + Math.floor(index / 2) * 72, 120, 64], {
					actions: ["AXShowMenu"],
				}),
		),
		tree.parent("AXOutline", "My Lists", [10, 330, 264, 420], () =>
			REMINDER_LISTS.flatMap((name, row) => [
				tree.parent(
					"AXCell",
					`${name}, ${row + 3} reminders, List badge, Blue`,
					[10, 360 + row * 36, 264, 36],
					() => [
						tree.add("AXUnknown", `${name}, ${row + 3} reminders, List badge, Blue`, [
							18,
							362 + row * 36,
							248,
							32,
						]),
						tree.add("AXStaticText", String(row + 3), [236, 370 + row * 36, 24, 16], { value: String(row + 3) }),
					],
				),
			]),
		),
		tree.add("AXButton", "Add List", [18, 1300, 90, 28], { actions: ["AXPress"] }),
		tree.add("AXStaticText", "All", [300, 60, 200, 40], { value: "All" }),
		tree.add("AXButton", "Add Reminder", [1220, 14, 36, 28], { actions: ["AXPress"] }),
		tree.add("AXButton", "Share", [1180, 14, 36, 28], { actions: ["AXPress", "AXShowMenu"] }),
		tree.parent("AXList", "All", [284, 110, 996, 1234], () =>
			Array.from({ length: 61 }, (_unused, row) =>
				tree.parent(
					"AXCell",
					`Incomplete, Reminder ${row + 1}: call the supplier back`,
					[284, 120 + row * 44, 996, 44],
					() => [
						tree.parent(
							"AXGroup",
							`Incomplete, Reminder ${row + 1}: call the supplier back`,
							[296, 122 + row * 44, 972, 40],
							() => [
								tree.add("AXCheckBox", "Incomplete", [300, 132 + row * 44, 20, 20], { actions: ["AXPress"] }),
								tree.add("AXTextField", null, [332, 130 + row * 44, 880, 22], {
									value: `Reminder ${row + 1}: call the supplier back`,
									actions: ["AXShowMenu", "AXConfirm"],
								}),
							],
						),
					],
				),
			),
		),
	]);
	for (const element of tree.elements) {
		if (element.role !== "AXCell") continue;
		element.actions = element.label?.startsWith("Incomplete")
			? ["AXPress", ...customActions("Move Down", "Move To Bottom")]
			: customActions("Customize info and appearance", "Pin List");
	}
	return {
		name: "Reminders All list",
		elements: tree.elements,
		window: { id: 45261, bounds: [1280, 31, 1280, 1344] },
		state: {
			...header(45261, "Reminders"),
			windowCandidates: [
				windowCandidate(46954, "", [2387, 128, 138, 282], 3),
				windowCandidate(45406, "", [0, 1440, 284, 26]),
				windowCandidate(45393, "", [0, 1440, 284, 26]),
				windowCandidate(45364, "", [0, 1440, 284, 26]),
				windowCandidate(45276, "", [0, 940, 64, 64], 3),
				windowCandidate(45261, "Reminders", [1280, 31, 1280, 1344], 3),
				windowCandidate(45802, "Window", [1600, 271, 228, 84], 3),
			],
			systemPrompts: [
				{
					owner: "UserNotificationCenter",
					ownerPid: 612,
					title: "",
					kind: "system-alert",
					windowId: 45109,
					bounds: { x: 2180, y: 40, width: 360, height: 96 },
				},
			],
		},
	};
}

const MENUS: Readonly<Record<string, readonly string[]>> = {
	TextEdit: ["About TextEdit", "Settings…", "Services", "Hide TextEdit", "Hide Others", "Show All", "Quit TextEdit"],
	File: [
		"New",
		"Open…",
		"Open Recent",
		"Close",
		"Save…",
		"Duplicate",
		"Rename…",
		"Move To…",
		"Revert To",
		"Export as PDF…",
		"Share…",
		"Show Properties",
		"Page Setup…",
		"Print…",
	],
	Edit: [
		"Undo",
		"Redo",
		"Cut",
		"Copy",
		"Paste",
		"Paste and Match Style",
		"Delete",
		"Complete",
		"Select All",
		"Insert",
		"Add Link…",
		"Find",
		"Spelling and Grammar",
		"Substitutions",
		"Transformations",
		"Speech",
		"Start Dictation…",
		"Emoji & Symbols",
	],
	Format: [
		"Font",
		"Text",
		"Make Plain Text",
		"Prevent Editing",
		"Wrap to Page",
		"Allow Hyphenation",
		"Make Layout Vertical",
		"List…",
		"Table…",
	],
	View: ["Show Tab Bar", "Show All Tabs", "Actual Size", "Zoom In", "Zoom Out", "Enter Full Screen"],
	Window: [
		"Minimize",
		"Zoom",
		"Fill",
		"Center",
		"Move & Resize",
		"Full Screen Tile",
		"Bring All to Front",
		"Untitled",
	],
	Help: ["Search", "TextEdit Help"],
};
const SUBMENUS: Readonly<Record<string, readonly string[]>> = {
	Font: [
		"Show Fonts",
		"Bold",
		"Italic",
		"Underline",
		"Outline",
		"Styles…",
		"Bigger",
		"Smaller",
		"Kern",
		"Ligatures",
		"Baseline",
		"Character Shape",
		"Show Colors",
		"Copy Style",
		"Paste Style",
	],
	Text: [
		"Align Left",
		"Center",
		"Justify",
		"Align Right",
		"Writing Direction",
		"Show Ruler",
		"Copy Ruler",
		"Paste Ruler",
		"Spacing…",
	],
	Find: ["Find…", "Find and Replace…", "Find Next", "Find Previous", "Use Selection for Find", "Jump to Selection"],
	"Spelling and Grammar": [
		"Show Spelling and Grammar",
		"Check Document Now",
		"Check Spelling While Typing",
		"Check Grammar With Spelling",
		"Correct Spelling Automatically",
	],
	Substitutions: [
		"Show Substitutions",
		"Smart Copy/Paste",
		"Smart Quotes",
		"Smart Dashes",
		"Smart Links",
		"Data Detectors",
		"Text Replacement",
	],
	Transformations: ["Make Upper Case", "Make Lower Case", "Capitalize"],
	"Move & Resize": [
		"Left",
		"Right",
		"Top",
		"Bottom",
		"Left & Right",
		"Right & Left",
		"Top & Bottom",
		"Bottom & Top",
		"Quarters",
		"Return to Previous Size",
	],
	Services: ["No Services Apply", "Services Settings…"],
	"Open Recent": ["bench-sentence.rtf", "Harbor Lights.rtf", "Winter Retreat Meeting Notes.rtf", "Clear Menu"],
};

/** An app-level read of TextEdit: its whole menu bar and no window, as `app_only` with `include_menu_bar` answers. */
export function textEditMenuBar(): AppFixture {
	const tree = new Tree();
	const items = (names: readonly string[], x: number): number[] =>
		names.map((name, row) => {
			const sub = SUBMENUS[name];
			return sub === undefined
				? tree.add("AXMenuItem", name, [x, 24 + row * 22, 240, 22], { actions: ["AXPress", "AXCancel"] })
				: tree.parent("AXMenuItem", name, [x, 24 + row * 22, 240, 22], () => [
						tree.parent("AXMenu", name, [x + 240, 24 + row * 22, 240, sub.length * 22], () =>
							items(sub, x + 240),
						),
					]);
		});
	tree.parent("AXMenuBar", null, [0, 0, 2560, 24], () =>
		Object.entries(MENUS).map(([title, names], column) =>
			tree.parent("AXMenuBarItem", title, [60 + column * 70, 0, 64, 24], () => [
				tree.parent("AXMenu", title, [60 + column * 70, 24, 240, names.length * 22], () =>
					items(names, 60 + column * 70),
				),
			]),
		),
	);
	for (const element of tree.elements) {
		if (element.role === "AXMenuItem" || element.role === "AXMenuBarItem") {
			element.actions =
				element.children.length > 0 ? ["AXPress", "AXCancel", "AXShowMenu"] : ["AXPress", "AXCancel"];
		}
	}
	return {
		name: "TextEdit menu bar (app-level)",
		elements: tree.elements,
		state: {
			frontmost: false,
			observationKey: "3:[true,null,true,null,30,250]",
			display: DISPLAY,
			displays: DISPLAYS,
		},
	};
}
