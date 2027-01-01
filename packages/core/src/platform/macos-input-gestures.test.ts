import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { InputInterrupted, runInInputScope } from "../computer/input-scope.js";
import type { Point } from "../types/index.js";

interface Posted {
	targetPid?: number;
	targetWindow?: { id: number };
	position: Point;
	phase?: string;
	kind?: string;
}

const events: Posted[] = [];
let afterPost: (() => void) | undefined;
function post(event: Posted): void {
	events.push(event);
	afterPost?.();
}

const modifiers: boolean[] = [];
mock.module("./macos-ffi/coregraphics.js", () => ({
	getCurrentCursorPosition: () => ({ x: 40, y: 40 }),
	postMouseEvent: post,
	postPinchEvent: post,
	postKeyboardEvent: ({ keyDown }: { keyDown: boolean }) => modifiers.push(keyDown),
	postScrollEvent: mock(),
	postUnicodeText: mock(),
	warpCursorPosition: mock(),
}));
mock.module("./macos-ffi/window-list.js", () => ({ listWindows: () => [], listOnscreenWindows: () => [] }));
mock.module("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
mock.module("./macos-ffi/display-list.js", () => ({
	onlineDisplayBounds: () => [{ x: 0, y: 0, width: 900, height: 600 }],
}));

const { MacOSInputController, setOnscreenWindowIdsSourceForTesting, setPointWindowIdsForTesting } = await import(
	"./macos-input.js"
);
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
const first = { id: 10, owner: { processId: 41 }, bounds: { x: 10, y: 10, width: 200, height: 200 } };
const second = { id: 20, owner: { processId: 42 }, bounds: { x: 310, y: 10, width: 200, height: 200 } };
const scope = { target: { pid: 41, windowId: 10 } };
const position = { x: 80, y: 80 };
let windows = [first, second];
let controller: InstanceType<typeof MacOSInputController>;

beforeEach(() => {
	events.length = 0;
	modifiers.length = 0;
	afterPost = undefined;
	windows = [first, second];
	setOpenWindowsSourceForTesting(
		() => windows,
		() => windows,
	);
	setOnscreenWindowIdsSourceForTesting(() => windows.map((window) => window.id));
	setPointWindowIdsForTesting(() => undefined);
	controller = new MacOSInputController(undefined, undefined, () => false, undefined, "background", false);
});
afterEach(() => {
	controller.close();
	setOpenWindowsSourceForTesting(undefined);
});

function moveWindow(): void {
	windows = [{ ...first, bounds: { ...first.bounds, x: 15 } }, second];
}

describe("background gestures", () => {
	it("rejects empty pinch plans before posting anything", async () => {
		for (const scale of [1, 1.0000001]) {
			await expect(runInInputScope(scope, () => controller.pinch({ scale }))).rejects.toMatchObject({
				code: "INVALID_ARGUMENT",
				delivery: "not_sent",
			});
		}
		expect(events).toEqual([]);
	});

	it("never falls back to a front window outside the point or accepts the exclusive edge", async () => {
		for (const x of [210, 260]) {
			await expect(
				runInInputScope({ target: { pid: 41 } }, () => controller.pinch({ scale: 2, position: { x, y: 50 } })),
			).rejects.toMatchObject({ delivery: "not_sent" });
		}
		expect(events).toEqual([]);
	});

	it("checks a centre pinch after the glide, before any modifier or magnify event", async () => {
		controller.glidePointer = async () => moveWindow();
		await expect(
			runInInputScope(scope, () => controller.pinch({ scale: 2, modifiers: ["shift"] })),
		).rejects.toMatchObject({ delivery: "not_sent" });
		expect(events).toEqual([]);
		expect(modifiers).toEqual([]);
	});

	it("does not retarget a pinch to a newly covering sheet", async () => {
		controller.glidePointer = async () => {
			windows.unshift({ ...first, id: 11 });
			setPointWindowIdsForTesting(() => [11, 10]);
		};
		await expect(runInInputScope(scope, () => controller.pinch({ scale: 2, position }))).rejects.toMatchObject({
			delivery: "not_sent",
		});
		expect(events).toEqual([]);
	});

	it.each(["hover", "pinch"])("stops %s after movement even when the point still fits", async (gesture) => {
		afterPost = moveWindow;
		await expect(
			runInInputScope(scope, () =>
				gesture === "hover"
					? controller.move(position)
					: controller.pinch({ scale: 1.2, duration: 0, position, modifiers: ["shift"] }),
			),
		).rejects.toMatchObject({ delivery: "sent", retry: "unsafe" });
		expect(events).toHaveLength(1);
		expect(modifiers).toEqual(gesture === "hover" ? [] : [true, false]);
	});

	it("does not imply safe retry when the first native post throws", async () => {
		afterPost = () => {
			throw new Error("post cleanup failed");
		};
		await expect(runInInputScope(scope, () => controller.pinch({ scale: 2 }))).rejects.toMatchObject({
			delivery: "unknown",
			retry: "unsafe",
		});
		expect(events).toHaveLength(1);
	});

	it.each(["hover", "pinch"])("preserves cancellation and sent metadata during %s", async (gesture) => {
		const stopped = { ...scope, interruption: () => (events.length === 0 ? undefined : "cancelled") };
		const failure = await runInInputScope(stopped, () =>
			gesture === "hover" ? controller.move(position) : controller.pinch({ scale: 2, duration: 0 }),
		).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(InputInterrupted);
		expect(failure).toMatchObject({ message: "cancelled", delivery: "sent", retry: "unsafe" });
		expect(events).toHaveLength(1);
	});

	it.each(["hover", "pinch"])("refuses a moved window before the first %s event", async (gesture) => {
		await controller.rememberTargetWindow(41, 10);
		moveWindow();
		await expect(
			runInInputScope(scope, () =>
				gesture === "hover" ? controller.move(position) : controller.pinch({ scale: 2, position }),
			),
		).rejects.toMatchObject({ delivery: "not_sent" });
		expect(events).toEqual([]);
	});

	it("keeps repeated zoom sequences isolated by app and window without global motion", async () => {
		await Promise.all(
			[first, second].map(async ({ id, owner, bounds }) => {
				const target = { pid: owner.processId, windowId: id };
				for (const scale of [2, 0.5, 2]) {
					await runInInputScope({ target }, () => controller.pinch({ scale, duration: 0 }));
				}
				const own = events.filter((event) => event.targetPid === target.pid);
				expect(own.map((event) => event.phase)).toEqual(["begin", "end", "begin", "end", "begin", "end"]);
				for (const event of own) {
					expect(event).toMatchObject({ targetWindow: { id }, position: { x: bounds.x + 100, y: 110 } });
				}
			}),
		);
		expect(events).toHaveLength(12);
	});
});
