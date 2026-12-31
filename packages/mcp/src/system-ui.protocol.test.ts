import { afterEach, describe, expect, it } from "bun:test";
import type {
	HostCapabilities,
	StopStatus,
	SystemUiElement,
	SystemUiSnapshot,
	SystemUiSource,
	SystemUiTarget,
	UserPresence,
} from "@opencua/core";
import { type SystemUiFacts, createSystemUiSource } from "../../core/src/platform/system-ui.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const HOST: HostCapabilities = {
	permissions: { accessibility: true, screenRecording: false },
	session: { screenLocked: false, onConsole: true },
	mainDisplay: { logical: { width: 1, height: 1 }, pixels: { width: 1, height: 1 } },
};

const STOPPED: StopStatus = { stopped: true, stoppedAt: "2026-12-05T06:00:00Z", reason: "test", source: "api" };

const AWAY: UserPresence = { present: false, idleSeconds: 900, thresholdSeconds: 60, away: "idle" };
const PRESENT: UserPresence = { present: true, reason: "input", idleSeconds: 3.4, thresholdSeconds: 60 };
const WATCHING: UserPresence = {
	present: true,
	reason: "media",
	watching: "TV keeps the display awake (Playing video)",
	idleSeconds: 400,
	thresholdSeconds: 60,
};

function element(
	id: number,
	kind: SystemUiElement["kind"],
	role: string,
	label: string,
	actions: string[],
	more: Partial<SystemUiElement> = {},
): SystemUiElement {
	return {
		id,
		role,
		label,
		value: null,
		frame: { x: 100 * id, y: 4, width: 24, height: 22 },
		actions,
		children: [],
		kind,
		owner: kind === "dock_item" ? "Dock" : "MenuBarAgent",
		pid: kind === "dock_item" ? 647 : 649,
		...more,
	};
}

const ELEMENTS: Readonly<Record<SystemUiTarget, readonly SystemUiElement[]>> = {
	menubar: [
		element(0, "app_menu", "AXMenuBarItem", "File", ["AXPress"], { owner: "Code", pid: 18480 }),
		element(1, "extra", "AXMenuBarItem", "Wi‑Fi, connected, 3 bars", ["AXShowMenu", "AXPress"], {
			identifier: "com.apple.menuextra.wifi",
		}),
		element(2, "extra", "AXMenuBarItem", "Tailscale", ["AXPress"], { owner: "Tailscale", pid: 44445 }),
		element(3, "menu_item", "AXMenuItem", "Exit Nodes", ["AXPress"], { owner: "Tailscale", pid: 44445, parent: 2 }),
		element(4, "extra", "AXMenuBarItem", "Tessie", []),
	],
	dock: [
		element(0, "dock_item", "AXDockItem", "Finder", ["AXPress", "AXShowMenu"], { running: true }),
		element(1, "dock_item", "AXDockItem", "Mail", ["AXPress", "AXShowMenu"], { running: false }),
	],
	controlcenter: [
		element(0, "extra", "AXMenuBarItem", "Control Center", ["AXPress"], {
			identifier: "com.apple.menuextra.controlcenter",
		}),
	],
	notificationcenter: [],
	spotlight: [],
};

interface Setup {
	readonly harness: Awaited<ReturnType<typeof createHarness>>;
	readonly reads: SystemUiTarget[];
	readonly acted: Array<readonly [SystemUiTarget, number, string]>;
	readonly pointed: Array<readonly [number, number, string]>;
	/** The drawn cursor and the actions, in the order they happened. */
	readonly trail: string[];
}

async function setup(
	options: {
		readonly delivery?: "background" | "attended";
		readonly presence?: UserPresence;
		readonly stopped?: boolean;
		readonly source?: SystemUiSource;
		readonly stopStatus?: () => StopStatus;
		readonly readPresence?: () => UserPresence;
		/** Runs once the drawn cursor has set off; the glide ends when it resolves. */
		readonly whileGliding?: () => Promise<void>;
	} = {},
): Promise<Setup> {
	const state: Omit<Setup, "harness"> = { reads: [], acted: [], pointed: [], trail: [] };
	const presence = options.presence ?? AWAY;
	// The fake's Control Center panel opens with the first action, as a press of a system extra opens it.
	let controlCenterOpen = false;
	const source: SystemUiSource = {
		read: async (target): Promise<SystemUiSnapshot> => {
			state.reads.push(target);
			return {
				target,
				elements: ELEMENTS[target],
				truncated: false,
				unanswered: target === "menubar" ? ["TextEdit"] : [],
				...(target === "menubar" ? { frontApp: "Code" } : {}),
				...(target === "menubar" || target === "dock"
					? {}
					: { open: target === "controlcenter" && controlCenterOpen }),
			};
		},
		act: async (snapshot, elementId, action, beforeDispatch) => {
			if (beforeDispatch?.() === false) return;
			state.acted.push([snapshot.target, elementId, action]);
			state.trail.push(action);
			controlCenterOpen = true;
		},
		close: () => undefined,
	};
	const computer = new FakeGuardedComputer();
	computer.delivery = options.delivery ?? "background";
	Object.assign(computer, {
		glideScreenPointer: async (point: { readonly x: number; readonly y: number }) => {
			state.trail.push(`glide ${point.x},${point.y}`);
			await options.whileGliding?.();
		},
		hideScreenPointer: () => {
			state.trail.push("hide");
		},
	});
	const harness = await createHarness(computer, undefined, undefined, {
		...(options.stopped === true ? { stopSwitch: { status: () => STOPPED } } : {}),
		...(options.stopStatus === undefined ? {} : { stopSwitch: { status: options.stopStatus } }),
		serverOptions: {
			toolset: "full",
			systemUi: {
				source: options.source ?? source,
				probeHost: () => HOST,
				presence: options.readPresence ?? (() => presence),
				pointerClick: async (point, button) => {
					state.pointed.push([point.x, point.y, button]);
					state.trail.push("pointer click");
				},
				settle: async () => undefined,
			},
		},
	});
	closeHarness = harness.close;
	return { harness, ...state };
}

async function call(setup: Setup, name: string, args: Record<string, unknown>) {
	return await setup.harness.client.callTool({ name, arguments: args });
}

async function observed(setup: Setup, app: string): Promise<string> {
	const token = jsonPayload(await call(setup, "get_app_state", { app }))["observation_token"];
	if (typeof token !== "string") throw new Error("no observation token");
	return token;
}

describe("get_app_state #given a system UI target as app #when observed #then its elements and a token come from the system UI source, not from an app of a similar name", () => {
	it("answers the Dock's items with their running flag instead of observing Docker", async () => {
		const s = await setup();

		const payload = jsonPayload(await call(s, "get_app_state", { app: "Dock" }));

		expect(payload).toMatchObject({
			surface: "dock",
			elements: [
				{ id: 0, role: "AXDockItem", label: "Finder", kind: "dock_item", owner: "Dock", running: true },
				{ id: 1, label: "Mail", running: false },
			],
			truncated: false,
		});
		expect(typeof payload["observation_token"]).toBe("string");
		expect(s.reads).toEqual(["dock"]);
		expect(s.harness.computer.effects).toEqual([]);
	});

	it("hides the text of a panel's credential field in an observation and in a search", async () => {
		const source: SystemUiSource = {
			read: async (target) => ({
				target,
				elements: [element(0, "control", "AXTextField", "Verification code", [], { value: "481516" })],
				truncated: false,
				unanswered: [],
				open: true,
			}),
			act: async () => undefined,
			close: () => undefined,
		};
		const s = await setup({ source });
		const seen = await call(s, "get_app_state", { app: "controlcenter" });
		const found = await call(s, "find_elements", { app: "controlcenter", query: { label: "Verification code" } });
		for (const reply of [seen, found]) {
			expect(JSON.stringify(reply)).toContain("Verification code");
			expect(JSON.stringify(reply)).not.toContain("481516");
		}
	});

	it("answers the menu bar with the front app, the apps that did not answer, and each element's owner", async () => {
		const s = await setup();

		const payload = jsonPayload(await call(s, "get_app_state", { app: "menubar" }));

		expect(payload).toMatchObject({ surface: "menubar", front_app: "Code", unanswered: ["TextEdit"] });
		expect(payload["elements"]).toMatchObject([
			{ kind: "app_menu", owner: "Code" },
			{ kind: "extra", identifier: "com.apple.menuextra.wifi" },
			{ kind: "extra", owner: "Tailscale" },
			{ kind: "menu_item", parent: 2 },
			{ kind: "extra", label: "Tessie" },
		]);
	});

	it("says whether a panel is open", async () => {
		const s = await setup();

		expect(jsonPayload(await call(s, "get_app_state", { app: "controlcenter" }))).toMatchObject({ open: false });
	});

	it("refuses while the person's stop switch is on", async () => {
		const s = await setup({ stopped: true });

		const result = await call(s, "get_app_state", { app: "menubar" });

		expect(result.isError).toBe(true);
		expect(s.reads).toEqual([]);
	});
});

describe("find_elements #given a system UI target #when a query matches #then the match carries its id and a token", () => {
	it("finds a menu extra by part of its label", async () => {
		const s = await setup();

		const payload = jsonPayload(
			await call(s, "find_elements", { app: "menubar", query: { label_contains: "wi-fi" } }),
		);

		expect(payload).toMatchObject({ found: true, matchCount: 1, matches: [{ element_index: "1", kind: "extra" }] });
		expect(typeof payload["observation_token"]).toBe("string");
	});

	it("names near misses when nothing matches", async () => {
		const s = await setup();

		const payload = jsonPayload(await call(s, "find_elements", { app: "dock", query: { label: "Safari" } }));

		expect(payload).toMatchObject({ found: false, matchCount: 0 });
		expect(s.acted).toEqual([]);
	});
});

describe("notificationcenter #given fake AX items #when handling one notification by secondary action", () => {
	const app = "notificationcenter";
	const action = { app, element_index: "2", action: "AXClose" };
	function notifications(after: "removed" | "closed" | "partial" | "unanswered" = "removed") {
		const facts = (role: string, label: string, more: Partial<SystemUiFacts>): SystemUiFacts => ({
			role,
			label,
			value: null,
			frame: { x: 0, y: 0, width: 100, height: 100 },
			actions: [],
			...more,
		});
		const panel = facts("AXWindow", "Notification Center", { subrole: "AXSystemDialog" });
		const list = facts("AXList", "Notifications", { identifier: "notification-list" });
		const mail = facts("AXGroup", "Mail: Hello", { subrole: "AXNotification", actions: ["AXClose", "AXClearAll"] });
		const other = facts("AXGroup", "Calendar: Meeting", { subrole: "AXNotification", actions: ["AXDismiss"] });
		const sent: Array<[SystemUiFacts, string]> = [];
		let reads = 0;
		const source = createSystemUiSource<SystemUiFacts>({
			process: (bundleId) =>
				bundleId === "com.apple.notificationcenterui" ? { pid: 77, name: "Notification Center" } : undefined,
			apps: () => [],
			frontApp: () => undefined,
			roots: () => {
				reads++;
				if (sent.length && after === "unanswered") throw new Error("timeout");
				return sent.length && after === "closed" ? [] : [panel];
			},
			facts: (node) => node,
			children: (node) => {
				if (node === panel) return sent.length && after === "partial" ? [] : [list];
				if (node === list) return sent.length ? [other] : [mail, other];
				return [];
			},
			perform: (node, name) => sent.push([node, name]),
			release: () => undefined,
			now: () => 0,
			unanswered: (error) => error instanceof Error && error.message === "timeout",
		});
		return { source, sent, mail, reads: () => reads };
	}

	it("returns actionable ids in state and find, consumes the newest token and verifies only the selected disappearance", async () => {
		const fixture = notifications();
		const s = await setup(fixture);
		const state = jsonPayload(await call(s, "get_app_state", { app }));
		const found = jsonPayload(await call(s, "find_elements", { app, query: { label_contains: "Hello" } }));
		for (const payload of [state, found]) {
			expect(payload["notifications"]).toMatchObject({
				status: "open",
				items: [
					{ id: 2, text: ["Mail: Hello"], actions: [{ element_index: "2", action: "AXClose" }] },
					{ id: 3, text: ["Calendar: Meeting"], actions: [{ element_index: "3", action: "AXDismiss" }] },
				],
			});
		}
		const act = (token: unknown) => call(s, "perform_secondary_action", { ...action, observation_token: token });
		expect(jsonPayload(await act(state["observation_token"]))).toMatchObject({ code: "STALE_REF" });
		const result = jsonPayload(await act(found["observation_token"]));
		expect(result).toMatchObject({
			actionDispatched: true,
			user_away: true,
			effect: "observed_change",
			notification_effect: "no_longer_observed",
			notifications: { items: [{ text: ["Calendar: Meeting"] }] },
		});
		expect(jsonPayload(await act(found["observation_token"]))).toMatchObject({ code: "STALE_REF" });
		expect(fixture.sent).toEqual([[fixture.mail, "AXClose"]]);
		expect(s.pointed).toEqual([]);
	});

	it.each(["closed", "partial", "unanswered"] as const)("does not infer dismissal from a %s panel", async (after) => {
		const fixture = notifications(after);
		const s = await setup(fixture);
		const observation_token = await observed(s, app);
		const result = jsonPayload(await call(s, "perform_secondary_action", { ...action, observation_token }));
		expect(result).toMatchObject({
			actionDispatched: true,
			effect: "unverifiable",
			notification_effect: "unverifiable",
		});
		expect(fixture.sent).toHaveLength(1);
	});

	it("refuses bulk, unlisted actions and both element and point click fallback", async () => {
		const fixture = notifications();
		const s = await setup(fixture);
		for (const [name, args] of [
			["perform_secondary_action", { ...action, action: "AXClearAll" }],
			["perform_secondary_action", { ...action, action: "AXDismiss" }],
			["click", { app, element_index: "2" }],
			["click", { app, x: 10, y: 10 }],
		] as const) {
			const result = await call(s, name, { ...args, observation_token: await observed(s, app) });
			expect(result.isError).toBe(true);
		}
		expect(fixture.sent).toEqual([]);
		expect(s.pointed).toEqual([]);
	});

	it.each(["presence", "stop"])("rechecks %s after the native identity walk before sending", async (gate) => {
		const fixture = notifications();
		const s = await setup({
			source: fixture.source,
			readPresence: () => (gate === "presence" && fixture.reads() > 1 ? PRESENT : AWAY),
			stopStatus: () => (gate === "stop" && fixture.reads() > 1 ? STOPPED : { stopped: false }),
		});
		const observation_token = await observed(s, app);
		const result = await call(s, "perform_secondary_action", { ...action, observation_token });
		expect(result.isError).toBe(true);
		expect(fixture.sent).toEqual([]);
		expect(s.pointed).toEqual([]);
	});
});

describe("click #given an observed menu extra #when the person is away #then it is pressed over accessibility and the reply says what it opened", () => {
	it("presses it, says the person was away, and names the panel now open", async () => {
		const s = await setup({ presence: AWAY });
		const token = await observed(s, "menubar");

		const payload = jsonPayload(
			await call(s, "click", { app: "menubar", observation_token: token, element_index: "1" }),
		);

		expect(s.acted).toEqual([["menubar", 1, "AXPress"]]);
		expect(payload).toMatchObject({
			actionDispatched: true,
			route: "accessibility",
			action: "AXPress",
			user_away: true,
			open_panels: ["controlcenter"],
		});
		expect(typeof payload["observation_token"]).toBe("string");
		expect(s.pointed).toEqual([]);
	});

	it("uses AXShowMenu for a right click", async () => {
		const s = await setup();
		const token = await observed(s, "dock");

		await call(s, "click", { app: "dock", observation_token: token, element_index: "0", mouse_button: "right" });

		expect(s.acted).toEqual([["dock", 0, "AXShowMenu"]]);
	});
});

describe("click #given system UI, which no app window holds #when it is clicked #then the drawn cursor is there first and leaves afterwards", () => {
	it("goes to a pressed menu extra and to a pointer click", async () => {
		const s = await setup();

		await call(s, "click", { app: "menubar", observation_token: await observed(s, "menubar"), element_index: "1" });
		await call(s, "click", { app: "menubar", observation_token: await observed(s, "menubar"), element_index: "4" });

		expect(s.trail).toEqual(["glide 112,15", "AXPress", "hide", "glide 412,15", "pointer click", "hide"]);
	});

	it("stays away for a command that shows nothing on screen", async () => {
		const s = await setup({ presence: PRESENT });

		await call(s, "click", { app: "menubar", observation_token: await observed(s, "menubar"), element_index: "3" });

		expect(s.trail).toEqual(["AXPress"]);
	});

	it.each([
		{ shows: "system-ui", index: "1", glide: "glide 112,15" },
		{ shows: "pointer", index: "4", glide: "glide 412,15" },
	])("sends no $shows action when the person comes back while the cursor is on its way", async (sent) => {
		let presence = AWAY;
		const setOff = Promise.withResolvers<void>();
		const arrival = Promise.withResolvers<void>();
		const s = await setup({
			readPresence: () => presence,
			whileGliding: async () => {
				setOff.resolve();
				await arrival.promise;
			},
		});
		const token = await observed(s, "menubar");

		const click = call(s, "click", { app: "menubar", observation_token: token, element_index: sent.index });
		await setOff.promise;
		presence = PRESENT;
		arrival.resolve();
		const result = await click;

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			disposition: { delivery: "not_sent", evidence: { shows: sent.shows } },
		});
		expect(s.trail).toEqual([sent.glide, "hide"]);
	});
});

describe("click #given an observed menu extra #when the person is at the Mac in background delivery #then it is refused with nothing sent", () => {
	it("refuses while they give input", async () => {
		const s = await setup({ presence: PRESENT });
		const token = await observed(s, "menubar");

		const result = await call(s, "click", { app: "menubar", observation_token: token, element_index: "1" });

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			retry: "safe",
			disposition: { delivery: "not_sent", evidence: { shows: "system-ui", idle_s: 3, away_after_s: 60 } },
		});
		expect(s.acted).toEqual([]);
	});

	it("refuses while they watch a video without giving input", async () => {
		const s = await setup({ presence: WATCHING });
		const token = await observed(s, "dock");

		const result = await call(s, "click", { app: "dock", observation_token: token, element_index: "1" });

		expect(jsonPayload(result)).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			disposition: { evidence: { reason: "media", shows: "system-ui" } },
		});
		expect(s.acted).toEqual([]);
	});

	it("still presses a menu item of a status item, whose command runs with its menu closed", async () => {
		const s = await setup({ presence: PRESENT });
		const token = await observed(s, "menubar");

		const payload = jsonPayload(
			await call(s, "click", { app: "menubar", observation_token: token, element_index: "3" }),
		);

		expect(s.acted).toEqual([["menubar", 3, "AXPress"]]);
		expect(payload).toMatchObject({ actionDispatched: true });
		expect("user_away" in payload).toBe(false);
	});

	it("presses it in attended delivery, where the person has handed the screen over", async () => {
		const s = await setup({ presence: PRESENT, delivery: "attended" });
		const token = await observed(s, "menubar");

		await call(s, "click", { app: "menubar", observation_token: token, element_index: "1" });

		expect(s.acted).toEqual([["menubar", 1, "AXPress"]]);
	});
});

describe("click #given a token #when it is used a second time or is not this target's #then nothing is sent", () => {
	it("refuses the second use", async () => {
		const s = await setup();
		const token = await observed(s, "dock");
		await call(s, "click", { app: "dock", observation_token: token, element_index: "0" });

		const second = await call(s, "click", { app: "dock", observation_token: token, element_index: "0" });

		expect(second.isError).toBe(true);
		expect(jsonPayload(second)).toMatchObject({ code: "STALE_REF" });
		expect(s.acted.length).toBe(1);
	});

	it("refuses a Dock token for the menu bar", async () => {
		const s = await setup();
		const token = await observed(s, "dock");

		const result = await call(s, "click", { app: "menubar", observation_token: token, element_index: "0" });

		expect(jsonPayload(result)).toMatchObject({ code: "STALE_REF" });
		expect(s.acted).toEqual([]);
	});
});

describe("click #given screen coordinates or an element with no accessibility press #when asked #then the real pointer clicks only in attended delivery or while the person is away", () => {
	it("clicks the centre of an element that advertises no press, while the person is away", async () => {
		const s = await setup({ presence: AWAY });
		const token = await observed(s, "menubar");

		const payload = jsonPayload(
			await call(s, "click", { app: "menubar", observation_token: token, element_index: "4" }),
		);

		expect(s.pointed).toEqual([[412, 15, "left"]]);
		expect(payload).toMatchObject({ actionDispatched: true, route: "pointer", user_away: true });
		expect(s.acted).toEqual([]);
	});

	it("clicks a point inside an observed element, while the person is away", async () => {
		const s = await setup({ presence: AWAY });
		const token = await observed(s, "menubar");

		await call(s, "click", { app: "menubar", observation_token: token, x: 105, y: 10 });

		expect(s.pointed).toEqual([[105, 10, "left"]]);
	});

	it("refuses the pointer while the person is at the Mac", async () => {
		const s = await setup({ presence: PRESENT });
		const token = await observed(s, "menubar");

		const result = await call(s, "click", { app: "menubar", observation_token: token, x: 105, y: 10 });

		expect(jsonPayload(result)).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			disposition: { delivery: "not_sent", evidence: { shows: "pointer" } },
		});
		expect(s.pointed).toEqual([]);
	});

	it("refuses a point that lies in no observed element", async () => {
		const s = await setup({ presence: AWAY });
		const token = await observed(s, "menubar");

		const result = await call(s, "click", { app: "menubar", observation_token: token, x: 900, y: 600 });

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(s.pointed).toEqual([]);
	});
});

describe("a tool that works on app windows #given a system UI target as app #when called #then it is refused instead of acting on an app of a similar name", () => {
	it.each([
		["list_windows", { app: "Dock" }],
		["click_target", { app: "spotlight", query: { label: "Search" } }],
	] as const)("refuses %s", async (name, args) => {
		const s = await setup();

		const result = await call(s, name, args);

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			code: "INVALID_ARGUMENT",
			error: expect.stringContaining("is a system UI target, not an app"),
			disposition: { delivery: "not_sent" },
		});
		expect(s.harness.computer.effects).toEqual([]);
	});
});

describe("perform_secondary_action #given an observed Dock item #when its menu is asked for #then that action is performed under the same gate", () => {
	it("opens the Dock menu while the person is away", async () => {
		const s = await setup({ presence: AWAY });
		const token = await observed(s, "dock");

		const payload = jsonPayload(
			await call(s, "perform_secondary_action", {
				app: "dock",
				observation_token: token,
				element_index: "0",
				action: "AXShowMenu",
			}),
		);

		expect(s.acted).toEqual([["dock", 0, "AXShowMenu"]]);
		expect(payload).toMatchObject({ actionDispatched: true, action: "AXShowMenu", user_away: true });
	});

	it("refuses it while the person is at the Mac", async () => {
		const s = await setup({ presence: PRESENT });
		const token = await observed(s, "dock");

		const result = await call(s, "perform_secondary_action", {
			app: "dock",
			observation_token: token,
			element_index: "0",
			action: "AXShowMenu",
		});

		expect(jsonPayload(result)).toMatchObject({ code: "USER_PRESENT_WOULD_RAISE" });
		expect(s.acted).toEqual([]);
	});
});
