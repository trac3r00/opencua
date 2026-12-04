import { expect, it, mock } from "bun:test";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";

const actualCursor = { ...(await import("./macos-cursor.js")) };
mock.module("./macos-cursor.js", () => ({ ...actualCursor, readRealCursorPosition: () => ({ x: 1, y: 2 }) }));
const actualCues = { ...(await import("./macos-ffi/cursor-background-cues.js")) };
mock.module("./macos-ffi/cursor-background-cues.js", () => ({
	...actualCues,
	cursorBackgroundCuesEnabled: () => false,
}));
mock.module("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
const actualOwned = { ...(await import("./owned-surfaces.js")) };
mock.module("./owned-surfaces.js", () => ({ ...actualOwned, isOwnedSurfacePid: (pid: number) => pid === 7 }));
const actualCursorScope = { ...(await import("../computer/cursor-scope.js")) };
mock.module("../computer/cursor-scope.js", () => ({ ...actualCursorScope, currentCursorIdentity: () => undefined }));
mock.module("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	getCurrentCursorPosition: () => ({ x: 1, y: 2 }),
	postKeyboardEvent: () => undefined,
	postMouseEvent: () => undefined,
	postScrollEvent: () => undefined,
	postUnicodeText: () => undefined,
	warpCursorPosition: () => undefined,
}));

const { MacOSInputController, typeCharacterDelayMilliseconds, setOnscreenWindowIdsSourceForTesting } = await import(
	"./macos-input.js"
);
setOnscreenWindowIdsSourceForTesting(() => []);

function makeController(delivery: "background" | "attended"): InstanceType<typeof MacOSInputController> {
	return new MacOSInputController(undefined, undefined, () => false, undefined, delivery, false);
}

it.failing(
	"#given any OPENCUA_TYPE_CHARACTER_DELAY_MS value #when reading the typing delay #then it is a non-negative integer no larger than 2^31-1 (invariant inv-870)",
	() => {
		const specials = [
			"1e3",
			"0x10",
			"1e21",
			"4.0",
			" 7 ",
			"-0",
			"9007199254740993",
			"",
			"abc",
			"-5",
			"2147483648",
			"0b11",
			"NaN",
			"Infinity",
		];
		const run = forAll(gen.oneOf(gen.pick(specials), gen.string()), (raw) => {
			const value = typeCharacterDelayMilliseconds({ OPENCUA_TYPE_CHARACTER_DELAY_MS: raw });
			expect(Number.isInteger(value)).toBe(true);
			expect(value >= 0).toBe(true);
			expect(Object.is(value, -0)).toBe(false);
			expect(value <= 2147483647).toBe(true);
		});
		expect(run.cases).toBe(200);
	},
);

it("#given random resolving and rejecting tasks across pids #when serialized under background delivery #then each lane runs one at a time in order and leaves no chain entry (invariant inv-876)", async () => {
	const taskGen = gen.array(gen.tuple(gen.int(1, 3), gen.bool(0.3), gen.int(0, 3)), { min: 0, max: 12 });
	const run = await forAllAsync(
		taskGen,
		async (tasks) => {
			const controller = makeController("background");
			const active = new Map<number, number>();
			const order = new Map<number, number[]>();
			const results: Promise<unknown>[] = [];
			let overlap = false;
			tasks.forEach(([pid, reject, ticks], index) => {
				const serialize = controller["serialize"].bind(controller);
				const result = serialize(pid, async () => {
					if ((active.get(pid) ?? 0) > 0) overlap = true;
					active.set(pid, (active.get(pid) ?? 0) + 1);
					order.set(pid, [...(order.get(pid) ?? []), index]);
					for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
					active.set(pid, (active.get(pid) ?? 1) - 1);
					if (reject) throw new Error("task failed");
					return index;
				});
				results.push(result.catch(() => undefined));
			});
			await Promise.all(results);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(overlap).toBe(false);
			for (const pid of [1, 2, 3]) {
				const expected = tasks.flatMap(([p], index) => (p === pid ? [index] : []));
				expect(order.get(pid) ?? []).toEqual(expected);
			}
			expect(controller["appGestureChains"].size).toBe(0);
			controller.close();
		},
		{ cases: 60 },
	);
	expect(run.cases).toBe(60);
});

it("#given arbitrary numbers #when setTarget or rememberTargetWindow get them as pid #then exactly the non positive safe integers are rejected (invariant inv-877)", async () => {
	const specials = [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		-1,
		0,
		-0,
		1.5,
		2 ** 53,
		2 ** 53 - 1,
		1,
		42,
	];
	const run = await forAllAsync(
		gen.oneOf(gen.pick(specials), gen.int(-1000, 1000), gen.float(-1e6, 1e6)),
		async (pid) => {
			const valid = Number.isSafeInteger(pid) && pid > 0;
			const controller = makeController("background");
			let threw = false;
			try {
				controller.setTarget(pid);
			} catch {
				threw = true;
			}
			expect(threw).toBe(!valid);
			if (!valid) {
				await expect(controller.rememberTargetWindow(pid, undefined, [])).rejects.toThrow(
					"target pid must be a positive integer",
				);
			}
			controller.close();
		},
	);
	expect(run.cases).toBe(200);
});

it("#given each delivery and pid kind #when routing an event #then the routed pid is undefined only under attended delivery for no or non-owned pid (invariant inv-875)", () => {
	const run = exhaustive<["background" | "attended", number | undefined]>(
		[
			["background", "attended"],
			[undefined, 7, 5],
		],
		(delivery, pid) => {
			const controller = makeController(delivery);
			let refused = false;
			try {
				controller["assertDeliverable"](pid);
			} catch {
				refused = true;
			}
			if (!refused) {
				const routed = controller["routedPid"](pid);
				if (routed === undefined) {
					expect(delivery).toBe("attended");
					expect(pid === undefined || pid !== 7).toBe(true);
				}
			} else {
				expect(delivery === "background" && pid === undefined).toBe(true);
			}
			controller.close();
		},
	);
	expect(run.cases).toBe(6);
});
