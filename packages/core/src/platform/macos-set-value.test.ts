import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const accessibilityMock = vi.hoisted(() => ({
	// The off-thread reader answers what the test set up for the walk.
	get readAccessibilityTree() {
		return this.extractAccessibilityTree;
	},
	extractAccessibilityTree: vi.fn(),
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

beforeEach(() => {
	accessibilityMock.extractAccessibilityTree.mockReset();
	accessibilityMock.performActionByIndex.mockReset();
	accessibilityMock.setValueByIndex.mockReset();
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
});
