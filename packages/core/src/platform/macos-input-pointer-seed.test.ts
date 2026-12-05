import { expect, it, mock } from "bun:test";

const reads = { count: 0 };
const actualCursor = { ...(await import("./macos-cursor.js")) };
mock.module("./macos-cursor.js", () => ({
	...actualCursor,
	readRealCursorPosition: () => {
		reads.count += 1;
		return { x: 40, y: 30 };
	},
}));
mock.module("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
const actualCursorScope = { ...(await import("../computer/cursor-scope.js")) };
mock.module("../computer/cursor-scope.js", () => ({ ...actualCursorScope, currentCursorIdentity: () => undefined }));

const { MacOSInputController } = await import("./macos-input.js");

it("#given a new input controller #when nothing has used a pointer yet #then the person's pointer has not been read, and the first use reads it once", () => {
	const controller = new MacOSInputController(undefined, undefined, () => false, undefined, "background", false);
	const readsAtCreation = reads.count;

	const first = controller.getCursorPosition();
	const second = controller.getCursorPosition();

	expect(readsAtCreation).toBe(0);
	expect(first).toEqual({ x: 40, y: 30 });
	expect(second).toEqual(first);
	expect(reads.count).toBe(1);
});
