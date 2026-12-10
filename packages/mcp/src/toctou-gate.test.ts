import { describe, expect, it } from "bun:test";
import { type Rect, ToolFailure } from "@opencua/core";
import type { PixelSample } from "./deferred-settle.js";
import type { InputMethod } from "./input-gate.js";
import {
	type ToctouDeps,
	type ToctouReference,
	type ToctouTrip,
	createToctouGate,
	decideToctou,
	patchSsim,
} from "./toctou-gate.js";

const SIZE = 24;

/** A textured patch, like a control's label and border: structure an SSIM can lose. */
function texturedPatch(edit?: (x: number, y: number, value: number) => number): PixelSample {
	const gray = new Uint8Array(SIZE * SIZE);
	for (let y = 0; y < SIZE; y += 1) {
		for (let x = 0; x < SIZE; x += 1) {
			const value = (x * 37 + y * 91 + ((x * y) % 7) * 23) % 256;
			gray[y * SIZE + x] = edit === undefined ? value : edit(x, y, value);
		}
	}
	return { width: SIZE, height: SIZE, gray };
}

const bounds: Rect = { x: 90, y: 190, width: 40, height: 20 };

const reference: ToctouReference = {
	pid: 41,
	windowId: 7,
	point: { x: 100, y: 200 },
	patch: texturedPatch(),
	element: { handle: "ax:button-ok", role: "AXButton", bounds },
};

interface LiveScreen {
	patch: PixelSample | null;
	front: { pid: number; windowId: number } | null;
	element: { role: string; bounds: Rect } | null;
	elapsedPerCheck: number;
}

function liveScreen(): LiveScreen {
	return {
		patch: texturedPatch(),
		front: { pid: 41, windowId: 7 },
		element: { role: "AXButton", bounds },
		elapsedPerCheck: 1,
	};
}

/** Deps that read `screen` and count every read, on a clock that advances only when a check reads. */
function depsFor(screen: LiveScreen): ToctouDeps & { reads: number } {
	let clock = 0;
	const read = <T>(value: T): T => {
		deps.reads += 1;
		clock += screen.elapsedPerCheck;
		return value;
	};
	const deps = {
		reads: 0,
		capturePatch: () => read(screen.patch),
		windowAt: () => read(screen.front),
		resolveElement: () => read(screen.element),
		now: () => clock,
	};
	return deps;
}

async function refusalOf(promise: Promise<unknown>): Promise<ToolFailure> {
	const error: unknown = await promise.then(
		() => undefined,
		(rejection: unknown) => rejection,
	);
	if (!(error instanceof ToolFailure)) throw new Error(`expected a ToolFailure, got ${String(error)}`);
	return error;
}

describe("patchSsim", () => {
	it("#given identical patches #then scores 1", () => {
		expect(patchSsim(texturedPatch(), texturedPatch())).toBeCloseTo(1, 6);
	});

	it("#given patches of different sizes #then scores 0", () => {
		expect(patchSsim(texturedPatch(), { width: 2, height: 2, gray: new Uint8Array(4) })).toBe(0);
	});

	it("#given a 1px caret column flips inside the patch #then it stays above the default threshold", () => {
		const caret = texturedPatch((x, _y, value) => (x === 12 ? 0 : value));
		expect(patchSsim(texturedPatch(), caret)).toBeGreaterThan(0.85);
	});

	it("#given a flat dialog covers the patch #then it falls far below the threshold", () => {
		const dialog = texturedPatch(() => 236);
		expect(patchSsim(texturedPatch(), dialog)).toBeLessThan(0.2);
	});
});

describe("decideToctou #given an armed reference #when the live screen is read", () => {
	it("clears when the patch, the front window and the element all still match", async () => {
		const decision = await decideToctou(reference, depsFor(liveScreen()));
		expect(decision).toMatchObject({ verdict: "clear", overBudget: false });
		expect([...decision.checked].sort()).toEqual(["ax-handle", "patch", "z-order"]);
	});

	const trips: readonly {
		readonly name: string;
		readonly change: (screen: LiveScreen) => void;
		readonly trip: ToctouTrip;
	}[] = [
		{
			name: "a dialog drawn over the point",
			change: (screen) => {
				screen.patch = texturedPatch(() => 236);
			},
			trip: { check: "patch", reason: "changed", ssim: expect.any(Number) },
		},
		{
			name: "an unreadable patch",
			change: (screen) => {
				screen.patch = null;
			},
			trip: { check: "patch", reason: "unreadable" },
		},
		{
			name: "a notification banner of another app in front at the point",
			change: (screen) => {
				screen.front = { pid: 99, windowId: 3 };
			},
			trip: { check: "z-order", reason: "occluded", front: { pid: 99, windowId: 3 } },
		},
		{
			name: "another window of the same app in front at the point",
			change: (screen) => {
				screen.front = { pid: 41, windowId: 8 };
			},
			trip: { check: "z-order", reason: "occluded", front: { pid: 41, windowId: 8 } },
		},
		{
			name: "no window at the point",
			change: (screen) => {
				screen.front = null;
			},
			trip: { check: "z-order", reason: "no-window" },
		},
		{
			name: "the retained element gone",
			change: (screen) => {
				screen.element = null;
			},
			trip: { check: "ax-handle", reason: "gone" },
		},
		{
			name: "the retained element now another role",
			change: (screen) => {
				screen.element = { role: "AXStaticText", bounds };
			},
			trip: { check: "ax-handle", reason: "role-changed", observed: "AXButton", live: "AXStaticText" },
		},
		{
			name: "the retained element shifted past the tolerance",
			change: (screen) => {
				screen.element = { role: "AXButton", bounds: { ...bounds, y: bounds.y + 30 } };
			},
			trip: { check: "ax-handle", reason: "bounds-shifted", shiftPx: 30 },
		},
	];

	for (const { name, change, trip } of trips) {
		it(`blocks on ${name}, naming the tripped check`, async () => {
			const screen = liveScreen();
			change(screen);
			const decision = await decideToctou(reference, depsFor(screen));
			expect(decision).toMatchObject({ verdict: "blocked", trips: [trip] });
		});
	}

	it("clears an element that moved within the tolerance", async () => {
		const screen = liveScreen();
		screen.element = { role: "AXButton", bounds: { ...bounds, x: bounds.x + 3 } };
		expect((await decideToctou(reference, depsFor(screen))).verdict).toBe("clear");
	});

	it("reports every tripped check at once", async () => {
		const screen = liveScreen();
		screen.front = { pid: 99, windowId: 3 };
		screen.element = null;
		const decision = await decideToctou(reference, depsFor(screen));
		if (decision.verdict !== "blocked") throw new Error("expected a block");
		expect(decision.trips.map(({ check }) => check).sort()).toEqual(["ax-handle", "z-order"]);
	});

	it("checks only the window stack when the reference carries no patch or element", async () => {
		const deps = depsFor(liveScreen());
		const decision = await decideToctou({ pid: 41, windowId: 7, point: { x: 100, y: 200 } }, deps);
		expect(decision.checked).toEqual(["z-order"]);
		expect(deps.reads).toBe(1);
	});

	it("reports a run slower than the budget without refusing it", async () => {
		const screen = liveScreen();
		screen.elapsedPerCheck = 30;
		const decision = await decideToctou(reference, depsFor(screen), { budgetMs: 50 });
		expect(decision).toMatchObject({ verdict: "clear", overBudget: true, elapsedMs: 90 });
	});
});

describe("createToctouGate #given the gate guards dispatch", () => {
	const target = { pid: 41, windowId: 7 };

	it("sends a point input whose armed reference still matches", async () => {
		const gate = createToctouGate(depsFor(liveScreen()));
		gate.arm(reference);
		let sent = 0;
		const result = await gate.send("click", target, async () => {
			sent += 1;
			return "clicked";
		});
		expect(result).toBe("clicked");
		expect(sent).toBe(1);
	});

	it("refuses with TOCTOU_BLOCKED and sends nothing when an overlay covers the point", async () => {
		const screen = liveScreen();
		screen.front = { pid: 99, windowId: 3 };
		const gate = createToctouGate(depsFor(screen));
		gate.arm(reference);
		let sent = 0;
		const failure = await refusalOf(
			gate.send("click", target, async () => {
				sent += 1;
			}),
		);
		expect(sent).toBe(0);
		expect(failure).toMatchObject({ code: "TOCTOU_BLOCKED", delivery: "not_sent", retry: "safe" });
		expect(failure.evidence?.["tripped"]).toEqual([
			{ check: "z-order", reason: "occluded", front: { pid: 99, windowId: 3 } },
		]);
	});

	it("uses a reference for one dispatch only: the next click is not checked against it", async () => {
		const screen = liveScreen();
		const deps = depsFor(screen);
		const gate = createToctouGate(deps);
		gate.arm(reference);
		await gate.send("click", target, async () => undefined);
		const reads = deps.reads;
		screen.front = { pid: 99, windowId: 3 };
		await gate.send("click", target, async () => undefined);
		expect(deps.reads).toBe(reads);
	});

	it("drops a refused reference, so the agent must observe and arm again", async () => {
		const screen = liveScreen();
		screen.element = null;
		const gate = createToctouGate(depsFor(screen));
		gate.arm(reference);
		await refusalOf(gate.send("click", target, async () => undefined));
		expect(await gate.send("click", target, async () => "sent")).toBe("sent");
	});

	const unguarded: readonly InputMethod[] = ["type", "key", "move", "setValue"];
	for (const method of unguarded) {
		it(`passes ${method} unchecked and keeps the reference armed for the next point input`, async () => {
			const screen = liveScreen();
			screen.front = { pid: 99, windowId: 3 };
			const deps = depsFor(screen);
			const gate = createToctouGate(deps);
			gate.arm(reference);
			expect(await gate.send(method, target, async () => "sent")).toBe("sent");
			expect(deps.reads).toBe(0);
			await refusalOf(gate.send("doubleClick", target, async () => undefined));
		});
	}

	it("passes input to an app with no armed reference without reading the screen", async () => {
		const deps = depsFor(liveScreen());
		const gate = createToctouGate(deps);
		gate.arm(reference);
		expect(await gate.send("click", { pid: 55, windowId: 1 }, async () => "sent")).toBe("sent");
		expect(deps.reads).toBe(0);
	});

	it("answers every preflight itself with ok, leaving the check to dispatch time", () => {
		const gate = createToctouGate(depsFor(liveScreen()));
		expect(
			gate.preflight({
				generation: 1,
				pid: 41,
				bundleId: "com.example",
				windowId: 7,
				windowBounds: bounds,
				screenshotViewport: { width: 1, height: 1, bounds },
				observedElementIds: new Set(),
			}),
		).toEqual({ ok: true });
	});
});
