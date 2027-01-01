import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const accessibilityMock = vi.hoisted(() => ({
	// The off-thread reader answers what the test set up for the walk.
	get readAccessibilityTree() {
		return this.extractAccessibilityTree;
	},
	extractAccessibilityTree: vi.fn(),
	elementFrameByIndex: vi.fn<() => { x: number; y: number; width: number; height: number } | undefined>(),
	focusedWindowIdForPid: vi.fn(() => undefined),
	performActionByIndex: vi.fn(),
	setValueByIndex: vi.fn(),
}));

const inputControllerMock = vi.hoisted(() => {
	class MockMacOSInputController {
		readonly setTarget = vi.fn();
		readonly click = vi.fn<(position: { x: number; y: number }) => Promise<void>>().mockResolvedValue(undefined);
		readonly pressKey = vi
			.fn<
				(key: string, options?: { modifiers?: Array<"command" | "option" | "control" | "shift"> }) => Promise<void>
			>()
			.mockResolvedValue(undefined);
		readonly typeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
		readonly showKeyboard = vi.fn();
		readonly glideKeyboard =
			vi.fn<(intent: string, position: { x: number; y: number }, pid: number) => Promise<void>>();
		readonly glidePointer = vi.fn<(position: { x: number; y: number }, pid: number) => Promise<void>>();
		readonly showPointer = vi.fn();
		readonly close = vi.fn();
	}

	const instances: MockMacOSInputController[] = [];
	return {
		instances,
		MacOSInputController: class extends MockMacOSInputController {
			constructor() {
				super();
				instances.push(this);
			}
		},
	};
});

vi.mock("./macos-ffi/accessibility.js", () => accessibilityMock);
vi.mock("./macos-input.js", () => ({
	MacOSInputController: inputControllerMock.MacOSInputController,
}));

const { MacOSHostComputer } = await import("./macos.js");
const { setProcessStartTimeForTesting } = await import("./macos-ffi/process-info.js");

beforeEach(() => {
	setProcessStartTimeForTesting(() => "100.1");
	accessibilityMock.extractAccessibilityTree.mockReset();
	accessibilityMock.elementFrameByIndex.mockReset();
	accessibilityMock.performActionByIndex.mockReset();
	accessibilityMock.setValueByIndex.mockReset();
	accessibilityMock.setValueByIndex.mockReturnValue({ beganEdit: false });
	inputControllerMock.instances.length = 0;
});

function firstInputController(): (typeof inputControllerMock.instances)[number] {
	const controller = inputControllerMock.instances[0];
	if (controller === undefined) {
		throw new Error("expected MacOSInputController instance");
	}
	return controller;
}

describe("#given MacOSHostComputer.setValue on a host app #when called #then it writes through accessibility only", () => {
	it("calls setValueByIndex with the requested value", async () => {
		// given
		const computer = new MacOSHostComputer();

		// when
		await computer.setValue(1234, 7, "updated");

		// then
		expect(accessibilityMock.setValueByIndex).toHaveBeenCalledWith(1234, 7, "updated");
		expect(firstInputController().showKeyboard).toHaveBeenCalledTimes(1);
	});

	it("#given the field's frame #when writing #then the keyboard cue is on the field first, with no pointer cue", async () => {
		// given
		accessibilityMock.elementFrameByIndex.mockReturnValue({ x: 100, y: 200, width: 80, height: 20 });
		const order: string[] = [];
		const computer = new MacOSHostComputer();
		const input = firstInputController();
		input.glideKeyboard.mockImplementation(async () => {
			order.push("keyboard cue");
		});
		accessibilityMock.setValueByIndex.mockImplementation(() => {
			order.push("write");
			return { beganEdit: false };
		});

		// when
		await computer.setValue(1234, 7, "updated");

		// then
		expect(input.glideKeyboard).toHaveBeenCalledWith("Typing", { x: 140, y: 210 }, 1234);
		expect(order).toEqual(["keyboard cue", "write"]);
		expect(input.glidePointer).not.toHaveBeenCalled();
		expect(input.showPointer).not.toHaveBeenCalled();
	});

	it("never falls back to synthetic keyboard input that would hijack the user", async () => {
		// given
		const computer = new MacOSHostComputer();

		// when
		await computer.setValue(1234, 7, "updated");

		// then
		const input = firstInputController();
		expect(input.click).not.toHaveBeenCalled();
		expect(input.pressKey).not.toHaveBeenCalled();
		expect(input.typeText).not.toHaveBeenCalled();
		expect(input.setTarget).not.toHaveBeenCalled();
	});
});

describe("#given a value write that made its field the one being edited #when the session asks which edit was begun #then it is told once", () => {
	it("names the element, then nothing until another write begins an edit", async () => {
		accessibilityMock.setValueByIndex.mockReturnValue({ beganEdit: true });
		const computer = new MacOSHostComputer();

		await computer.setValue(1234, 7, "1/15/27");

		expect(computer.takeBegunEdit(1234)).toBe(7);
		expect(computer.takeBegunEdit(1234)).toBeUndefined();
	});

	it("names none after a write into a field that was being edited already", async () => {
		accessibilityMock.setValueByIndex.mockReturnValue({ beganEdit: false });
		const computer = new MacOSHostComputer();

		await computer.setValue(1234, 7, "renamed");

		expect(computer.takeBegunEdit(1234)).toBeUndefined();
	});
});

describe("#given a date picker that took no value over accessibility and was left the keys that enter it", () => {
	it("#when the write returns #then the keys are handed over once and none were typed by the write itself", async () => {
		accessibilityMock.setValueByIndex.mockReturnValue({ beganEdit: false, keys: "1/15/2027" });
		const computer = new MacOSHostComputer();

		await computer.setValue(1234, 7, "2027-01-15");

		expect(firstInputController().typeText).not.toHaveBeenCalled();
		expect(computer.takeValueKeys(1234)).toBe("1/15/2027");
		expect(computer.takeValueKeys(1234)).toBeUndefined();
	});

	it("#when a later write to the app is made over accessibility #then the keys of the earlier one are gone", async () => {
		accessibilityMock.setValueByIndex.mockReturnValueOnce({ beganEdit: false, keys: "1/15/2027" });
		const computer = new MacOSHostComputer();

		await computer.setValue(1234, 7, "2027-01-15");
		await computer.setValue(1234, 8, "text");

		expect(computer.takeValueKeys(1234)).toBeUndefined();
	});
});

describe("#given background delivery #when AXRaise is requested #then no window is raised", () => {
	it("refuses before accessibility dispatch or keyboard feedback", async () => {
		const computer = new MacOSHostComputer();
		try {
			await expect(computer.performAction(1234, 7, "AXRaise")).rejects.toMatchObject({
				message: expect.stringMatching(/AXRaise requires foreground delivery/),
				delivery: "not_sent",
				retry: "safe",
			});
			expect(accessibilityMock.performActionByIndex).not.toHaveBeenCalled();
			expect(firstInputController().showKeyboard).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});

	it("refuses it the same when it is named Raise, as the element table shows it without the AX prefix", async () => {
		const computer = new MacOSHostComputer();
		try {
			await expect(computer.performAction(1234, 7, "Raise")).rejects.toMatchObject({
				code: "FOREGROUND_REFUSED",
				delivery: "not_sent",
			});
			expect(accessibilityMock.performActionByIndex).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});

describe("#given an accessibility press #when it is performed #then it stays a pointer action", () => {
	it("glides the pointer to the element with a click cue and never turns the cursor into the keyboard cue", async () => {
		accessibilityMock.elementFrameByIndex.mockReturnValue({ x: 100, y: 200, width: 80, height: 20 });
		const computer = new MacOSHostComputer();
		try {
			const input = firstInputController();
			input.glidePointer.mockResolvedValue(undefined);

			await computer.performAction(1234, 7, "AXPress");

			expect(input.glidePointer).toHaveBeenCalledWith({ x: 140, y: 210 }, 1234);
			expect(input.showPointer).toHaveBeenCalledWith({ x: 140, y: 210 }, true, 1234);
			expect(accessibilityMock.performActionByIndex).toHaveBeenCalledWith(1234, 7, "AXPress", { offThread: true });
			expect(input.showKeyboard).not.toHaveBeenCalled();
			expect(input.glideKeyboard).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});
