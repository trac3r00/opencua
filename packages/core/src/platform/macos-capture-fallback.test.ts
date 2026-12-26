import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

type ExecFileCallback = (error: Error | null, stdout: string | Buffer, stderr: string) => void;
type ExecFileMock = (
	file: string,
	args: readonly string[],
	options: { readonly encoding?: BufferEncoding; readonly timeout?: number },
	callback: ExecFileCallback,
) => void;

const captureMocks = vi.hoisted(() => ({
	assertWindowCaptureNotMasked: vi.fn(),
	captureWindowImage: vi.fn(),
	execFile: vi.fn<ExecFileMock>(),
	screenCaptureAllowed: vi.fn(() => true),
}));

vi.mock("node:child_process", () => ({
	execFile: captureMocks.execFile,
}));

vi.mock("./macos-ffi/screenshot.js", () => ({
	assertWindowCaptureNotMasked: captureMocks.assertWindowCaptureNotMasked,
	captureDisplayImage: vi.fn(),
	captureDisplayRegionImage: vi.fn(),
	captureWindowImage: captureMocks.captureWindowImage,
	captureWindowImageAsync: async (...args: unknown[]): Promise<unknown> => captureMocks.captureWindowImage(...args),
	getMainDisplayId: vi.fn(),
	getMainDisplayLogicalSize: vi.fn(),
	getMainDisplayNativePixelSize: vi.fn(),
	screenCaptureAllowed: captureMocks.screenCaptureAllowed,
}));

const { captureMacOSScreenshot, classifyCaptureFailure } = await import("./macos.js");
const { CaptureMaskedError } = await import("./capture-mask.js");

function createFakePng(): Buffer {
	const data = Buffer.alloc(24);
	data.write("\u0089PNG\r\n\u001a\n", 0, "latin1");
	data.writeUInt32BE(1920, 16);
	data.writeUInt32BE(1080, 20);
	return data;
}

beforeEach(() => {
	captureMocks.assertWindowCaptureNotMasked.mockReset();
	captureMocks.captureWindowImage.mockReset();
	captureMocks.execFile.mockReset();
	captureMocks.screenCaptureAllowed.mockReset().mockReturnValue(true);
});

describe("#given window adapter error text #when classifying failures #then native NULL is transient", () => {
	it.each([
		["libsckit.dylib not found (looked in /native/libsckit.dylib)", "unavailable"],
		["Screen Recording permission is not granted to the process", "unavailable"],
		["Native ScreenCaptureKit window capture failed for window 42", "transient"],
		["unexpected adapter error", "unavailable"],
	] as const)("classifies %s as %s", (message, expected) => {
		expect(classifyCaptureFailure(new Error(message))).toBe(expected);
	});
});

describe("#given transient native capture failure #when immediate retry succeeds #then CLI is skipped", () => {
	it("retries capture exactly once and returns the native image", async () => {
		const image = createFakePng();
		captureMocks.captureWindowImage.mockImplementationOnce(() => {
			throw new Error("Native ScreenCaptureKit window capture failed for window 42");
		});
		captureMocks.captureWindowImage.mockReturnValueOnce({ data: image });

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).resolves.toBe(image);

		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(2);
		expect(captureMocks.execFile).not.toHaveBeenCalled();
	});
});

describe("#given unavailable native capture #when capturing a window #then CLI fallback runs", () => {
	it("uses the existing shell pipeline", async () => {
		const image = createFakePng();
		captureMocks.execFile.mockImplementationOnce((file, args, options, callback) => {
			void file;
			void args;
			void options;
			callback(null, image, "");
		});
		captureMocks.captureWindowImage.mockImplementationOnce(() => {
			throw new Error("libsckit.dylib not found (looked in /native/libsckit.dylib)");
		});

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).resolves.toBe(image);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).toHaveBeenCalledWith(
			"sh",
			expect.arrayContaining(["opencua-screenshot", "1920", "1080"]),
			expect.objectContaining({ encoding: "buffer", timeout: 10_000 }),
			expect.any(Function),
		);
	});
});

describe("#given repeated transient native failure #when retry also fails #then classified error skips CLI", () => {
	it("throws the original failure with the transient classification", async () => {
		const failure = "Native ScreenCaptureKit window capture failed for window 42";
		captureMocks.captureWindowImage.mockImplementation(() => {
			throw new Error(failure);
		});

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).rejects.toThrow(
			`window capture failed (transient): ${failure}`,
		);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(2);
		expect(captureMocks.execFile).not.toHaveBeenCalled();
	});
});

describe("#given Screen Recording revoked while a window is captured #when the capture fails #then nothing that would raise the prompt runs", () => {
	it.each([
		["unavailable", "libsckit.dylib not found (looked in /native/libsckit.dylib)"],
		["transient", "Native ScreenCaptureKit window capture failed for window 42"],
	])("neither tries again nor runs the command after an %s failure", async (_kind, failure) => {
		captureMocks.captureWindowImage.mockImplementation(() => {
			captureMocks.screenCaptureAllowed.mockReturnValue(false);
			throw new Error(failure);
		});

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).rejects.toMatchObject({
			name: "ScreenRecordingRefusedError",
		});
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).not.toHaveBeenCalled();
	});
});

describe("#given an in-process capture that does not answer #when windows are captured #then the screencapture command takes over until the cool-down ends", () => {
	const failure = "Native ScreenCaptureKit window capture failed for window 42";
	const size = { width: 1920, height: 1080 };

	afterEach(() => {
		vi.useRealTimers();
	});

	it("falls back at once, skips the wait for the next captures, keeps a failing command to the image alone, then tries in-process again", async () => {
		// The stall is told by how long the failed capture took and the cool-down by the clock, so the clock is the test's.
		vi.useFakeTimers();
		vi.setSystemTime(Date.UTC(2020, 0, 1));
		const fromCommand = createFakePng();
		const fromScreenCaptureKit = createFakePng();
		captureMocks.captureWindowImage.mockImplementationOnce(() => {
			vi.setSystemTime(Date.now() + 3_000);
			throw new Error(failure);
		});
		captureMocks.execFile.mockImplementation((_file, _args, _options, callback) => {
			callback(null, fromCommand, "");
		});

		await expect(captureMacOSScreenshot(size, 42)).resolves.toBe(fromCommand);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 10_000);
		await expect(captureMacOSScreenshot(size, 42)).resolves.toBe(fromCommand);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).toHaveBeenCalledTimes(2);

		captureMocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(new Error("screencapture exited with 1"), "", "");
		});
		await expect(captureMacOSScreenshot(size, 42)).rejects.toThrow(/^window capture failed \(transient\): /);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 60_000);
		captureMocks.captureWindowImage.mockReturnValueOnce({ data: fromScreenCaptureKit });
		await expect(captureMacOSScreenshot(size, 42)).resolves.toBe(fromScreenCaptureKit);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(2);
		expect(captureMocks.execFile).toHaveBeenCalledTimes(3);
	});
});

describe("#given unknown native capture failure #when capturing a window #then old CLI fallback runs", () => {
	it("uses the existing shell pipeline without retrying native capture", async () => {
		const image = createFakePng();
		captureMocks.captureWindowImage.mockImplementationOnce(() => {
			throw new Error("unexpected adapter error");
		});
		captureMocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(null, image, "");
		});

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).resolves.toBe(image);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).toHaveBeenCalledTimes(1);
	});
});

describe("#given a window of a masked app #when it is captured #then no path returns its pixels", () => {
	it("#when ScreenCaptureKit masks it #then the error stands and screencapture never runs", async () => {
		captureMocks.captureWindowImage.mockImplementation(() => {
			throw new CaptureMaskedError(42);
		});

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).rejects.toBeInstanceOf(
			CaptureMaskedError,
		);
		expect(captureMocks.captureWindowImage).toHaveBeenCalledTimes(1);
		expect(captureMocks.execFile).not.toHaveBeenCalled();
	});

	it("#when ScreenCaptureKit is unavailable #then the screencapture fallback refuses it", async () => {
		captureMocks.captureWindowImage.mockImplementationOnce(() => {
			throw new Error("libsckit.dylib not found (looked in /native/libsckit.dylib)");
		});
		captureMocks.assertWindowCaptureNotMasked.mockImplementationOnce((windowId: number) => {
			throw new CaptureMaskedError(windowId);
		});

		await expect(captureMacOSScreenshot({ width: 1920, height: 1080 }, 42)).rejects.toBeInstanceOf(
			CaptureMaskedError,
		);
		expect(captureMocks.assertWindowCaptureNotMasked).toHaveBeenCalledWith(42);
		expect(captureMocks.execFile).not.toHaveBeenCalled();
	});
});
