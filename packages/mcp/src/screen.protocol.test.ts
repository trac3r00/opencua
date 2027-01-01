import { afterEach, describe, expect, it } from "bun:test";
import type { DisplaySpaceEntry, ListedWindow, Point } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";
import type { ScreenSources } from "./screen-session.js";

// Two displays: the main one at the origin with Retina scale, and one left of and above it (negative origin).
const MAIN: DisplaySpaceEntry = { id: 1, isMain: true, x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2 };
const LEFT: DisplaySpaceEntry = { id: 2, isMain: false, x: -1920, y: -200, width: 1920, height: 1080, scaleFactor: 1 };

function listed(
	id: number,
	ownerPid: number,
	ownerName: string,
	title: string,
	layer: number,
	bounds: ListedWindow["bounds"],
): ListedWindow {
	return { id, ownerPid, ownerName, title, layer, bounds, onScreen: true, alpha: 1 };
}

// Front to back, as the WindowServer draws them. The Dock's window spans the whole display but is transparent where it
// draws nothing: only the system hit test (ownerAt) can tell where it really is.
const DRAWN: readonly ListedWindow[] = [
	listed(900, 77, "Window Server", "Menubar", 24, { x: 0, y: 0, width: 1440, height: 25 }),
	listed(901, 50, "Dock", "Dock", 20, { x: 0, y: 0, width: 1440, height: 900 }),
	listed(71, 1234, "Finder", "Documents", 0, { x: 300, y: 150, width: 1000, height: 800 }),
	listed(72, 5678, "Other", "Notes", 0, { x: -1800, y: -100, width: 1000, height: 700 }),
	listed(73, 5678, "Other", "", 0, { x: 0, y: 0, width: 0, height: 0 }),
];

function sources(overrides: Partial<ScreenSources> & { pointer?: () => Point } = {}): ScreenSources & {
	readonly hits: Point[];
} {
	const hits: Point[] = [];
	return {
		displays: () => [MAIN, LEFT],
		drawnWindows: () => DRAWN,
		pointer: () => ({ x: -1000, y: 100 }),
		ownerAt: (point) => {
			hits.push(point);
			if (point.y < 25 && point.x >= 0) return { pid: 1234, windowIds: [] };
			if (point.x === 400 && point.y === 160) return { pid: 1234, windowIds: [] };
			if (point.y > 860 && point.x >= 0) return { pid: 50, windowIds: [] };
			if (point.x >= 300 && point.y >= 150) return { pid: 1234, windowIds: [71] };
			if (point.x < 0) return { pid: 5678, windowIds: [72] };
			return undefined;
		},
		capture: (_display, size) => ({ data: Buffer.from("jpeg-bytes"), width: size.width, height: size.height }),
		...overrides,
		hits,
	};
}

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});

async function harnessWith(screen: ScreenSources, computer = new FakeGuardedComputer()) {
	const harness = await createHarness(computer, undefined, undefined, { serverOptions: { screen } });
	close = harness.close;
	return harness;
}

type Harness = Awaited<ReturnType<typeof harnessWith>>;

async function observeScreen(harness: Harness, app: string, extra: Record<string, unknown> = {}) {
	const result = await harness.client.callTool({ name: "get_app_state", arguments: { app, ...extra } });
	return { result, payload: jsonPayload(result) };
}

function windowsOf(payload: Record<string, unknown>): { app: string; kind: string; window_id: number }[] {
	return payload["elements"] as { app: string; kind: string; window_id: number }[];
}

describe("observe_apps across displays", () => {
	it.each(["handoff", "different AX window", "moved window"])("refuses stale hits after %s", async (change) => {
		let changed = false;
		const screen = sources({
			ownerAt: () => ({ pid: 1234, windowIds: [change === "different AX window" ? 99 : 71] }),
			drawnWindows: () =>
				DRAWN.map((window) =>
					changed && change === "moved window" && window.id === 71
						? { ...window, bounds: { ...window.bounds, x: 350 } }
						: window,
				),
		});
		const controlState = {
			read: () => ({ mode: "agent" as const, updatedAt: changed && change === "handoff" ? "new" : "old" }),
		};
		const harness = await createHarness(undefined, undefined, undefined, { serverOptions: { screen, controlState } });
		close = harness.close;
		const { payload } = await observeScreen(harness, "screen:1");
		changed = true;
		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: payload["observation_token"], x: 800, y: 550 },
		});
		expect(result.isError).toBe(true);
		expect(harness.computer.targetedInputs).toEqual([]);
	});

	it("overlaps captures without letting a late frame replace a newer screen token", async () => {
		const entered = new Deferred<void>();
		const release = Promise.withResolvers<void>();
		const started: number[] = [];
		const harness = await harnessWith(
			sources({
				capture: async (display, size) => {
					started.push(display.id);
					if (started.length === 2) entered.resolve();
					if (display.id === 1) await release.promise;
					return { data: Buffer.from(String(display.id)), ...size };
				},
			}),
		);
		const pending = harness.client.callTool({
			name: "observe_apps",
			arguments: { apps: ["screen:1", "screen:2"], include_screenshot: true },
		});
		try {
			await entered.promise;
			const { payload } = await observeScreen(harness, "screen:1");
			release.resolve();
			expect(jsonPayload(await pending)).toMatchObject({ apps: [{ ok: false }, { ok: true, images: [0] }] });
			const click = await harness.client.callTool({
				name: "click",
				arguments: { app: "screen:1", observation_token: payload["observation_token"], x: 800, y: 550 },
			});
			expect(click.isError).not.toBe(true);
		} finally {
			release.resolve();
			await pending;
		}
	});

	it("uses both app tokens for parallel work even when a display fails", async () => {
		const harness = await harnessWith(sources());
		harness.computer.delivery = "background";
		const result = await harness.client.callTool({
			name: "observe_apps",
			arguments: { apps: ["screen:1", "Finder", "screen:9", "Other", "screen:2"], element_format: "json" },
		});
		const rows = jsonPayload(result)["apps"] as { app: string; result: { observation_token: string } }[];
		expect(rows).toMatchObject([{ ok: true }, { ok: true }, { ok: false }, { ok: true }, { ok: true }]);
		const batches = rows
			.filter(({ app }) => app === "Finder" || app === "Other")
			.map(({ app, result }) => ({
				app,
				observation_token: result.observation_token,
				steps: [{ type: "set_value", element_index: "20", value: app }],
			}));
		const executed = await harness.client.callTool({ name: "run_parallel", arguments: { batches } });
		expect(jsonPayload(executed)).toMatchObject({ batches: [{ ok: true }, { ok: true }] });
		expect(harness.computer.effects).toHaveLength(2);
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "Finder" });
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 5678, id: 20, value: "Other" });
	});

	it("does not click a new window that replaced the observed one at the same point", async () => {
		let replaced = false;
		const harness = await harnessWith(
			sources({
				drawnWindows: () => DRAWN.map((window) => (replaced && window.id === 71 ? { ...window, id: 99 } : window)),
				ownerAt: () => ({ pid: 1234, windowIds: [99] }),
			}),
		);
		const result = await harness.client.callTool({
			name: "observe_apps",
			arguments: { apps: ["screen:1", "screen:2"] },
		});
		const rows = jsonPayload(result)["apps"] as { result: { observation_token: string } }[];
		replaced = true;
		const click = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: rows[0]?.result.observation_token, x: 800, y: 550 },
		});
		expect(click.isError).toBe(true);
		expect(jsonPayload(click)["error"]).toContain("window changed");
		expect(harness.computer.targetedInputs).toEqual([]);
	});

	it("shares one inventory per call, keeps image order and hands a screen token to a fresh hit test", async () => {
		let layouts = 0;
		let lists = 0;
		const screen = sources({
			displays: () => {
				layouts++;
				return [MAIN, LEFT];
			},
			drawnWindows: () => {
				lists++;
				return DRAWN;
			},
			capture: (display, size) => ({ data: Buffer.from(String(display.id)), ...size }),
		});
		const harness = await harnessWith(screen);
		const read = () =>
			harness.client.callTool({
				name: "observe_apps",
				arguments: { apps: ["screen", "screen:9", "Screen:1"], include_screenshot: true },
			});
		const result = await read();
		const payload = jsonPayload(result);
		expect(payload).toMatchObject({
			apps: [
				{ ok: true, images: [0], result: { surface: "screen:2" } },
				{ ok: false },
				{ ok: true, images: [1], result: { surface: "screen:1" } },
			],
		});
		expect((result.content as { data?: string }[]).slice(1).map((image) => image.data)).toEqual(["Mg==", "MQ=="]);
		expect([layouts, lists]).toEqual([1, 1]);
		const rows = payload["apps"] as { result: { observation_token: string } }[];
		const click = () =>
			harness.client.callTool({
				name: "click",
				arguments: { app: "screen:1", observation_token: rows[2]?.result.observation_token, x: 800, y: 550 },
			});
		expect((await click()).isError).not.toBe(true);
		expect((await click()).isError).toBe(true);
		expect(screen.hits).toEqual([{ x: 800, y: 550 }]);
		expect(lists).toBe(2);
		await read();
		expect([layouts, lists]).toEqual([2, 3]);
	});

	it("keeps the first token usable when a pointer alias duplicates a display beside an app", async () => {
		const harness = await harnessWith(sources({ pointer: () => ({ x: 1, y: 1 }) }));
		const result = await harness.client.callTool({
			name: "observe_apps",
			arguments: { apps: ["screen:01", "Finder", "screen"] },
		});
		const payload = jsonPayload(result);
		expect(payload).toMatchObject({
			apps: [{ ok: true, result: { surface: "screen:1" } }, { ok: true, app: "Finder" }, { ok: false }],
		});
		const rows = payload["apps"] as { result: { observation_token: string } }[];
		const click = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: rows[0]?.result.observation_token, x: 800, y: 550 },
		});
		expect(click.isError).not.toBe(true);
		expect(harness.computer.targetedInputs.map((input) => input.pid)).toEqual([1234]);
	});
});

describe("get_app_state #given app screen #when observed #then the display is read as one surface, multi-display correct", () => {
	it("reads the display under the person's pointer, here the one left of and above the main display", async () => {
		const harness = await harnessWith(sources());

		const { result, payload } = await observeScreen(harness, "screen");

		expect(payload["surface"]).toBe("screen:2");
		expect(payload["display"]).toEqual({
			id: 2,
			main: false,
			bounds: { x: -1920, y: -200, width: 1920, height: 1080 },
			scale_factor: 1,
		});
		expect(windowsOf(payload).map((window) => [window.app, window.kind, window.window_id])).toEqual([
			["Other", "window", 72],
		]);
		expect((payload["other_displays"] as { target: string }[]).map((display) => display.target)).toEqual([
			"screen:1",
		]);
		expect(typeof payload["observation_token"]).toBe("string");
		expect((result.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);
	});

	it("reads a named display front to back, system layers marked, empty windows left out", async () => {
		const harness = await harnessWith(sources());

		const { payload } = await observeScreen(harness, "Screen:1");

		expect(windowsOf(payload).map((window) => [window.app, window.kind, window.window_id])).toEqual([
			["Window Server", "system", 900],
			["Dock", "system", 901],
			["Finder", "window", 71],
		]);
	});

	it("refuses a display that is not online, naming the online ones", async () => {
		const harness = await harnessWith(sources());

		const { result, payload } = await observeScreen(harness, "screen:9");

		expect(result.isError).toBe(true);
		expect(String(payload["error"])).toContain("online displays: 1, 2");
	});

	it("adds the display's image only when asked, with the scale from points to its pixels", async () => {
		const harness = await harnessWith(sources());

		const { result, payload } = await observeScreen(harness, "screen:1", { include_screenshot: true });

		expect(payload["image_scale"]).toBe(1);
		expect((result.content as { type: string }[]).filter((item) => item.type === "image")).toHaveLength(1);
	});

	it("says why there is no image when the display cannot be captured", async () => {
		const harness = await harnessWith(sources({ capture: () => undefined }));

		const { result, payload } = await observeScreen(harness, "screen:1", { profile: "visual" });

		expect(payload["screenshot_unavailable"]).toBe("screen-recording-permission");
		expect((result.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);
	});
});

describe("find_elements #given app screen #when queried #then windows are found by app or title", () => {
	it("finds the window titled Documents", async () => {
		const harness = await harnessWith(sources());

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "find_elements",
				arguments: { app: "screen:1", query: { text: "Documents" } },
			}),
		);

		expect(payload["found"]).toBe(true);
		expect((payload["matches"] as { window_id: number }[])[0]?.window_id).toBe(71);
	});
});

describe("click #given a screen observation #when a point is clicked #then it reaches the app window under it through that app", () => {
	it("clicks Finder's window at the same screen point, through Finder's own observation and checks", async () => {
		const computer = new FakeGuardedComputer();
		const screen = sources();
		const harness = await harnessWith(screen, computer);
		const { payload } = await observeScreen(harness, "screen:1");

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: payload["observation_token"], x: 800, y: 550 },
		});

		expect(result.isError).not.toBe(true);
		expect(screen.hits).toEqual([{ x: 800, y: 550 }]);
		const clicks = computer.targetedInputs.filter((input) => input.effect.kind === "click");
		expect(clicks).toHaveLength(1);
		expect(clicks[0]?.pid).toBe(1234);
		expect(clicks[0]?.effect).toMatchObject({ kind: "click", point: { x: 800, y: 550 } });
		expect(typeof jsonPayload(result)["observation_token"]).toBe("string");
	});

	it.each([
		["the menu bar, which the front app owns", 700, 10, "system layer"],
		["a menu the app opened over its own window", 400, 160, "system layer"],
		["the Dock, whose window spans the display", 700, 880, "system layer"],
		["a point on no window", 100, 100, "Nothing answers"],
		["a point outside the observed display", -50, 300, "outside display 1"],
	])("refuses %s with nothing sent", async (_what, x, y, message) => {
		const computer = new FakeGuardedComputer();
		const harness = await harnessWith(sources(), computer);
		const { payload } = await observeScreen(harness, "screen:1");

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: payload["observation_token"], x, y },
		});

		expect(result.isError).toBe(true);
		expect(String(jsonPayload(result)["error"])).toContain(message);
		expect(computer.targetedInputs).toEqual([]);
	});

	it("clicks a raised window of an app, such as a permission request, as that app's window", async () => {
		const computer = new FakeGuardedComputer();
		computer.windowBounds = { x: 500, y: 300, width: 400, height: 200 };
		const prompt = listed(80, 5678, "UserNotificationCenter", "", 8, computer.windowBounds);
		computer.windowId = 80;
		const harness = await harnessWith(
			sources({
				drawnWindows: () => [prompt, ...DRAWN],
				appWindowIds: () => new Set([80, 71, 72]),
				ownerAt: () => ({ pid: 5678, windowIds: [80] }),
			}),
			computer,
		);
		const { payload } = await observeScreen(harness, "screen:1");

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: payload["observation_token"], x: 700, y: 400 },
		});

		expect(windowsOf(payload).find((window) => window.window_id === 80)?.kind).toBe("window");
		expect(result.isError).not.toBe(true);
		const clicks = computer.targetedInputs.filter((input) => input.effect.kind === "click");
		expect(clicks.map(({ pid, windowId }) => ({ pid, windowId }))).toEqual([{ pid: 5678, windowId: 80 }]);
	});

	it("clicks the window behind a raised overlay that lets the click through", async () => {
		const computer = new FakeGuardedComputer();
		const overlay = listed(81, 5678, "Other", "", 3, { x: 0, y: 0, width: 1440, height: 900 });
		const harness = await harnessWith(
			sources({ drawnWindows: () => [overlay, ...DRAWN], appWindowIds: () => new Set([81, 71, 72]) }),
			computer,
		);
		const { payload } = await observeScreen(harness, "screen:1");

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: payload["observation_token"], x: 800, y: 550 },
		});

		expect(result.isError).not.toBe(true);
		expect(computer.targetedInputs.filter((input) => input.effect.kind === "click")[0]?.pid).toBe(1234);
	});

	it("refuses an element click and a spent token", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await harnessWith(sources(), computer);
		const { payload } = await observeScreen(harness, "screen:1");
		const token = payload["observation_token"];

		const byElement = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: token, element_index: "2" },
		});
		await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: token, x: 800, y: 550 },
		});
		const again = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen:1", observation_token: token, x: 800, y: 550 },
		});

		expect(byElement.isError).toBe(true);
		expect(again.isError).toBe(true);
		expect(computer.targetedInputs.filter((input) => input.effect.kind === "click")).toHaveLength(1);
	});

	it("clicks on the display left of and above the main one at its negative coordinates", async () => {
		const computer = new FakeGuardedComputer();
		computer.windowBounds = { x: -1800, y: -100, width: 1000, height: 700 };
		const harness = await harnessWith(sources(), computer);
		const { payload } = await observeScreen(harness, "screen");

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "screen", observation_token: payload["observation_token"], x: -1300, y: 250 },
		});

		expect(result.isError).not.toBe(true);
		const clicks = computer.targetedInputs.filter((input) => input.effect.kind === "click");
		expect(clicks[0]?.pid).toBe(5678);
		expect(clicks[0]?.effect).toMatchObject({ point: { x: -1300, y: 250 } });
	});
});

describe("scroll #given a screen observation #when a point is scrolled #then the scrollable element under it scrolls", () => {
	it("pages the scroll area under the point in the app window there", async () => {
		const computer = new FakeGuardedComputer();
		computer.scrollList = { rows: ["a", "b", "c", "d"], visibleRows: 2, virtualized: false };
		const harness = await harnessWith(sources(), computer);
		const { payload } = await observeScreen(harness, "screen:1");

		const result = await harness.client.callTool({
			name: "scroll",
			arguments: {
				app: "screen:1",
				observation_token: payload["observation_token"],
				// Finder's scroll area is pixels 0-300 x 100-200 of a 500x400 image of its 1000x800 window at (300, 150).
				x: 600,
				y: 450,
				direction: "down",
			},
		});

		expect(result.isError).not.toBe(true);
		expect(computer.effects.some((effect) => effect.kind === "performAction" && effect.id === 200)).toBe(true);
	});

	it("still refuses an app scroll without element_index, with nothing sent", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await harnessWith(sources(), computer);
		const token = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }))[
			"observation_token"
		];

		const result = await harness.client.callTool({
			name: "scroll",
			arguments: { app: "Finder", observation_token: token, direction: "down" },
		});

		expect(result.isError).toBe(true);
		expect(computer.effects).toEqual([]);
	});
});
