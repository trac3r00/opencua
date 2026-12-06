import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import { setElementValue } from "./actions.js";
import { currentInputScope } from "./input-scope.js";
import type { ComputerInterface } from "./interface.js";

/** A computer that records what it was sent, in order, and where each key was aimed. */
function recordingComputer(keysLeft: string | undefined): { computer: ComputerInterface; sent: string[] } {
	const sent: string[] = [];
	let keys = keysLeft;
	const computer: ComputerInterface = {
		capabilities: {
			supportsScreenshot: true,
			supportsInput: true,
			supportsAccessibility: true,
			supportsClipboard: true,
		},
		screenshot: vi.fn(),
		setTarget: vi.fn(),
		move: vi.fn(),
		click: vi.fn(),
		rightClick: vi.fn(),
		middleClick: vi.fn(),
		doubleClick: vi.fn(),
		type: async (text) => {
			sent.push(`type ${text} to ${currentInputScope()?.target?.pid}`);
		},
		key: vi.fn(),
		scroll: vi.fn(),
		drag: vi.fn(),
		getCursorPosition: vi.fn(),
		getScreenSize: vi.fn(),
		getAppState: vi.fn(),
		assertObservationCurrent: vi.fn(),
		getScreenshotViewport: vi.fn(),
		listApps: vi.fn(),
		setValue: async (pid, elementIndex, value) => {
			sent.push(`write ${value} to ${pid}:${elementIndex}`);
		},
		takeValueKeys: () => {
			const left = keys;
			keys = undefined;
			return left;
		},
		selectText: vi.fn(),
		performAction: vi.fn(),
		pressAtPosition: vi.fn(),
		typeIntoFocused: vi.fn(),
		close: vi.fn(),
	};
	return { computer, sent };
}

describe("#given a value to set on an observed element", () => {
	it("#when its control takes the write #then nothing is typed", async () => {
		const { computer, sent } = recordingComputer(undefined);

		const written = await setElementValue(computer, 4242, 7, "2027-01-15");

		expect(written).toEqual({ typed: false });
		expect(sent).toEqual(["write 2027-01-15 to 4242:7"]);
	});

	it("#when the write leaves keys to type (a date picker that takes no value) #then they are typed once, after the write, aimed at that app", async () => {
		const { computer, sent } = recordingComputer("1/15/2027");

		const written = await setElementValue(computer, 4242, 7, "2027-01-15");

		expect(written).toEqual({ typed: true });
		expect(sent).toEqual(["write 2027-01-15 to 4242:7", "type 1/15/2027 to 4242"]);
	});

	it("#when the computer leaves no keys at all (a driver without the method) #then the write stands alone", async () => {
		const { computer, sent } = recordingComputer("1/15/2027");
		Reflect.deleteProperty(computer, "takeValueKeys");

		expect(await setElementValue(computer, 4242, 7, "2027-01-15")).toEqual({ typed: false });
		expect(sent).toEqual(["write 2027-01-15 to 4242:7"]);
	});
});
