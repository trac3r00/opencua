import { describe, expect, it } from "bun:test";

import { refreshWindowListSnapshot, snapshottedList, withWindowListSnapshot } from "./window-list-snapshot.js";
import type { ListedWindow } from "./window-list.js";

function window(id: number): ListedWindow {
	return { id, ownerPid: 1, layer: 0, ownerName: "App", title: "", bounds: { x: 0, y: 0, width: 1, height: 1 } };
}

describe("window list snapshot #given a read that asks for the same list several times", () => {
	it("#when inside a snapshot #then each list is read once, across awaits, and a refresh reads it again", async () => {
		let reads = 0;
		const read = () => {
			reads += 1;
			return [window(reads)];
		};

		const seen = await withWindowListSnapshot(async () => {
			const first = snapshottedList(true, read);
			await Promise.resolve();
			const second = snapshottedList(true, read);
			const offScreen = snapshottedList(false, read);
			refreshWindowListSnapshot();
			const refreshed = snapshottedList(true, read);
			return [first, second, offScreen, refreshed].map((list) => list?.[0]?.id);
		});

		expect(seen).toEqual([1, 1, 2, 3]);
		expect(reads).toBe(3);
	});

	it("#when outside any snapshot #then every call reads", () => {
		let reads = 0;
		const read = () => {
			reads += 1;
			return [window(reads)];
		};

		snapshottedList(true, read);
		snapshottedList(true, read);

		expect(reads).toBe(2);
	});

	it("#when two snapshots run at once #then neither sees the other's list", async () => {
		const [left, right] = await Promise.all([
			withWindowListSnapshot(async () => {
				await Promise.resolve();
				return snapshottedList(true, () => [window(10)])?.[0]?.id;
			}),
			withWindowListSnapshot(async () => snapshottedList(true, () => [window(20)])?.[0]?.id),
		]);

		expect([left, right]).toEqual([10, 20]);
	});
});
