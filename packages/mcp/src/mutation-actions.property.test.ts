import { expect, it, mock } from "bun:test";
import type {
	ComputerInterface,
	ComputerUseMouseButton,
	InputObservation,
	KeyModifierName,
	Point,
} from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import type { ClickActionInput } from "./tool-schemas.js";

type Frame = { x: number; y: number; width: number; height: number };
type Button = "left" | "right" | "middle";
type Delivery = "attended" | "background";

interface Effects {
	presses: number;
	delivered: number;
	performs: string[];
	clicks: { point: Point; button: ComputerUseMouseButton; count: number }[];
	atPosition: Point[];
	moves: Point[];
}

function fresh(): Effects {
	return { presses: 0, delivered: 0, performs: [], clicks: [], atPosition: [], moves: [] };
}

const state: { effects: Effects; pressElement: (call: number) => void } = {
	effects: fresh(),
	pressElement: () => undefined,
};

function reset(pressElement: (call: number) => void = () => undefined): void {
	state.effects = fresh();
	state.pressElement = pressElement;
}

const realCore = { ...(await import("@opencua/core")) };
mock.module("@opencua/core", () => ({
	...realCore,
	normalizeModifiers: (modifiers: readonly KeyModifierName[] | undefined) => [...new Set(modifiers ?? [])],
	pressElement: async () => {
		state.effects.presses += 1;
		state.pressElement(state.effects.presses);
	},
	clickPoint: async (_computer: unknown, point: Point, button: ComputerUseMouseButton, count: number) => {
		state.effects.clicks.push({ point, button, count });
	},
	withTargetedApp: async (_computer: unknown, _pid: unknown, run: () => Promise<void>) => {
		await run();
	},
}));
mock.module("./guarded-session.js", () => ({
	observedPointToScreen: (_observation: unknown, point: Point) => point,
	validateElement: () => undefined,
	validatePoint: () => undefined,
}));
const { click, clickResolvedTarget } = await import("./mutation-actions.js");

const PID = 1234;
const OBS = {} as unknown as InputObservation;
const VALID: Frame = { x: 10, y: 20, width: 40, height: 20 };
const RAW_MODS: readonly string[] = ["shift", "command", "option", "control"];
const MODS: readonly KeyModifierName[] = RAW_MODS.map((name) => name as KeyModifierName);
const AX_ERROR = (): never => {
	throw new Error("AXPress failed with AXError -25205");
};

function fake(options: {
	readonly delivery: Delivery;
	readonly frame: Frame | undefined;
	readonly pressOk?: ((call: number) => boolean) | undefined;
	readonly isWeb?: boolean | undefined;
}): ComputerInterface {
	let calls = 0;
	const base = {
		delivery: options.delivery,
		performAction: async (_pid: number, _index: number, action: string) => {
			state.effects.performs.push(action);
		},
		elementFrame: async () => options.frame,
		pressAtPosition: async (_pid: number, point: Point) => {
			calls += 1;
			state.effects.atPosition.push(point);
			const ok = options.pressOk === undefined ? true : options.pressOk(calls);
			if (ok) state.effects.delivered += 1;
			return ok;
		},
		move: async (point: Point) => {
			state.effects.moves.push(point);
		},
		...(options.isWeb === undefined ? {} : { isWebElement: async () => options.isWeb === true }),
	};
	return base as unknown as ComputerInterface;
}

function finite(point: Point): boolean {
	return Number.isFinite(point.x) && Number.isFinite(point.y);
}

const frameGen = gen.record<Frame>({
	x: gen.float(-5000, 5000),
	y: gen.float(-5000, 5000),
	width: gen.float(0.5, 2000),
	height: gen.float(0.5, 2000),
});
const badNumber = gen.oneOf(
	gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
	gen.float(1, 500),
);
const badFrameGen = gen.record<Frame>({ x: badNumber, y: badNumber, width: badNumber, height: badNumber });

it("#given an element click with any mouse button and modifiers #when click runs in the background #then right and middle never press and click the frame centre once with that button (fix 63166ab)", async () => {
	type Case = { button: Button | undefined; mods: KeyModifierName[]; index: number; frame: Frame | undefined };
	const run = await forAllAsync(
		gen.record<Case>({
			button: gen.pick<Button | undefined>(["left", "right", "middle", undefined]),
			mods: gen.array(gen.pick(MODS), { max: 4 }),
			index: gen.int(0, 50),
			frame: gen.oneOf<Frame | undefined>(gen.constant(undefined), frameGen),
		}),
		async (c) => {
			reset();
			const input = {
				element_index: String(c.index),
				...(c.button === undefined ? {} : { mouse_button: c.button }),
				...(c.mods.length === 0 ? {} : { modifiers: c.mods }),
			} as ClickActionInput;
			let error: unknown;
			try {
				await click(fake({ delivery: "background", frame: c.frame }), PID, OBS, input);
			} catch (caught: unknown) {
				error = caught;
			}
			const effects = state.effects;
			const button = c.button ?? "left";
			if (button === "left") {
				if (c.mods.length === 0) expect(effects.presses).toBe(1);
				return;
			}
			expect(effects.performs).toEqual([]);
			expect(effects.presses).toBe(0);
			if (c.frame === undefined) {
				expect(String(error)).toContain("no on-screen frame");
				expect(effects.clicks.length + effects.atPosition.length).toBe(0);
				return;
			}
			expect(error).toBeUndefined();
			expect(effects.clicks).toEqual([
				{
					point: { x: c.frame.x + c.frame.width / 2, y: c.frame.y + c.frame.height / 2 },
					button,
					count: 1,
				},
			]);
		},
		{ cases: 200 },
	);
	expect(run.cases).toBe(200);
});

it.failing(
	"#given any numeric click_count #when an element is right-clicked #then clickPoint receives a finite integer press count of at least one (invariant inv-1397)",
	async () => {
		const run = await forAllAsync(
			gen.oneOf(
				gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 0.5, 1, 2.9, 3, 1e9]),
				gen.float(-10, 10),
			),
			async (count) => {
				reset();
				const input = { element_index: "3", mouse_button: "right", click_count: count } as ClickActionInput;
				await click(fake({ delivery: "background", frame: VALID }), PID, OBS, input);
				const first = state.effects.clicks[0];
				expect(first).toBeDefined();
				const sent = first === undefined ? Number.NaN : first.count;
				expect(Number.isInteger(sent) && sent >= 1).toBe(true);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	},
);

it.failing(
	"#given pressAtPosition succeeds k times then fails #when an AXError press falls back to a pointer click #then exactly pressCount presses are delivered (invariant inv-1398)",
	async () => {
		const run = await forAllAsync(
			gen.map(gen.tuple<[number, number]>(gen.int(1, 4), gen.int(0, 3)), ([count, k]) => ({
				count,
				k: Math.min(k, count - 1),
			})),
			async (c) => {
				reset(AX_ERROR);
				const input = { element_index: "3", click_count: c.count } as ClickActionInput;
				await click(
					fake({ delivery: "background", frame: VALID, pressOk: (call) => call <= c.k }),
					PID,
					OBS,
					input,
				);
				const viaPointer = state.effects.clicks.reduce((sum, entry) => sum + entry.count, 0);
				expect(state.effects.delivered + viaPointer).toBe(c.count);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	},
);

it.failing(
	"#given a resolved target with a malformed frame and hoverFirst #when clickResolvedTarget runs #then computer.move never receives a non-finite point (invariant inv-1401)",
	async () => {
		type Case = {
			frame: Frame;
			press: "auto" | "accessibility" | undefined;
			button: "left" | "right";
			actions: readonly string[];
		};
		const run = await forAllAsync(
			gen.record<Case>({
				frame: badFrameGen,
				press: gen.pick<"auto" | "accessibility" | undefined>([undefined, "auto", "accessibility"]),
				button: gen.pick<"left" | "right">(["left", "right"]),
				actions: gen.pick<readonly string[]>([[], ["AXShowMenu"], ["AXPress"], ["AXPress", "AXShowMenu"]]),
			}),
			async (c) => {
				reset();
				try {
					await clickResolvedTarget(fake({ delivery: "background", frame: VALID }), PID, OBS, {
						elementIndex: 3,
						actions: c.actions,
						frame: c.frame,
						press: c.press,
						hoverFirst: true,
						mouseButton: c.button,
					});
				} catch {
					// a refusal is allowed
				}
				expect(state.effects.moves.every(finite)).toBe(true);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	},
);

it.failing(
	"#given an element frame with non-finite fields #when an AXError press falls back to the pointer #then every pointer point is finite (invariant inv-1400)",
	async () => {
		const run = await forAllAsync(
			badFrameGen,
			async (frame) => {
				reset(AX_ERROR);
				try {
					await click(fake({ delivery: "background", frame }), PID, OBS, {
						element_index: "3",
					} as ClickActionInput);
				} catch {
					// a refusal is allowed
				}
				expect(state.effects.atPosition.every(finite)).toBe(true);
				expect(state.effects.clicks.every((entry) => finite(entry.point))).toBe(true);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	},
);

it("#given any delivery button press actions and web flag #when click or clickResolvedTarget runs #then delivery is foreground iff attended and the real pointer clicked (invariant inv-1402)", async () => {
	type Case = {
		which: "click" | "resolved";
		delivery: Delivery;
		button: Button;
		press: "auto" | "accessibility" | "pointer" | undefined;
		actions: readonly string[];
		count: number;
		isWeb: boolean | undefined;
	};
	const run = await forAllAsync(
		gen.record<Case>({
			which: gen.pick<"click" | "resolved">(["click", "resolved"]),
			delivery: gen.pick<Delivery>(["attended", "background"]),
			button: gen.pick<Button>(["left", "right", "middle"]),
			press: gen.pick<"auto" | "accessibility" | "pointer" | undefined>([
				undefined,
				"auto",
				"accessibility",
				"pointer",
			]),
			actions: gen.pick<readonly string[]>([[], ["AXPress"], ["AXShowMenu"], ["AXPress", "AXShowMenu"]]),
			count: gen.int(1, 2),
			isWeb: gen.pick<boolean | undefined>([undefined, true, false]),
		}),
		async (c) => {
			reset();
			const computer = fake({ delivery: c.delivery, frame: VALID, isWeb: c.isWeb });
			const result =
				c.which === "click"
					? await click(
							computer,
							PID,
							OBS,
							{ element_index: "3", mouse_button: c.button, click_count: c.count } as ClickActionInput,
							c.actions,
						)
					: await clickResolvedTarget(computer, PID, OBS, {
							elementIndex: 3,
							actions: c.actions,
							frame: VALID,
							press: c.press,
							clickCount: c.count,
							mouseButton: c.button,
						});
			const pointer = state.effects.clicks.length > 0;
			expect(result.delivery === "foreground").toBe(c.delivery === "attended" && pointer);
			if (c.delivery === "attended" && (c.which === "click" || c.press !== "accessibility")) {
				expect(result.route).not.toBe("accessibility");
			}
		},
		{ cases: 400 },
	);
	expect(run.cases).toBe(400);
});
