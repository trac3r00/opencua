import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { ManagedDisplaySpaces } from "./macos-ffi/sls-spaces.js";

function display(displayIdentifier: string, first: number, currentSpaceId = first): ManagedDisplaySpaces {
	return {
		displayIdentifier,
		currentSpaceId,
		spaces: [first, first + 1, first + 2].map((id) => ({ id, type: 0 })),
	};
}

function fixture() {
	return {
		rows: [display("L", 10), display("R", 20)],
		ids: new Map([
			["L", 1],
			["R", 2],
		]),
		windows: new Map([
			[101, [11]],
			[102, [12]],
			[201, [21]],
		]),
		present: false,
		activated: [] as number[],
		raised: [] as number[],
		polls: 0,
		onActivate: () => {},
		tick: () => {},
	};
}

let host = fixture();
beforeEach(() => {
	host = fixture();
});

mock.module("./macos-ffi/sls-spaces.js", () => ({
	managedDisplaySpaces: () => host.rows,
	spacesForWindows: () => host.windows,
}));
mock.module("./macos-ffi/display-list.js", () => ({ onlineDisplayIdentifiers: () => host.ids }));
mock.module("./macos-ffi/accessibility.js", () => ({
	isAccessibilityWindow: (pid: number, id: number) => pid === id + 1 && host.windows.has(id),
	raiseWindowInApp: (_pid: number, id: number) => {
		host.raised.push(id);
		return true;
	},
}));
mock.module("./macos-ffi/workspace.js", () => ({
	activateApplication: (pid: number) => {
		host.activated.push(pid);
		host.onActivate();
		return true;
	},
}));
mock.module("./user-presence.js", () => ({
	readUserPresence: () => ({ present: host.present, thresholdSeconds: 60 }),
	userPresentWouldRaise: () => new Error("person present"),
}));
mock.module("node:timers/promises", () => ({
	setTimeout: async () => {
		await Promise.resolve();
		host.polls++;
		host.tick();
	},
}));
const { showSpaceOfWindow } = await import("./macos-spaces.js");
const show = (id: number) => showSpaceOfWindow(id + 1, id, "background");

describe("showSpaceOfWindow with changing WindowServer snapshots", () => {
	it("refuses unowned, missing, offline, unknown and ambiguous destinations before activation", async () => {
		expect(await showSpaceOfWindow(888, 101, "background")).toBe(false);
		for (const spaces of [[], [99], [11, 12], [11, 21], [11, 99]]) {
			host.windows.set(101, spaces);
			expect(await show(101)).toBe(false);
		}
		host.windows.set(101, [11]);
		host.ids.delete("L");
		expect(await show(101)).toBe(false);
		expect(host.activated).toEqual([]);
		expect(host.raised).toEqual([]);
	});

	it("never counts a moved window on some other visible Space as the requested switch", async () => {
		host.tick = () => host.windows.set(101, [20]);
		expect(await show(101)).toBe(false);
		expect(host.activated).toEqual([102]);
	});

	it("checks for a returning person before raising and recovers after a denied request", async () => {
		host.onActivate = () => {
			host.present = true;
		};
		await expect(show(101)).rejects.toThrow("person present");
		expect(host.raised).toEqual([]);
		await expect(show(102)).rejects.toThrow("person present");
		host.windows.set(201, [20, 21]);
		expect(await show(201)).toBe(true);
		expect(host.activated).toEqual([102]);
	});

	it("revalidates presence and target identity after waiting, even for a different display", async () => {
		host.tick = () => {
			host.rows = [display("L", 10, 11), display("R", 20)];
			host.windows.set(102, [22]);
			host.present = true;
		};
		const results = await Promise.allSettled([show(101), show(102), show(201)]);
		expect(results.map((result) => (result.status === "fulfilled" ? result.value : "denied"))).toEqual([
			true,
			false,
			"denied",
		]);
		expect(host.activated).toEqual([102]);
		expect(host.raised).toEqual([101]);
	});

	it("bounds a failed transition and releases the queue for the next request", async () => {
		host.tick = () => {
			if (host.raised.includes(201)) host.rows = [display("L", 10), display("R", 20, 21)];
		};
		expect(await Promise.all([show(101), show(201)])).toEqual([false, true]);
		expect(host.polls).toBe(26);
	});

	it("serializes 128 four-request waves across reorder, unplug, remap and window migration", async () => {
		for (let wave = 0; wave < 128; wave++) {
			host = fixture();
			const mode = wave % 4;
			host.tick = () => {
				if (host.polls % 2 !== 0) return;
				const current = host.raised.at(-1);
				const left = display("L", 10, current === 102 ? 12 : 11);
				const right = display("R", 20, current === 201 ? 21 : 20);
				host.rows = mode === 1 ? [left] : [right, left];
				if (mode === 2) host.ids.set("R", 8);
				if (mode === 3) host.windows.set(201, [12]);
			};
			expect(await Promise.all([show(101), show(101), show(201), show(102)])).toEqual([
				true,
				true,
				mode === 0,
				true,
			]);
			const expected = mode === 0 ? [101, 201, 102] : [101, 102];
			expect(host.activated).toEqual(expected.map((id) => id + 1));
			expect(host.raised).toEqual(expected);
			expect(host.polls).toBe(expected.length * 2);
		}
	});
});
