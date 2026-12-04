import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { forAll, gen, vi } from "@opencua/test-support";
import { createNotifier } from "./notify.js";
import type { NotificationDependencies, NotificationProcess } from "./notify.js";

class FakeProcess extends EventEmitter implements NotificationProcess {
	readonly kill = vi.fn<(signal: NodeJS.Signals) => void>();
}

class HostileProcess implements NotificationProcess {
	constructor(
		private readonly onceThrows: boolean,
		private readonly killThrows: boolean,
	) {}
	kill(_signal: NodeJS.Signals): void {
		if (this.killThrows) throw new Error("kill failed");
	}
	once(
		_event: "error" | "close",
		_listener: ((error: unknown) => void) | ((code: number | null) => void),
	): NotificationProcess {
		if (this.onceThrows) throw new Error("once failed");
		return this;
	}
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("notify properties", () => {
	it.failing(
		"#given any strings and a hostile spawn or child #when a notification is requested #then the notifier never throws (invariant inv-1406)",
		() => {
			vi.stubEnv("OPENCUA_NOTIFICATIONS", "on");
			const text = gen.oneOf(gen.string(), gen.pick(["", "\uD800", "\uDFFF x", '"\\\n\r\u2028']));
			const run = forAll(
				gen.tuple(
					text,
					text,
					gen.pick(["spawnThrows", "onceThrows", "killThrows", "ok"] as const),
					gen.pick([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e15]),
				),
				([title, body, mode, clock]) => {
					const spawn: NotificationDependencies["spawn"] = () => {
						if (mode === "spawnThrows") throw new Error("spawn failed");
						return new HostileProcess(mode === "onceThrows", mode === "killThrows");
					};
					const notify = createNotifier({ spawn, now: () => clock, timeoutMs: 1 });
					expect(() => notify(title, body, { subtitle: body })).not.toThrow();
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given a finite non-decreasing clock #when notifications are requested #then spawns match a ten second dedupe model (invariant inv-1408)", () => {
		vi.stubEnv("OPENCUA_NOTIFICATIONS", "on");
		const keys: readonly (readonly [string, string])[] = [
			["opencua", "restarted"],
			['a "q"', "b\\c"],
			["é한😀", ""],
		];
		const step = gen.tuple(
			gen.int(0, keys.length - 1),
			gen.oneOf(gen.pick([0, 1, 9_999, 10_000, 10_001]), gen.int(0, 30_000)),
		);
		const run = forAll(gen.tuple(gen.int(-1_000_000, 1_000_000), gen.array(step, { max: 40 })), ([start, steps]) => {
			let clock = start;
			let spawned = 0;
			const spawn: NotificationDependencies["spawn"] = () => {
				spawned += 1;
				const child = new FakeProcess();
				queueMicrotask(() => child.emit("close", 0));
				return child;
			};
			const notify = createNotifier({ spawn, now: () => clock, timeoutMs: 1 });
			const last = new Map<number, number>();
			let expected = 0;
			for (const [index, delta] of steps) {
				clock += delta;
				const pair = keys[index];
				if (pair === undefined) continue;
				const previous = last.get(index);
				if (previous === undefined || clock - previous >= 10_000) {
					expected += 1;
					last.set(index, clock);
				}
				notify(pair[0], pair[1]);
				expect(spawned).toBe(expected);
			}
		});
		expect(run.cases).toBe(200);
	});
});
