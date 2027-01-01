import { describe, expect, it } from "bun:test";
import {
	type SystemUiAccess,
	type SystemUiFacts,
	type SystemUiPart,
	type SystemUiProcess,
	createSystemUiSource,
	systemUiActionShows,
	systemUiTargetOf,
} from "./system-ui.js";

interface FakeNode {
	readonly role: string;
	readonly subrole?: string;
	label?: string;
	readonly value?: string;
	readonly identifier?: string;
	enabled?: boolean;
	readonly running?: boolean;
	readonly frame?: SystemUiFacts["frame"];
	readonly actions?: readonly string[];
	readonly children?: readonly FakeNode[];
}

const AGENT: SystemUiProcess = { pid: 649, name: "MenuBarAgent", bundleId: "com.apple.MenuBarAgent" };
const DOCK: SystemUiProcess = { pid: 647, name: "Dock", bundleId: "com.apple.dock" };
const CONTROL_CENTER: SystemUiProcess = { pid: 648, name: "Control Center", bundleId: "com.apple.controlcenter" };
const TAILSCALE: SystemUiProcess = { pid: 44445, name: "Tailscale", bundleId: "io.tailscale.ipn.macsys" };
const TEXTEDIT: SystemUiProcess = { pid: 2982, name: "TextEdit", bundleId: "com.apple.TextEdit" };
const CODE: SystemUiProcess = { pid: 18480, name: "Code", bundleId: "com.microsoft.VSCode" };

const UNANSWERED = "AXError -25204";

function extra(identifier: string, label: string, value?: string): FakeNode {
	return {
		role: "AXMenuBarItem",
		subrole: "AXMenuExtra",
		label,
		identifier,
		...(value === undefined ? {} : { value }),
		frame: { x: 2285, y: 4, width: 22, height: 22 },
		actions: ["AXShowMenu", "AXPress", "Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null)"],
	};
}

/** The system extras as macOS 26 and later host them: one hosting-view group around each item. */
function agentExtras(): FakeNode {
	return {
		role: "AXMenuBar",
		label: "Menu Extras",
		children: [
			{
				role: "AXMenuBarItem",
				subrole: "AXLiveActivity",
				label: "Tessie",
				actions: ["AXPress"],
				children: [{ role: "AXGroup", actions: ["AXPress"] }],
			},
			{ role: "AXGroup", subrole: "AXHostingView", children: [extra("com.apple.menuextra.sound", "Sound", "25%")] },
			{
				role: "AXGroup",
				subrole: "AXHostingView",
				children: [extra("com.apple.menuextra.controlcenter", "Control Center")],
			},
			{ role: "AXGroup", subrole: "AXHostingView", children: [extra("com.apple.menuextra.clock", "Clock")] },
		],
	};
}

function tailscaleExtras(): FakeNode {
	return {
		role: "AXMenuBar",
		children: [
			{
				role: "AXMenuBarItem",
				subrole: "AXMenuExtra",
				actions: ["AXPress"],
				children: [
					{
						role: "AXMenu",
						children: [
							{ role: "AXMenuItem", label: "Tailscale", enabled: false, actions: ["AXPress"] },
							{ role: "AXMenuItem", label: "", enabled: false, actions: ["AXPress"] },
							{
								role: "AXMenuItem",
								label: "Exit Nodes",
								actions: ["AXPress"],
								children: [
									{ role: "AXMenu", children: [{ role: "AXMenuItem", label: "None", actions: ["AXPress"] }] },
								],
							},
						],
					},
				],
			},
		],
	};
}

function dockTree(): FakeNode {
	const item = (label: string, running: boolean, children?: readonly FakeNode[]): FakeNode => ({
		role: "AXDockItem",
		subrole: "AXApplicationDockItem",
		label,
		running,
		actions: ["AXPress", "AXShowMenu", "AXShowExpose"],
		...(children === undefined ? {} : { children }),
	});
	return {
		role: "AXList",
		children: [
			item("Finder", true),
			item("Mail", false),
			{ role: "AXDockItem", subrole: "AXSeparatorDockItem", label: "", actions: ["AXPress", "AXShowMenu"] },
			{ role: "AXDockItem", subrole: "AXTrashDockItem", label: "Trash", actions: ["AXPress", "AXShowMenu"] },
		],
	};
}

interface Fake {
	readonly access: SystemUiAccess<FakeNode>;
	readonly performed: Array<{ readonly node: FakeNode; readonly action: string }>;
	readonly released: FakeNode[];
	readonly asked: number[];
	clock: number;
}

function fake(options: {
	readonly processes?: readonly SystemUiProcess[];
	readonly apps?: readonly SystemUiProcess[];
	readonly front?: SystemUiProcess;
	readonly roots: Readonly<Record<string, readonly FakeNode[] | "unanswered">>;
}): Fake {
	const state: Fake = {
		performed: [],
		released: [],
		asked: [],
		clock: 0,
		access: {
			process: (bundleId) => (options.processes ?? []).find((process) => process.bundleId === bundleId),
			apps: () => options.apps ?? [],
			frontApp: () => options.front,
			roots: (pid: number, part: SystemUiPart) => {
				state.asked.push(pid);
				const roots = options.roots[`${pid}:${part}`];
				if (roots === "unanswered") {
					state.clock += 2_000;
					throw new Error(`AXUIElementCopyAttributeValue failed with ${UNANSWERED}`);
				}
				return roots ?? [];
			},
			facts: (node) => ({
				role: node.role,
				...(node.subrole === undefined ? {} : { subrole: node.subrole }),
				label: node.label ?? null,
				value: node.value ?? null,
				...(node.identifier === undefined ? {} : { identifier: node.identifier }),
				...(node.enabled === undefined ? {} : { enabled: node.enabled }),
				...(node.running === undefined ? {} : { running: node.running }),
				frame: node.frame ?? { x: 0, y: 0, width: 10, height: 10 },
				actions: node.actions ?? [],
			}),
			children: (node) => node.children ?? [],
			perform: (node, action) => {
				state.performed.push({ node, action });
			},
			release: (node) => {
				state.released.push(node);
			},
			now: () => state.clock,
			unanswered: (error) => error instanceof Error && error.message.includes(UNANSWERED),
		},
	};
	return state;
}

function menuBarFake(extraRoots: Readonly<Record<string, readonly FakeNode[] | "unanswered">> = {}): Fake {
	return fake({
		processes: [AGENT, CONTROL_CENTER],
		apps: [CODE, TAILSCALE, TEXTEDIT],
		front: CODE,
		roots: {
			[`${CODE.pid}:menu_bar`]: [
				{
					role: "AXMenuBar",
					children: [
						{
							role: "AXMenuBarItem",
							label: "Apple",
							actions: ["AXPress"],
							children: [{ role: "AXMenu", children: [{ role: "AXMenuItem", label: "About This Mac" }] }],
						},
						{ role: "AXMenuBarItem", label: "File", actions: ["AXPress"] },
					],
				},
			],
			[`${AGENT.pid}:extras`]: [agentExtras()],
			[`${TAILSCALE.pid}:extras`]: [tailscaleExtras()],
			...extraRoots,
		},
	});
}

describe("systemUiTargetOf #given an app name a tool call names #when it is one of the system UI targets #then that target is answered, and no app name is", () => {
	it("answers the five targets whatever their case", () => {
		expect(["menubar", "Dock", " ControlCenter ", "notificationcenter", "SPOTLIGHT"].map(systemUiTargetOf)).toEqual([
			"menubar",
			"dock",
			"controlcenter",
			"notificationcenter",
			"spotlight",
		]);
	});

	it("leaves app names and bundle ids to the app lookup", () => {
		expect(
			["Docker", "Control Center", "Notification Center", "com.apple.notificationcenterui", "Finder", ""].map(
				systemUiTargetOf,
			),
		).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
	});
});

describe("menubar #given the front app's menus, the system extras and an app's status item #when read #then each is one element that names its owner", () => {
	it("lists the front app's top-level menus without their items", async () => {
		const source = createSystemUiSource(menuBarFake().access);

		const snapshot = await source.read("menubar");

		expect(snapshot.elements.filter((element) => element.kind === "app_menu")).toMatchObject([
			{ role: "AXMenuBarItem", label: "Apple", owner: "Code", pid: CODE.pid },
			{ role: "AXMenuBarItem", label: "File", owner: "Code" },
		]);
		expect(snapshot.elements.some((element) => element.label === "About This Mac")).toBe(false);
		expect(snapshot.frontApp).toBe("Code");
	});

	it("lists the system extras through their hosting views, with their identifier and only AX actions", async () => {
		const source = createSystemUiSource(menuBarFake().access);

		const snapshot = await source.read("menubar");

		const sound = snapshot.elements.find((element) => element.identifier === "com.apple.menuextra.sound");
		expect(sound).toMatchObject({
			kind: "extra",
			label: "Sound",
			value: "25%",
			owner: "MenuBarAgent",
			pid: AGENT.pid,
			actions: ["AXShowMenu", "AXPress"],
		});
		expect(snapshot.elements.filter((element) => element.kind === "extra").map((element) => element.label)).toEqual([
			"Tessie",
			"Sound",
			"Control Center",
			"Clock",
			"Tailscale",
		]);
	});

	it("lists a status item's menu items under it while its menu is closed, and leaves separators out", async () => {
		const source = createSystemUiSource(menuBarFake().access);

		const snapshot = await source.read("menubar");

		const item = snapshot.elements.find((element) => element.kind === "extra" && element.owner === "Tailscale");
		const menu = snapshot.elements.filter((element) => element.kind === "menu_item");
		expect(menu.map((element) => [element.label, element.parent, element.disabled])).toEqual([
			["Tailscale", item?.id, true],
			["Exit Nodes", item?.id, undefined],
			["None", menu[1]?.id, undefined],
		]);
		expect(item?.children).toEqual(menu.slice(0, 2).map((element) => element.id));
	});
});

describe("menubar #given an app that does not answer accessibility #when read #then the others are still listed and that app is named and left alone for a while", () => {
	it("names the app and does not ask it again inside the cooldown", async () => {
		const state = menuBarFake({ [`${TEXTEDIT.pid}:extras`]: "unanswered" });
		const source = createSystemUiSource(state.access);

		const first = await source.read("menubar");
		state.asked.length = 0;
		const second = await source.read("menubar");

		expect(first.unanswered).toEqual(["TextEdit"]);
		expect(first.elements.some((element) => element.owner === "Tailscale")).toBe(true);
		expect(state.asked).not.toContain(TEXTEDIT.pid);
		expect(second.unanswered).toEqual(["TextEdit"]);
	});

	it("still lists every later extra once the scan is past its time budget, without their menus", async () => {
		const slow: SystemUiProcess = { pid: 7, name: "Slow", bundleId: "com.example.slow" };
		const state = fake({
			processes: [AGENT],
			apps: [TEXTEDIT, slow, TAILSCALE],
			roots: {
				[`${AGENT.pid}:extras`]: [agentExtras()],
				[`${TEXTEDIT.pid}:extras`]: "unanswered",
				[`${slow.pid}:extras`]: "unanswered",
				[`${TAILSCALE.pid}:extras`]: [tailscaleExtras()],
			},
		});

		const snapshot = await createSystemUiSource(state.access).read("menubar");

		expect(
			snapshot.elements.filter((element) => element.owner === "Tailscale").map((element) => element.kind),
		).toEqual(["extra"]);
		expect(snapshot.truncated).toBe(true);
		expect(snapshot.unanswered).toEqual(["TextEdit", "Slow"]);
	});

	it("asks it again once the cooldown has passed", async () => {
		const state = menuBarFake({ [`${TEXTEDIT.pid}:extras`]: "unanswered" });
		const source = createSystemUiSource(state.access);
		await source.read("menubar");

		state.clock += 60_000;
		state.asked.length = 0;
		await source.read("menubar");

		expect(state.asked).toContain(TEXTEDIT.pid);
	});
});

describe("dock #given the Dock's list #when read #then each item says whether its app runs, and separators are left out", () => {
	it("lists items with their running flag and subrole", async () => {
		const source = createSystemUiSource(
			fake({ processes: [DOCK], roots: { [`${DOCK.pid}:children`]: [dockTree()] } }).access,
		);

		const snapshot = await source.read("dock");

		expect(
			snapshot.elements.map((element) => [element.kind, element.label, element.running, element.subrole]),
		).toEqual([
			["dock_item", "Finder", true, "AXApplicationDockItem"],
			["dock_item", "Mail", false, "AXApplicationDockItem"],
			["dock_item", "Trash", undefined, "AXTrashDockItem"],
		]);
	});

	it("refuses to read when the Dock is not running", async () => {
		const source = createSystemUiSource(fake({ roots: {} }).access);

		await expect(source.read("dock")).rejects.toThrow("Dock is not running");
	});
});

describe("controlcenter #given the panel closed or open #when read #then the element that opens it comes first and open says which", () => {
	const closed = () =>
		fake({
			processes: [AGENT, CONTROL_CENTER],
			roots: { [`${AGENT.pid}:extras`]: [agentExtras()] },
		});

	it("answers only its opener while closed", async () => {
		const snapshot = await createSystemUiSource(closed().access).read("controlcenter");

		expect(snapshot.open).toBe(false);
		expect(snapshot.elements).toMatchObject([
			{ kind: "extra", identifier: "com.apple.menuextra.controlcenter", owner: "MenuBarAgent" },
		]);
	});

	it("answers the panel's controls while open, without the layout groups around them", async () => {
		const state = fake({
			processes: [AGENT, CONTROL_CENTER],
			roots: {
				[`${AGENT.pid}:extras`]: [agentExtras()],
				[`${CONTROL_CENTER.pid}:children`]: [
					{
						role: "AXWindow",
						subrole: "AXSystemDialog",
						label: "Control Center",
						actions: ["AXRaise"],
						children: [
							{
								role: "AXGroup",
								subrole: "AXHostingView",
								children: [
									{
										role: "AXSlider",
										label: "sound volume",
										identifier: "controlcenter-volume-slider",
										value: "0.25",
										actions: ["AXIncrement", "AXDecrement"],
									},
									{ role: "AXButton", label: "Sound Settings…", actions: ["AXPress"] },
								],
							},
						],
					},
				],
			},
		});

		const snapshot = await createSystemUiSource(state.access).read("controlcenter");

		expect(snapshot.open).toBe(true);
		expect(snapshot.elements.map((element) => [element.kind, element.role, element.label])).toEqual([
			["extra", "AXMenuBarItem", "Control Center"],
			["control", "AXWindow", "Control Center"],
			["control", "AXSlider", "sound volume"],
			["control", "AXButton", "Sound Settings…"],
		]);
		expect(snapshot.elements[2]).toMatchObject({ owner: "Control Center", pid: CONTROL_CENTER.pid, parent: 1 });
	});
});

describe("notificationcenter #given a fake Notification Center accessibility tree", () => {
	const process = { pid: 77, name: "Notification Center", bundleId: "com.apple.notificationcenterui" };
	const close = (): FakeNode => ({ role: "AXButton", label: "Close", actions: ["AXPress"] });
	const item = (text: string, button = close()): FakeNode => ({
		role: "AXGroup",
		identifier: "notification-item",
		label: "Mail",
		children: [{ role: "AXStaticText", value: text }, button],
	});
	const dialog = (children: FakeNode[]): FakeNode => ({ role: "AXWindow", subrole: "AXSystemDialog", children });
	function center(windows: FakeNode[] | "unanswered") {
		const state = fake({ processes: [process], roots: { "77:children": windows } });
		return { ...state, source: createSystemUiSource(state.access) };
	}

	it("separates missing, closed with desktop widgets, and unanswered from a complete read", async () => {
		const missing = createSystemUiSource(fake({ roots: {} }).access);
		expect((await missing.read("notificationcenter")).notifications).toMatchObject({ status: "missing", items: [] });
		const widget = { role: "AXWindow", label: "Weather", children: [item("Not a notification")] };
		const { source } = center([widget]);
		expect(await source.read("notificationcenter")).toMatchObject({
			open: false,
			notifications: { status: "closed", widgets: [0], items: [] },
		});
		expect((await center("unanswered").source.read("notificationcenter")).notifications).toMatchObject({
			status: "partial",
			items: [],
		});
	});

	it("preserves unnamed boundaries, lists group members separately and excludes group and widget controls", async () => {
		const custom = "Name:Close\nTarget:0x0\nSelector:(null)";
		const second = { role: "AXGroup", subrole: "AXNotification", label: "Second", actions: [custom, "AXClearAll"] };
		const group = {
			role: "AXGroup",
			identifier: "notification-group",
			children: [{ ...close(), label: "Clear All" }, item("First"), second],
		};
		const widget = { role: "AXGroup", identifier: "widget", children: [item("Widget text")] };
		const { source, performed } = center([dialog([group, widget])]);
		const snapshot = await source.read("notificationcenter");
		expect(snapshot).toMatchObject({
			open: true,
			notifications: {
				status: "open",
				groups: [{ id: 1, item_ids: [3, 6] }],
				widgets: [7],
				items: [
					{ id: 3, group_id: 1, text: ["Mail", "First"], actions: [{ element_index: "5", action: "AXPress" }] },
					{ id: 6, group_id: 1, text: ["Second"], actions: [{ element_index: "6", action: custom }] },
				],
			},
		});
		await expect(source.act(snapshot, 2, "AXPress")).rejects.toMatchObject({ delivery: "not_sent" });
		await expect(source.act(snapshot, 6, "AXClearAll")).rejects.toMatchObject({ delivery: "not_sent" });
		await source.act(snapshot, 6, custom);
		expect(performed).toEqual([{ node: second, action: custom }]);
	});

	it("hides the text a credential field in a notification repeats inside it, and still closes that notification", async () => {
		const reply = {
			role: "AXTextField",
			label: "Verification code",
			children: [{ role: "AXStaticText", value: "481516" }],
		};
		const asked = item("Enter the code");
		const { source, performed } = center([
			dialog([{ ...asked, children: [...(asked.children ?? []), reply] } as FakeNode]),
		]);
		const snapshot = await source.read("notificationcenter");
		expect(snapshot.notifications?.items[0]?.text).toContain("Enter the code");
		expect(JSON.stringify(snapshot.notifications)).not.toContain("481516");
		const action = snapshot.notifications?.items[0]?.actions[0];
		if (action === undefined) throw new Error("the notification offered no Close");
		await source.act(snapshot, Number(action.element_index), action.action);
		expect(performed).toHaveLength(1);
	});

	it("performs only the selected item's observed Close, releasing both walks", async () => {
		const button = close();
		const { source, performed, released } = center([dialog([item("First"), item("Second", button)])]);
		const snapshot = await source.read("notificationcenter");
		const id = snapshot.elements.filter((element) => element.label === "Close").at(-1)?.id ?? -1;
		await source.act(snapshot, id, "AXPress");
		source.close();
		expect(performed).toHaveLength(1);
		expect(performed[0]?.node).toBe(button);
		expect(released).toHaveLength(14);
	});

	it.each(["reorder", "replace", "duplicate", "change text", "close panel", "disable item", "replace button"])(
		"refuses a stale Close even if its retained reference still works: %s",
		async (change) => {
			const body = { role: "AXStaticText", label: "First" };
			const children = [body, close()];
			const first: FakeNode = { ...item("First"), children };
			const items = [first, item("Second")];
			const windows = [dialog(items)];
			const { source, performed } = center(windows);
			const snapshot = await source.read("notificationcenter");
			const id = snapshot.elements.find((element) => element.label === "Close")?.id ?? -1;
			if (change === "reorder") items.reverse();
			if (change === "replace") items[0] = { ...first };
			if (change === "duplicate") items.push({ ...first });
			if (change === "change text") body.label = "Replacement";
			if (change === "close panel") windows.length = 0;
			if (change === "disable item") first.enabled = false;
			if (change === "replace button") children[1] = close();
			await expect(source.act(snapshot, id, "AXPress")).rejects.toMatchObject({
				code: "STALE_REF",
				delivery: "not_sent",
			});
			expect(performed).toEqual([]);
		},
	);

	it("withholds actions for ambiguous copies, incomplete walks, unrecognized layouts and bulk buttons", async () => {
		const { source, performed } = center([
			dialog([item("Same"), item("Same"), item("Third", { ...close(), label: "Clear All" })]),
		]);
		const snapshot = await source.read("notificationcenter");
		expect(snapshot.notifications?.items.map((item) => item.actions)).toEqual([[], [], []]);
		for (const id of [3, 6, 9]) {
			await expect(source.act(snapshot, id, "AXPress")).rejects.toMatchObject({ delivery: "not_sent" });
		}
		const partial = await source.read("notificationcenter", { maxElements: 4 });
		expect(partial.notifications).toMatchObject({ status: "partial", items: [{ actions: [] }] });
		await expect(source.act(partial, 3, "AXPress")).rejects.toMatchObject({ delivery: "not_sent" });
		const unknown = await center([dialog([{ role: "AXGroup", children: [close()] }])]).source.read(
			"notificationcenter",
		);
		expect(unknown.notifications).toMatchObject({ status: "partial", items: [] });
		expect(performed).toEqual([]);
	});
});

describe("act #given an observed element #when acted on #then the action goes to that element only while the observation still stands", () => {
	it("performs the action on the element observed", async () => {
		const state = menuBarFake();
		const source = createSystemUiSource(state.access);
		const snapshot = await source.read("menubar");
		const sound = snapshot.elements.find((element) => element.label === "Sound");

		await source.act(snapshot, sound?.id ?? -1, "AXPress");

		expect(state.performed.map(({ node, action }) => [node.identifier, action])).toEqual([
			["com.apple.menuextra.sound", "AXPress"],
		]);
	});

	it("refuses an observation a newer read of the same target replaced", async () => {
		const state = menuBarFake();
		const source = createSystemUiSource(state.access);
		const stale = await source.read("menubar");
		await source.read("menubar");

		await expect(source.act(stale, 0, "AXPress")).rejects.toThrow("stale");
		expect(state.performed).toEqual([]);
	});

	it("refuses an id that was not observed and an action the element does not advertise", async () => {
		const state = menuBarFake();
		const source = createSystemUiSource(state.access);
		const snapshot = await source.read("menubar");

		await expect(source.act(snapshot, 999, "AXPress")).rejects.toThrow("not observed");
		await expect(source.act(snapshot, 0, "AXShowExpose")).rejects.toThrow("does not advertise");
		expect(state.performed).toEqual([]);
	});

	it("refuses when the element now reads as another control, or as disabled", async () => {
		const tree = agentExtras();
		const state = fake({ processes: [AGENT], roots: { [`${AGENT.pid}:extras`]: [tree] } });
		const source = createSystemUiSource(state.access);
		const snapshot = await source.read("menubar");
		const live = tree.children?.[1]?.children?.[0];
		if (live === undefined) throw new Error("fixture has no Sound extra");
		const id = snapshot.elements.find((element) => element.label === "Sound")?.id ?? -1;

		live.label = "Bluetooth";
		await expect(source.act(snapshot, id, "AXPress")).rejects.toThrow("no longer matches");
		live.label = "Sound";
		live.enabled = false;
		await expect(source.act(snapshot, id, "AXPress")).rejects.toThrow("disabled");

		expect(state.performed).toEqual([]);
	});
});

describe("read #given an earlier observation of the same target #when read again or closed #then the elements it held are let go", () => {
	it("releases every element the walk reached exactly once over both reads and the close", async () => {
		const state = fake({ processes: [DOCK], roots: { [`${DOCK.pid}:children`]: [dockTree()] } });
		const source = createSystemUiSource(state.access);

		await source.read("dock");
		const afterFirst = state.released.length;
		await source.read("dock");
		source.close();

		// The list and the separator are let go by the walk itself; the three items by the next read or the close.
		expect(afterFirst).toBe(2);
		expect(state.released.length).toBe(10);
	});

	it("stops at max_elements and says the read is partial", async () => {
		const source = createSystemUiSource(
			fake({ processes: [DOCK], roots: { [`${DOCK.pid}:children`]: [dockTree()] } }).access,
		);

		const snapshot = await source.read("dock", { maxElements: 2 });

		expect(snapshot.elements.map((element) => element.label)).toEqual(["Finder", "Mail"]);
		expect(snapshot.truncated).toBe(true);
	});
});

describe("systemUiActionShows #given an action on a system UI element #when asked whether it shows on the person's screen #then only a menu item's press and a cancel do not", () => {
	it("says a menu extra, a Dock item and a panel control show", () => {
		expect(systemUiActionShows({ kind: "extra" }, "AXPress")).toBe(true);
		expect(systemUiActionShows({ kind: "app_menu" }, "AXPress")).toBe(true);
		expect(systemUiActionShows({ kind: "dock_item" }, "AXShowMenu")).toBe(true);
		expect(systemUiActionShows({ kind: "control" }, "AXPress")).toBe(true);
	});

	it("says a menu item's press and any cancel do not", () => {
		expect(systemUiActionShows({ kind: "menu_item" }, "AXPress")).toBe(false);
		expect(systemUiActionShows({ kind: "extra" }, "AXCancel")).toBe(false);
	});
});
