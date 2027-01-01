import { describe, expect, it } from "bun:test";

import { ForegroundKeeper } from "./foreground-keeper.js";

const PERSON = 100;
const CHROME = 200;
const OTHER = 300;

interface Frame {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** What the fake Mac shows: the front app, the person's devices, and what a press at a point lands on. */
interface Desk {
	front: number;
	now: number;
	buttonDown: boolean;
	switchKeyDown: boolean;
	typing: boolean;
	pointer: { x: number; y: number };
	dock: Frame[];
	windows: { pid: number; frame: Frame }[];
}

function inside(frame: Frame, point: { readonly x: number; readonly y: number }): boolean {
	return (
		point.x >= frame.x && point.x < frame.x + frame.width && point.y >= frame.y && point.y < frame.y + frame.height
	);
}

function harness(restoring?: (desk: Desk, unopposed: () => boolean) => Promise<boolean>): {
	readonly keeper: ForegroundKeeper;
	readonly desk: Desk;
	readonly restored: number[];
} {
	const desk: Desk = {
		front: PERSON,
		now: 1_000,
		buttonDown: false,
		switchKeyDown: false,
		typing: false,
		pointer: { x: 1280, y: 700 },
		dock: [],
		windows: [],
	};
	const restored: number[] = [];
	const keeper = new ForegroundKeeper(
		{
			frontmostPid: () => desk.front,
			keyboardBusy: () => desk.typing,
			person: {
				mouseButtonDown: () => desk.buttonDown,
				switchKeyDown: () => desk.switchKeyDown,
				pointer: () => desk.pointer,
				targetAt: (point) => {
					if (desk.dock.some((frame) => inside(frame, point))) {
						return { kind: "dock" };
					}
					const window = desk.windows.find(({ frame }) => inside(frame, point));
					return window === undefined ? undefined : { kind: "app", pid: window.pid };
				},
			},
			restore: async (pid, unopposed) => {
				restored.push(pid);
				if (restoring !== undefined) {
					return await restoring(desk, unopposed);
				}
				desk.front = pid;
				return true;
			},
			now: () => desk.now,
		},
		{ watchMs: 8_000, poll: false },
	);
	return { keeper, desk, restored };
}

/** Time passes with the keeper polling, as its timer would. */
async function idle(keeper: ForegroundKeeper, desk: { now: number }, milliseconds: number, step = 50): Promise<void> {
	for (let elapsed = 0; elapsed < milliseconds; elapsed += step) {
		desk.now += step;
		await keeper.check();
	}
}

describe("#given OpenCUA's own input to a background app and nothing showing the person at it #when that app takes the front #then the person's app is restored", () => {
	it("while the input is still going out: an accessibility press that makes the app activate itself", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 100);
		desk.now += 50;
		desk.front = CHROME;

		const result = await keeper.check();

		expect(result).toEqual({ thief: CHROME, restored: PERSON, ok: true });
		expect(restored).toEqual([PERSON]);
		expect(keeper.takeLeftInFront()).toBeUndefined();
	});

	it("within 300 ms of the input going out", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME)();
		await idle(keeper, desk, 200);
		desk.now += 50;
		desk.front = CHROME;

		await keeper.check();

		expect(restored).toEqual([PERSON]);
	});

	it("keeps the person's app across several inputs to the thief", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME)();
		desk.front = CHROME;
		desk.now += 50;
		keeper.noteInput(CHROME)();
		desk.now += 50;

		await keeper.check();

		expect(restored).toEqual([PERSON]);
	});

	it("#when the input has been going out for seconds (a long text) #then it is still restored", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 3_000);
		desk.now += 50;
		desk.front = CHROME;

		await keeper.check();

		expect(restored).toEqual([PERSON]);
	});

	it("#when the person pressed the mouse two seconds before and the pointer rests on their own window #then it is still restored", async () => {
		const { keeper, desk, restored } = harness();
		desk.windows = [{ pid: PERSON, frame: { x: 0, y: 31, width: 2560, height: 1345 } }];
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 1_000);
		desk.buttonDown = true;
		await idle(keeper, desk, 100);
		desk.buttonDown = false;
		await idle(keeper, desk, 1_900);
		desk.now += 50;
		desk.front = CHROME;

		await keeper.check();

		expect(restored).toEqual([PERSON]);
	});

	it("#when a launched app takes the front 20 s later #then the launch watch still restores", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteOpened(CHROME, PERSON);
		await idle(keeper, desk, 20_000, 250);
		desk.now += 50;
		desk.front = CHROME;

		await keeper.check();

		expect(restored).toEqual([PERSON]);
	});

	it("uses the app in front before a launch the launched app already replaced", async () => {
		const { keeper, desk, restored } = harness();
		desk.front = CHROME;
		keeper.noteOpened(CHROME, PERSON);
		desk.now += 500;

		await keeper.check();

		expect(restored).toEqual([PERSON]);
	});

	it("#when the person clicks that app while the front is being handed back #then the hand-back is told it is opposed", async () => {
		const unopposed: boolean[] = [];
		const { keeper, desk } = harness(async (during, stillUnopposed) => {
			unopposed.push(stillUnopposed());
			during.now += 25;
			during.buttonDown = true;
			unopposed.push(stillUnopposed());
			return false;
		});
		keeper.noteOpened(CHROME, PERSON);
		desk.now += 500;
		desk.front = CHROME;

		await keeper.check();

		expect(unopposed).toEqual([true, false]);
	});
});

/**
 * Bench run now4-opencua-t2-r2, on the watch log's clock from the run's start, to the 50 ms the keeper polls at.
 * OpenCUA clicked in Finder from 4.90 s to 6.45 s with Brave in front. The person moved the pointer onto the Dock's
 * Finder icon (frame x 350-396, y 1377-1435) by 8.4 s, pressed there at 9.40 s, and Finder was in front at 9.60 s,
 * when the HID mouse-down clock still read 1.42 s. The keeper asked that clock for a press newer than 0.35 s and put
 * Brave back at 9.70 s.
 */
describe("#given the person clicks Finder's Dock icon while OpenCUA drives Finder behind Brave #when Finder comes forward #then it stays in front", () => {
	const BRAVE = PERSON;
	const FINDER = 5742;
	const DOCK_FINDER_ICON: Frame = { x: 350, y: 1377, width: 46, height: 58 };
	const ON_FINDER_ICON = { x: 384.125, y: 1409.355 };

	/** The run up to 8.4 s: OpenCUA's click in Finder, then the pointer comes to rest on the Dock's Finder icon. */
	async function untilPointerOnDock(sendAgainAt?: number): Promise<ReturnType<typeof harness>> {
		const run = harness();
		const { keeper, desk } = run;
		desk.front = BRAVE;
		desk.now = 4_900;
		desk.dock = [DOCK_FINDER_ICON];
		desk.windows = [{ pid: BRAVE, frame: { x: 0, y: 31, width: 2560, height: 1345 } }];
		const clicked = keeper.noteInput(FINDER);
		await idle(keeper, desk, 1_550);
		clicked();
		while (desk.now < 8_400) {
			if (desk.now === sendAgainAt) {
				keeper.noteInput(FINDER);
			}
			await idle(keeper, desk, 50);
		}
		desk.pointer = ON_FINDER_ICON;
		return run;
	}

	it("as it happened: the press 0.2 s before, and nothing sent to Finder for three seconds", async () => {
		const { keeper, desk, restored } = await untilPointerOnDock();
		await idle(keeper, desk, 9_400 - desk.now);
		desk.buttonDown = true;
		await idle(keeper, desk, 100);
		desk.buttonDown = false;
		await idle(keeper, desk, 50);
		desk.now = 9_600;
		desk.front = FINDER;

		expect(await keeper.check()).toBeUndefined();
		await idle(keeper, desk, 500);

		expect(restored).toEqual([]);
		expect(desk.front).toBe(FINDER);
		expect(keeper.takeLeftInFront()).toEqual({ pid: FINDER, reason: "no_own_input" });
	});

	it("#when OpenCUA's input to Finder is still going out at that moment #then the press seen 0.2 s before keeps it there", async () => {
		const { keeper, desk, restored } = await untilPointerOnDock(8_000);
		await idle(keeper, desk, 9_400 - desk.now);
		desk.buttonDown = true;
		await idle(keeper, desk, 100);
		desk.buttonDown = false;
		await idle(keeper, desk, 50);
		desk.now = 9_600;
		desk.front = FINDER;

		expect(await keeper.check()).toBeUndefined();
		await idle(keeper, desk, 500);

		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: FINDER, reason: "mouse_button" });
	});

	it("#when the press fell between two polls (a tap) and input is still going out #then the pointer on the Dock keeps it there", async () => {
		const { keeper, desk, restored } = await untilPointerOnDock(8_000);
		await idle(keeper, desk, 9_550 - desk.now);
		desk.now = 9_600;
		desk.front = FINDER;

		expect(await keeper.check()).toBeUndefined();
		await idle(keeper, desk, 500);

		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: FINDER, reason: "pointer_on_dock" });
	});
});

describe("#given something shows the person at the app OpenCUA is sending input to #when it comes forward #then it is left in front", () => {
	it("a mouse button down at that moment, wherever the pointer is", async () => {
		const { keeper, desk, restored } = harness();
		desk.windows = [{ pid: PERSON, frame: { x: 0, y: 31, width: 2560, height: 1345 } }];
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 3_000);
		desk.now += 50;
		desk.buttonDown = true;
		desk.front = CHROME;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "mouse_button" });
	});

	it("a switch key seen just before: Command-Tab, or Return in a launcher", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 3_000);
		desk.switchKeyDown = true;
		await idle(keeper, desk, 50);
		desk.switchKeyDown = false;
		desk.now += 50;
		desk.front = CHROME;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "switch_key" });
	});

	it("the pointer moving since the last poll", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 3_000);
		desk.now += 50;
		desk.pointer = { x: 1310, y: 700 };
		desk.front = CHROME;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "pointer_moved" });
	});

	it("the pointer resting on a window of that app: a tap no poll saw", async () => {
		const { keeper, desk, restored } = harness();
		desk.windows = [
			{ pid: CHROME, frame: { x: 1000, y: 500, width: 800, height: 600 } },
			{ pid: PERSON, frame: { x: 0, y: 31, width: 2560, height: 1345 } },
		];
		keeper.noteInput(CHROME);
		await idle(keeper, desk, 3_000);
		desk.now += 50;
		desk.front = CHROME;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "pointer_on_app" });
	});
});

describe("#given nothing sent to a touched app in the last 300 ms #when it comes forward #then it is the person's and is left in front", () => {
	it("two seconds after the input went out", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME)();
		await idle(keeper, desk, 2_000);
		desk.now += 50;
		desk.front = CHROME;

		expect(await keeper.check()).toBeUndefined();
		await idle(keeper, desk, 500);

		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "no_own_input" });
	});

	it("#when the next reply asks #then it is told once, and not at all once the person has left that app", async () => {
		const { keeper, desk } = harness();
		keeper.noteInput(CHROME)();
		await idle(keeper, desk, 2_000);
		desk.now += 50;
		desk.front = CHROME;
		await keeper.check();

		expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "no_own_input" });
		expect(keeper.takeLeftInFront()).toBeUndefined();

		desk.front = PERSON;
		keeper.noteInput(CHROME)();
		await idle(keeper, desk, 2_000);
		desk.now += 50;
		desk.front = CHROME;
		await keeper.check();
		desk.front = OTHER;

		expect(keeper.takeLeftInFront()).toBeUndefined();
	});
});

describe("a restore decision is valid only for the observed steal", () => {
	it("revokes the retry callback when the restore finishes, even during a continuing launch watch", async () => {
		let retry = () => false;
		const { keeper, desk } = harness(async (_, unopposed) => {
			retry = unopposed;
			return true;
		});
		keeper.noteOpened(CHROME, PERSON);
		desk.front = CHROME;
		await keeper.check();
		expect(retry()).toBe(false);
	});

	it("an intervention observed by a concurrent poll invalidates the pending hand-back", async () => {
		const { keeper, desk } = harness(async (_, unopposed) => {
			await Promise.resolve();
			return unopposed();
		});
		keeper.noteOpened(CHROME, PERSON);
		desk.front = CHROME;
		const check = keeper.check();
		desk.front = OTHER;
		const poll = keeper.check();
		desk.front = CHROME;
		expect(await poll).toBeUndefined();
		expect((await check)?.ok).toBe(false);
	});

	it.each(["stop", "retouch", "third app", "expired input", "expired watch", "typing", "click"])(
		"invalidates a pending retry after %s, even if the thief is back later",
		async (change) => {
			const decisions: boolean[] = [];
			const { keeper, desk } = harness(async (_, unopposed) => {
				decisions.push(unopposed());
				await Promise.resolve();
				decisions.push(unopposed());
				desk.front = CHROME;
				desk.typing = false;
				desk.buttonDown = false;
				decisions.push(unopposed());
				return false;
			});
			const finish = keeper.noteInput(CHROME);
			desk.front = CHROME;
			const pending = keeper.check();
			switch (change) {
				case "stop":
					keeper.stop();
					break;
				case "retouch":
					keeper.noteInput(OTHER)();
					break;
				case "third app":
					desk.front = OTHER;
					break;
				case "expired input":
					finish();
					desk.now += 301;
					break;
				case "expired watch":
					desk.now += 8_001;
					break;
				case "typing":
					desk.typing = true;
					break;
				case "click":
					desk.buttonDown = true;
					break;
			}
			await pending;
			expect(decisions).toEqual([true, false, false]);
			if (change === "retouch") {
				desk.front = OTHER;
				expect(await keeper.check()).toEqual({ thief: OTHER, restored: PERSON, ok: false });
			} else {
				expect(await keeper.check()).toBeUndefined();
			}
		},
	);

	it("does not initiate or defer a hand-back over ordinary typing", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteOpened(CHROME, PERSON);
		desk.front = CHROME;
		desk.typing = true;
		await keeper.check();
		desk.typing = false;
		await idle(keeper, desk, 1_000);
		expect(restored).toEqual([]);
	});

	it("does not revive an old launch watch after a third app was observed", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteOpened(CHROME, PERSON);
		desk.front = OTHER;
		await keeper.check();
		desk.front = CHROME;
		await keeper.check();
		expect(restored).toEqual([]);
	});

	it("a new front owner does not inherit the former owner's launch credits", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteOpened(CHROME, PERSON);
		desk.front = OTHER;
		keeper.noteInput(400)();
		desk.front = CHROME;
		await keeper.check();
		expect(restored).toEqual([]);
	});
});

describe("#given a watch on a touched app #when the front is none of the keeper's business #then nothing is restored", () => {
	it("leaves a third app the person brought forward alone", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		desk.now += 500;
		desk.front = OTHER;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
		expect(keeper.takeLeftInFront()).toBeUndefined();
	});

	it("stops watching after the watch window", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		desk.now += 9_000;
		desk.front = CHROME;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
	});

	it("never restores when the touched app was already in front", async () => {
		const { keeper, desk, restored } = harness();
		desk.front = CHROME;
		keeper.noteInput(CHROME);
		desk.now += 1_000;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
	});

	it("#when OpenCUA sends input to the person's own front app while it watches another #then that app is never taken for a thief", async () => {
		const { keeper, desk, restored } = harness();
		keeper.noteInput(CHROME);
		desk.now += 50;
		keeper.noteInput(PERSON);
		desk.now += 50;

		expect(await keeper.check()).toBeUndefined();
		expect(restored).toEqual([]);
	});
});
