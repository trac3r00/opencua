import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { vi } from "@opencua/test-support";

const launched = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock("node:child_process", () => ({
	spawn: (command: string, args: readonly string[]) => {
		launched.order.push(`spawn:${command} ${args.join(" ")}`);
		const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
		queueMicrotask(() => child.emit("close", 0));
		return child;
	},
}));

const { TYPING_PAUSE_SECONDS, waitForTypingPause } = await import("./macos-physical-intent.js");
const { spawnOpenLauncher } = await import("./macos-open-app.js");

describe("#given the person is typing #when something that can take the front waits for a pause", () => {
	it("#then it waits until the keyboard has been quiet long enough, and no longer", async () => {
		let clock = 0;
		// The last key was pressed at t=0 and none after: the pause is reached once the clock passes it.
		const sinceKeyDown = (): number => clock / 1000;

		const waited = waitForTypingPause(sinceKeyDown, {
			pollMs: 1,
			maxWaitMs: 10_000,
			now: () => clock,
		});
		while (clock < TYPING_PAUSE_SECONDS * 1000) {
			clock += 100;
			await new Promise((resolve) => setTimeout(resolve, 2));
		}

		expect(await waited).toBe(true);
	});

	it("#then someone typing without a break still gets it once the bound runs out", async () => {
		let clock = 0;
		const waited = waitForTypingPause(() => 0, { pollMs: 1, maxWaitMs: 500, now: () => clock });
		clock = 501;

		expect(await waited).toBe(false);
	});

	it("#then a keyboard idle long ago lets it go at once", async () => {
		expect(await waitForTypingPause(() => Number.POSITIVE_INFINITY, { maxWaitMs: 0 })).toBe(true);
	});
});

describe("#given a background launcher that waits for a typing pause #when it opens an app", () => {
	it("#then open runs only after the pause resolved", async () => {
		launched.order.length = 0;
		let release = (): void => undefined;
		const pause = new Promise<void>((resolve) => {
			release = resolve;
		});
		const launcher = spawnOpenLauncher({
			typingPause: async () => {
				launched.order.push("pause:start");
				await pause;
				launched.order.push("pause:end");
			},
		});

		const launch = launcher.launch("Calculator");
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(launched.order).toEqual(["pause:start"]);
		release();
		await launch;

		expect(launched.order).toEqual(["pause:start", "pause:end", "spawn:open -g -a Calculator"]);
	});
});
