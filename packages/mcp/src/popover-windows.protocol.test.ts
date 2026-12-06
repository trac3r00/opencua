import { afterEach, describe, expect, it } from "bun:test";
import type { AppState, AppStateOptions, TopLevelWindow } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const BOUNDS = { x: 300, y: 150, width: 1000, height: 800 };
const MAIN = 71;
const POPOVER = 90;

/**
 * An app as Reminders was in a recorded run: pressing a row's details button opens a popover, which the WindowServer
 * lists as one more untitled window of the app while accessibility names no such window. Reading that id fails before
 * anything is read; the popover's controls ride in the tree of the window that opened it.
 */
class PopoverApp extends FakeGuardedComputer {
	popoverOpen = false;

	override async performAction(pid: number, observedId: number, action: string): Promise<void> {
		if (observedId === 9 && !this.popoverOpen) {
			this.popoverOpen = true;
			this.extraElements.push({
				id: 60,
				role: "AXPopover",
				label: null,
				value: null,
				frame: { x: 200, y: 80, width: 228, height: 239 },
				actions: [],
				children: [61],
			});
			this.extraElements.push({
				id: 61,
				role: "AXCheckBox",
				label: "Date",
				value: "0",
				frame: { x: 212, y: 120, width: 200, height: 22 },
				actions: ["AXPress"],
				children: [],
			});
		}
		await super.performAction(pid, observedId, action);
	}

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		if (options?.windowId === POPOVER) {
			this.stateOptions.push(options);
			throw new Error(`No visible target window available for pid ${targetPid}`);
		}
		const state = await super.getAppState(targetPid, options);
		return options?.appOnly === true ? state : { ...state, windowId: MAIN, windowTitle: "Reminders" };
	}

	accessibilityWindow(_pid: number, windowId: number): boolean {
		return windowId !== POPOVER;
	}
}

async function start() {
	const computer = new PopoverApp();
	const listed = (id: number, title: string): TopLevelWindow => ({
		id,
		ownerPid: 1234,
		ownerName: "Reminders",
		title,
		bounds: BOUNDS,
		space: { spaceIds: [1], current: true },
	});
	const probe = async (): Promise<readonly TopLevelWindow[]> => [
		listed(MAIN, "Reminders"),
		...(computer.popoverOpen ? [listed(POPOVER, "")] : []),
	];
	const harness = await createHarness(computer, probe);
	closeHarness = harness.close;
	const observed = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }));
	return { harness, computer, token: String(observed["observation_token"]) };
}

async function openPopover({ harness, token }: Awaited<ReturnType<typeof start>>) {
	return jsonPayload(
		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		}),
	);
}

describe("#given a press that opens a popover the WindowServer lists as a window of its own", () => {
	it("#when the press is answered #then the new window is named with the window it belongs to", async () => {
		const started = await start();

		const pressed = await openPopover(started);

		expect(pressed["new_windows"]).toEqual([
			{ window_id: POPOVER, title: "", app: "Reminders", owner_window_id: MAIN },
		]);
	});

	it.each([
		{ tool: "get_app_state", more: {} },
		{ tool: "find_elements", more: { query: { label: "Date" } } },
	])(
		"#when $tool names the popover's window id #then its owner is read, and the answer says so",
		async ({ tool, more }) => {
			const started = await start();
			await openPopover(started);

			const read = await started.harness.client.callTool({
				name: tool,
				arguments: { app: "Finder", window_id: POPOVER, ...more },
			});
			const payload = jsonPayload(read);

			expect(read.isError).not.toBe(true);
			expect(payload).toMatchObject({
				windowId: MAIN,
				read_through_owner: { requested_window_id: POPOVER, owner_window_id: MAIN },
			});
			expect(JSON.stringify(payload)).toContain("Date");
			// The popover's id was never read: no wait for a window accessibility does not have.
			expect(started.computer.stateOptions.some((options) => options?.windowId === POPOVER)).toBe(false);
		},
	);

	it("#when a control of the popover is pressed with the token of that read #then it is pressed", async () => {
		const started = await start();
		await openPopover(started);
		const read = jsonPayload(
			await started.harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", window_id: POPOVER },
			}),
		);

		const toggled = await started.harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: read["observation_token"], element_index: "61" },
		});

		expect(toggled.isError).not.toBe(true);
		expect(started.computer.effects).toContainEqual({ kind: "performAction", pid: 1234, id: 61, action: "AXPress" });
	});
});

describe("#given a window id nothing is known about #when it is observed and does not exist #then the read still fails", () => {
	it("answers the error, since no owner is known to read instead", async () => {
		const { harness } = await start();

		const read = await harness.client.callTool({
			name: "get_app_state",
			arguments: { app: "Finder", window_id: POPOVER },
		});

		expect(read.isError).toBe(true);
	});
});

describe("#given a control an app shows only under the pointer #when a click asks for hover_first #then the pointer arrives there before the press", () => {
	it("hovers the point before pressing it, so the control is there to press", async () => {
		const { harness, computer, token } = await start();

		const clicked = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, x: 40, y: 30, hover_first: true },
		});
		const pointer = computer.effects.filter((effect) => effect.kind === "move" || effect.kind === "click");
		// The window image (500 by 400) maps onto the window (1000 by 800 at 300,150) at two points a pixel.
		const point = { x: 380, y: 210 };

		expect(clicked.isError).not.toBe(true);
		expect(pointer).toEqual([
			{ kind: "move", point },
			{ kind: "click", point },
		]);
	});

	it("hovers an observed element's centre before pressing it by id", async () => {
		const { harness, computer, token } = await start();
		computer.elementFrames.set(20, { x: 320, y: 290, width: 240, height: 48 });

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "20", hover_first: true },
		});

		expect(computer.effects.filter((effect) => effect.kind === "move" || effect.kind === "performAction")).toEqual([
			{ kind: "move", point: { x: 440, y: 314 } },
			{ kind: "performAction", pid: 1234, id: 20, action: "AXPress" },
		]);
	});

	it("sends no hover unless it is asked for", async () => {
		const { harness, computer, token } = await start();

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, x: 40, y: 30 },
		});

		expect(computer.effects.filter((effect) => effect.kind === "move")).toEqual([]);
	});

	it("leaves an attended click as it is: the real pointer travels there itself", async () => {
		const { harness, computer } = await start();
		computer.delivery = "attended";
		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }),
		);

		await harness.client.callTool({
			name: "click",
			arguments: {
				app: "Finder",
				observation_token: observed["observation_token"],
				x: 40,
				y: 30,
				hover_first: true,
			},
		});

		expect(computer.effects.filter((effect) => effect.kind === "move")).toEqual([]);
	});
});
