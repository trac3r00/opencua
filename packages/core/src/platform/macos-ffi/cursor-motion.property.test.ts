import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";
import type { MotionSample } from "../../computer/retarget.js";
import type { CursorMotionConfig } from "./cursor-motion-config.js";
import { type FlyingMove, planCursorMotion, prepareCursorMotion } from "./cursor-motion.js";

const STYLES: readonly CursorMotionConfig[] = [
	{ style: "adaptive" },
	{ style: "spring_settle" },
	{ style: "signature_arc" },
	{ style: "comet_swoop" },
];

class FakeSocket extends EventEmitter {
	readonly writes: string[] = [];
	reply: string | undefined;
	write(data: string): boolean {
		this.writes.push(data);
		if (this.reply !== undefined && data.endsWith("state\n")) {
			this.emit("data", Buffer.from(this.reply, "utf8"));
		}
		return true;
	}
}

function asSocket(fake: FakeSocket): Socket {
	return fake as unknown as Socket;
}

interface Payload {
	readonly arrival: unknown;
	readonly samples: readonly unknown[];
}

function parsePayload(command: string): Payload {
	const start = command.indexOf("trajectory ");
	if (start < 0) throw new Error(`not a trajectory: ${command}`);
	const value: unknown = JSON.parse(command.slice(start + "trajectory ".length));
	if (typeof value !== "object" || value === null || !("samples" in value) || !Array.isArray(value.samples)) {
		throw new Error("payload without samples");
	}
	return { arrival: "arrival" in value ? value.arrival : undefined, samples: value.samples };
}

const coord = gen.oneOf(gen.int(-1_000_000, 1_000_000), gen.float(-5000, 5000), gen.constant(0));

describe("#given cursor motion planning #when commands are built #then playback data is consistent", () => {
	it("#given a flight in progress and a nearby new target #when planCursorMotion retargets #then samples are non-empty, rebased, non-decreasing and end at the new point (invariant inv-683)", () => {
		const run = forAll(
			gen.record({
				n: gen.int(2, 50),
				steps: gen.array(gen.float(0.005, 0.05), { min: 50, max: 50 }),
				sx: gen.float(-2000, 2000),
				sy: gen.float(-2000, 2000),
				tx: gen.float(-2000, 2000),
				ty: gen.float(-2000, 2000),
				frac: gen.float(0, 0.999),
				angle: gen.float(0, Math.PI * 2),
				dist: gen.float(0.5, 59),
				style: gen.pick(STYLES),
			}),
			({ n, steps, sx, sy, tx, ty, frac, angle, dist, style }) => {
				const samples: MotionSample[] = [];
				let t = 0;
				for (let i = 0; i < n; i += 1) {
					const k = i / (n - 1);
					samples.push({ t, x: sx + (tx - sx) * k, y: sy + (ty - sy) * k, heading: 0 });
					t += steps[i] ?? 0.01;
				}
				const arrival = samples.at(-1)?.t ?? 0;
				const startedAt = 1000;
				const now = startedAt + Math.floor(frac * arrival * 1000);
				const flying: FlyingMove = { samples, startedAt, target: { x: tx, y: ty } };
				const point = { x: tx + Math.cos(angle) * dist, y: ty + Math.sin(angle) * dist };
				const state = { x: sx, y: sy, shown: true, reducedMotion: false };
				const { move } = planCursorMotion(point, state, style, flying, now);
				expect(move.startedAt).toBe(now);
				expect(move.samples.length).toBeGreaterThan(0);
				const first = move.samples[0];
				expect(first === undefined ? -1 : first.t).toBeGreaterThanOrEqual(0);
				for (let i = 1; i < move.samples.length; i += 1) {
					expect(move.samples[i]?.t ?? -1).toBeGreaterThanOrEqual(
						move.samples[i - 1]?.t ?? Number.POSITIVE_INFINITY,
					);
				}
				const last = move.samples.at(-1);
				expect(Math.abs((last?.x ?? Number.POSITIVE_INFINITY) - point.x)).toBeLessThan(1e-6);
				expect(Math.abs((last?.y ?? Number.POSITIVE_INFINITY) - point.y)).toBeLessThan(1e-6);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given finite points, states and an ongoing flight #when planCursorMotion builds the command #then it is one trajectory line of valid JSON with finite 4-tuples and finite non-negative arrival (invariant inv-682)", () => {
		const run = forAll(
			gen.record({
				px: coord,
				py: coord,
				sx: coord,
				sy: coord,
				shown: gen.bool(),
				reduced: gen.bool(0.3),
				style: gen.pick(STYLES),
				same: gen.bool(0.2),
				dx: gen.float(-40, 40),
				dy: gen.float(-40, 40),
				offset: gen.int(-10_000, 10_000),
			}),
			({ px, py, sx, sy, shown, reduced, style, same, dx, dy, offset }) => {
				const point = { x: px, y: py };
				const state = same
					? { x: px, y: py, shown, reducedMotion: reduced }
					: { x: sx, y: sy, shown, reducedMotion: reduced };
				const first = planCursorMotion(point, state, style, undefined, 50_000);
				const second = planCursorMotion(
					{ x: px + dx, y: py + dy },
					{ x: px, y: py, shown: true, reducedMotion: false },
					style,
					first.move,
					50_000 + offset,
				);
				for (const command of [first.command, second.command]) {
					expect(command.startsWith("trajectory ")).toBe(true);
					expect(command.indexOf("\n")).toBe(command.length - 1);
					const payload = parsePayload(command);
					expect(typeof payload.arrival).toBe("number");
					const arrival = typeof payload.arrival === "number" ? payload.arrival : Number.NaN;
					expect(Number.isFinite(arrival)).toBe(true);
					expect(arrival).toBeGreaterThanOrEqual(0);
					for (const sample of payload.samples) {
						expect(Array.isArray(sample)).toBe(true);
						const tuple: readonly unknown[] = Array.isArray(sample) ? sample : [];
						expect(tuple.length).toBe(4);
						for (const v of tuple) expect(typeof v === "number" && Number.isFinite(v)).toBe(true);
					}
				}
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given caller formatted set commands and other commands #when prepareCursorMotion runs #then well-formed integer sets are planned and anything else passes through unchanged (invariant inv-687)", async () => {
		const shapes: { scope: string; command: string }[] = [];
		const listed = exhaustive<[string, number, number]>(
			[
				["", "pid 1 ", "pid 98765 "],
				[0, -1, 7, -2048, 1_000_000],
				[0, 3, -999],
			],
			(scope, x, y) => {
				shapes.push({ scope, command: `${scope}set ${String(x)} ${String(y)}\n` });
				return true;
			},
		);
		expect(listed.cases).toBe(45);
		for (const { scope, command } of shapes) {
			const fake = new FakeSocket();
			fake.reply = '{"x":5,"y":5,"shown":true,"reducedMotion":false}\n';
			const result = await prepareCursorMotion(asSocket(fake), command, { style: "adaptive" });
			expect(result.startsWith(`${scope}trajectory `)).toBe(true);
			expect(fake.writes).toEqual([`${scope}state\n`]);
		}
		const run = await forAllAsync(
			gen.record({
				scope: gen.pick(["", "pid 1 ", "pid 4242 "]),
				x: gen.int(-1_000_000, 1_000_000),
				y: gen.int(-1_000_000, 1_000_000),
				other: gen.pick([
					"track\n",
					"set-direct 1 2\n",
					"set 1 2",
					"set +1 2\n",
					"pid x set 1 2\n",
					"hide\n",
					"set 1 2 3\n",
					"",
					"set 1  2\n",
				]),
				pickOther: gen.bool(0.4),
			}),
			async ({ scope, x, y, other, pickOther }) => {
				const fake = new FakeSocket();
				fake.reply = '{"x":5,"y":5,"shown":true,"reducedMotion":false}\n';
				const command = pickOther ? other : `${scope}set ${String(x)} ${String(y)}\n`;
				const result = await prepareCursorMotion(asSocket(fake), command, { style: "adaptive" });
				if (pickOther) {
					expect(result).toBe(command);
					expect(fake.writes.length).toBe(0);
				} else {
					expect(result.startsWith(`${scope}trajectory `)).toBe(true);
					expect(fake.writes).toEqual([`${scope}state\n`]);
				}
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});
});
