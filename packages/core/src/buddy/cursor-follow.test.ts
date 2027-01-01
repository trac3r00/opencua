import { describe, expect, it } from "bun:test";
import {
	type FollowCursorOverlay,
	MainCursorFollower,
	type ScreenPoint,
	computeFollowTarget,
} from "./cursor-follow.js";

function createFakeOverlay(): {
	readonly overlay: FollowCursorOverlay;
	readonly moves: ScreenPoint[];
	hides: number;
} {
	const state = {
		moves: [] as ScreenPoint[],
		hides: 0,
		overlay: {
			set(x: number, y: number): void {
				state.moves.push({ x, y });
			},
			hide(): void {
				state.hides += 1;
			},
		},
	};
	return state;
}

describe("MainCursorFollower #given a real pointer and virtual overlay", () => {
	it("#when disabled #then tick stays docked and emits zero overlay moves", () => {
		const fake = createFakeOverlay();
		const follower = new MainCursorFollower(() => ({ x: 100, y: 200 }), fake.overlay);
		expect(follower.tick()).toBeNull();
		expect(fake.moves).toEqual([]);
		expect(follower.snapshot().docked).toBe(true);
	});

	it("#when enabled on right or left side #then it follows with non-occluding offset and smoothing", () => {
		let main: ScreenPoint = { x: 100, y: 200 };
		const fake = createFakeOverlay();
		const follower = new MainCursorFollower(() => main, fake.overlay, {
			side: "right",
			offsetX: 30,
			offsetY: 20,
			smoothing: 0.5,
		});
		follower.setEnabled(true);

		const first = follower.tick();
		expect(first).toEqual({ x: 130, y: 220 });
		expect(fake.moves).toEqual([{ x: 130, y: 220 }]);

		expect(follower.tick()).toEqual({ x: 130, y: 220 });
		expect(fake.moves).toHaveLength(1);

		main = { x: 200, y: 200 };
		const second = follower.tick();
		expect(second).toEqual({ x: 180, y: 220 });
		expect(fake.moves).toHaveLength(2);

		expect(computeFollowTarget({ x: 100, y: 200 }, "left", 30, 20)).toEqual({ x: 70, y: 220 });
	});

	it("#when an agent becomes active or follower is disabled #then it docks and hides immediately", () => {
		const fake = createFakeOverlay();
		const follower = new MainCursorFollower(() => ({ x: 50, y: 50 }), fake.overlay);
		follower.setEnabled(true);
		follower.tick();
		expect(follower.snapshot().docked).toBe(false);

		follower.setAgentActive(true);
		expect(fake.hides).toBe(1);
		expect(follower.snapshot().docked).toBe(true);
		expect(follower.tick()).toBeNull();

		follower.setAgentActive(false);
		follower.tick();
		expect(follower.snapshot().docked).toBe(false);

		follower.setEnabled(false);
		expect(fake.hides).toBe(2);
		expect(follower.snapshot().docked).toBe(true);
	});
});
