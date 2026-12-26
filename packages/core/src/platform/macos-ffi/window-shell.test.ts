import { afterEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import { currentSystemPrompts } from "../system-prompts.js";
import type { ListedWindow } from "./window-list.js";
import * as windowListing from "./window-list.js";
import { drawnWindowId, eventWindow, eventWindowId, findShell } from "./window-shell.js";

function listed(id: number, bounds: ListedWindow["bounds"], partial: Partial<ListedWindow> = {}): ListedWindow {
	return { id, ownerPid: 1641, layer: 8, ownerName: "Agent", title: "", bounds, onScreen: true, alpha: 1, ...partial };
}

const SHELL = listed(413, { x: 3635, y: 227, width: 410, height: 368 });
const CONTENT = listed(412, { x: 3710, y: 302, width: 260, height: 218 }, { onScreen: false });

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** Answers as the WindowServer does: every window when all are asked for, else only the ones it draws. */
function answering(windows: readonly ListedWindow[]): typeof windowListing.listWindows {
	return (options) =>
		options?.onScreenOnly === false ? windows : windows.filter((window) => window.onScreen === true);
}

/** An alert's two windows under ids no other test uses: what is remembered of them outlives a test. */
function alert(contentId: number, shellId: number): readonly [content: ListedWindow, shell: ListedWindow] {
	return [
		{ ...CONTENT, id: contentId },
		{ ...SHELL, id: shellId },
	];
}

describe("#given an alert macOS 27 draws in a glass shell #when its two windows are matched #then they are one window", () => {
	it("routes a discovered prompt to its content before any accessibility walk", () => {
		const shell = { ...SHELL, id: 813, ownerName: "UserNotificationCenter" };
		const content = { ...CONTENT, id: 812, ownerName: shell.ownerName };
		vi.spyOn(windowListing, "listWindows").mockImplementation(answering([shell, content]));
		const [prompt] = currentSystemPrompts();
		expect(prompt?.windowId).toBe(shell.id);
		expect(eventWindow(shell)).toMatchObject({ id: content.id, bounds: content.bounds });

		vi.mocked(windowListing.listWindows).mockClear();
		currentSystemPrompts();
		expect(windowListing.listWindows).toHaveBeenCalledTimes(1);
	});

	it("leaves a prompt with two windows that could be inside it unpaired", () => {
		const shell = { ...SHELL, id: 913, ownerName: "UserNotificationCenter" };
		const contents = [911, 912].map((id) => ({ ...CONTENT, id, ownerName: shell.ownerName }));
		vi.spyOn(windowListing, "listWindows").mockImplementation(answering([shell, ...contents]));

		currentSystemPrompts();

		expect(eventWindowId(shell.id)).toBe(shell.id);
	});

	it("knows the alert by its shell, and hands events to the window inside it", () => {
		vi.spyOn(windowListing, "listWindows").mockImplementation(answering([SHELL, CONTENT]));

		expect(drawnWindowId(412)).toBe(413);
		expect(eventWindowId(413)).toBe(412);
		expect(eventWindow({ id: 413, bounds: { ...SHELL.bounds, x: 3735 } })).toEqual({
			id: 412,
			bounds: { ...CONTENT.bounds, x: 3810 },
		});
	});

	it("leaves a window that is drawn itself alone", () => {
		const window = listed(77, { x: 0, y: 0, width: 800, height: 600 });
		const list = vi.spyOn(windowListing, "listWindows").mockImplementation(answering([window]));

		expect([drawnWindowId(77), drawnWindowId(77)]).toEqual([77, 77]);
		expect(list).toHaveBeenCalledTimes(1);
		expect(eventWindow(window)).toBe(window);
	});

	describe("#when its windows close or are shown again #then neither is taken for the other any more", () => {
		function desktop(windows: readonly ListedWindow[]) {
			vi.useFakeTimers();
			return vi.spyOn(windowListing, "listWindows").mockImplementation(answering(windows));
		}
		const later = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);

		it("follows a content window that is shown again in another shell", () => {
			const list = desktop(alert(1012, 1013));
			expect(drawnWindowId(1012)).toBe(1013);

			list.mockImplementation(answering(alert(1012, 1023)));
			later(250);

			expect(drawnWindowId(1012)).toBe(1023);
			expect(eventWindowId(1023)).toBe(1012);
			expect(eventWindowId(1013)).toBe(1013);
		});

		it("hands events to the window a shell holds now, not to the one that closed", () => {
			const list = desktop(alert(1112, 1113));
			drawnWindowId(1112);

			list.mockImplementation(answering(alert(1122, 1113)));
			later(250);

			expect(eventWindowId(1113)).toBe(1122);
			expect(drawnWindowId(1112)).toBe(1112);
		});

		it("lets a pair go once both windows closed", () => {
			const list = desktop(alert(1212, 1213));
			drawnWindowId(1212);

			list.mockImplementation(answering([]));
			later(250);

			expect(eventWindowId(1213)).toBe(1213);
			expect(drawnWindowId(1212)).toBe(1212);
		});

		it("finds the shell of a window that was drawn itself before", () => {
			const [content, shell] = alert(1312, 1313);
			const list = desktop([{ ...content, onScreen: true }]);
			expect(drawnWindowId(1312)).toBe(1312);

			list.mockImplementation(answering([content, shell]));
			later(5_000);

			expect(drawnWindowId(1312)).toBe(1313);
		});

		it("looks afresh at a prompt that closed and is shown again after the time a prompt is looked at", () => {
			const prompt = alert(1412, 1413).map((window) => ({ ...window, ownerName: "UserNotificationCenter" }));
			const list = desktop(prompt.filter((window) => window.id === 1413));
			currentSystemPrompts();
			list.mockImplementation(answering([]));
			later(4_000);
			currentSystemPrompts();

			list.mockImplementation(answering(prompt));
			currentSystemPrompts();

			expect(eventWindowId(1413)).toBe(1412);
		});

		it("keeps a pair while its Space is not shown, and while the listing cannot be read", () => {
			const [content, shell] = alert(1512, 1513);
			const list = desktop([content, shell]);
			drawnWindowId(1512);

			list.mockImplementation(answering([content, { ...shell, onScreen: false }]));
			later(250);
			expect([drawnWindowId(1512), eventWindowId(1513)]).toEqual([1513, 1512]);

			list.mockImplementation(() => undefined);
			later(250);
			expect([drawnWindowId(1512), eventWindowId(1513)]).toEqual([1513, 1512]);
		});

		it("asks for one listing however many windows a walk names, and for none to send an ordinary window its events", () => {
			const windows = [1612, 1613, 1614].map((id) => listed(id, { x: id, y: 0, width: 800, height: 600 }));
			const list = desktop(windows);
			const walk = () => windows.map(({ id }) => drawnWindowId(id));
			walk();
			later(5_000);
			list.mockClear();

			for (let round = 0; round < 100; round += 1) walk();
			expect(list).toHaveBeenCalledTimes(1);

			later(5_000);
			for (const window of windows) expect(eventWindow(window)).toBe(window);
			expect(list).toHaveBeenCalledTimes(1);
		});
	});

	it.each([
		["of another app", { ownerPid: 5 }, {}],
		["at another level", { layer: 0 }, {}],
		["that is off screen too", { onScreen: false }, {}],
		["with an uneven margin", { bounds: { ...SHELL.bounds, width: 500 } }, {}],
		["around a window on screen", {}, { onScreen: true }],
	])("does not take a window %s for a shell", (_what, shell, content) => {
		expect(
			findShell(412, [
				{ ...SHELL, ...shell },
				{ ...CONTENT, ...content },
			]),
		).toBeUndefined();
	});
});
