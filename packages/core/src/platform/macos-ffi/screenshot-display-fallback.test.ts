import { beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test";
import { writeFileSync } from "node:fs";

const fake = {
	displayImage: true,
	screenCaptureAllowed: true,
	displayBounds: { origin: { x: -1440, y: 0 }, size: { width: 1440, height: 900 } },
	calls: [] as string[],
	screencaptureArgs: [] as (readonly string[])[],
	sckCaptures: 0,
	masked: false,
	pending: new Map<number, (error: null, image: { ref: string } | null) => void>(),
	released: [] as string[],
};

const imageSizes: Readonly<Record<string, number>> = { "display-image": 2880, "screencapture-image": 2880 };

const nativeImpl = (name: string, args: readonly unknown[]): unknown => {
	fake.calls.push(name);
	switch (name) {
		case "CGPreflightScreenCaptureAccess":
			return fake.screenCaptureAllowed;
		case "CGMainDisplayID":
			return 1;
		case "CGDisplayBounds":
			return fake.displayBounds;
		case "CGDisplayCreateImage":
			return fake.displayImage ? { ref: "display-image" } : null;
		case "CGImageSourceCreateImageAtIndex":
			return { ref: "screencapture-image" };
		case "CGImageGetWidth":
			return imageSizes[(args[0] as { ref: string }).ref] ?? 400;
		case "CGImageGetHeight":
			return ((imageSizes[(args[0] as { ref: string }).ref] ?? 400) * 900) / 1440;
		case "CGImageDestinationFinalize":
			return true;
		case "CFDataGetLength":
			return 4;
		case "CGImageDestinationAddImage":
		case "CFDataGetBytes":
		case "CFDictionarySetValue":
			return undefined;
		default:
			return { ref: name };
	}
};

mock.module("./koffi.js", () => ({
	koffi: {
		struct: (name: string) => ({ name }),
		pointer: (name: string) => ({ name }),
		opaque: () => ({}),
		load: () => ({
			func: (name: string) =>
				Object.assign((...args: unknown[]) => nativeImpl(name, args), {
					async(id: number, done: (error: null, image: { ref: string } | null) => void) {
						if (name !== "CGDisplayCreateImage") throw new Error(name);
						fake.pending.set(id, done);
					},
				}),
		}),
	},
}));

mock.module("./corefoundation.js", () => ({
	cfRelease: (image: { ref: string }) => fake.released.push(image.ref),
	toCFString: () => ({ cf: true }),
	withCFString: <T>(_value: string, run: (ref: unknown) => T): T => run({ cf: true }),
}));

mock.module("./sckit.js", () => ({
	captureMainDisplayPngViaSck: () => {
		fake.sckCaptures += 1;
		throw new Error("SCK capture failed: ScreenCaptureKit timed out (code -6)");
	},
	captureWindowViaSck: () => null,
	captureWindowViaSckAsync: async () => null,
	getSckitLoadError: () => "",
	isSckitAvailable: () => true,
}));

mock.module("../capture-mask.js", () => ({
	CaptureMaskedError: class CaptureMaskedError extends Error {},
	maskedCaptureWindows: () => (fake.masked ? [{ id: 5, bounds: { x: -100, y: 10, width: 50, height: 50 } }] : []),
}));

mock.module("./window-list.js", () => ({ listWindows: () => [] }));

mock.module("./workspace.js", () => ({ findRunningApplication: () => undefined }));

mock.module("node:child_process", () => ({
	execFileSync: (file: string, args: readonly string[]) => {
		fake.calls.push(file);
		fake.screencaptureArgs.push(args);
		writeFileSync(args[args.length - 1] ?? "", "png");
		return Buffer.alloc(0);
	},
}));

const { captureDisplayImage, captureDisplayJpegAsync, captureDisplayRegionImage } = await import("./screenshot.js");

const REGION = { x: -1340, y: 50, width: 400, height: 300 };
let now = Date.UTC(2026, 0, 1);

beforeEach(() => {
	// An hour per case, so a refusal recorded by one case has expired before the next one starts.
	now += 3_600_000;
	setSystemTime(now);
	fake.displayImage = true;
	fake.screenCaptureAllowed = true;
	fake.displayBounds = { origin: { x: -1440, y: 0 }, size: { width: 1440, height: 900 } };
	fake.calls = [];
	fake.screencaptureArgs = [];
	fake.sckCaptures = 0;
	fake.masked = false;
	fake.pending.clear();
	fake.released = [];
});

it("admits both native display reads before either completes and releases even a newly masked image", async () => {
	const first = captureDisplayJpegAsync(1, 1440, 900, 72);
	const second = captureDisplayJpegAsync(2, 720, 450, 72);
	expect([...fake.pending.keys()]).toEqual([1, 2]);
	fake.pending.get(2)?.(null, { ref: "display-image" });
	expect(await second).toMatchObject({ width: 720, height: 450 });
	fake.masked = true;
	fake.pending.get(1)?.(null, { ref: "display-image" });
	await expect(first).rejects.toThrow();
	expect(fake.released.filter((ref) => ref === "display-image")).toHaveLength(2);
	expect(fake.screencaptureArgs).toEqual([]);
});

it("only falls back after a refused native capture with permission", async () => {
	const denied = captureDisplayJpegAsync(1, 720, 450, 72);
	fake.screenCaptureAllowed = false;
	fake.pending.get(1)?.(null, null);
	await expect(denied).rejects.toThrow("permission");
	expect(fake.screencaptureArgs).toEqual([]);
	fake.screenCaptureAllowed = true;
	const allowed = captureDisplayJpegAsync(1, 720, 450, 72);
	fake.pending.get(1)?.(null, null);
	expect(await allowed).toMatchObject({ width: 720, height: 450 });
	expect(fake.screencaptureArgs).toHaveLength(1);
});

describe("#given another process holds in-process capture #when a region is captured #then the screencapture command supplies the display's pixels", () => {
	it("captures the whole display area with the command and crops the region from it", () => {
		fake.displayImage = false;

		const captured = captureDisplayRegionImage(1, REGION, 320, 320, "png", 72);

		expect(fake.screencaptureArgs).toEqual([["-x", "-t", "png", "-R-1440,0,1440,900", expect.any(String)]]);
		expect(fake.calls).toContain("CGImageSourceCreateImageAtIndex");
		expect(captured).toMatchObject({ width: 320, height: 240 });
	});

	it("sends later captures to the command without waiting on CoreGraphics again until the cooldown ends", () => {
		fake.displayImage = false;
		captureDisplayRegionImage(1, REGION, 320, 320, "png", 72);
		fake.calls = [];

		captureDisplayRegionImage(1, REGION, 320, 320, "jpeg", 72);
		expect(fake.calls).not.toContain("CGDisplayCreateImage");
		expect(fake.screencaptureArgs).toHaveLength(2);

		setSystemTime(now + 60_001);
		fake.displayImage = true;
		captureDisplayRegionImage(1, REGION, 320, 320, "png", 72);
		expect(fake.calls).toContain("CGDisplayCreateImage");
		expect(fake.screencaptureArgs).toHaveLength(2);
	});
});

describe("#given ScreenCaptureKit and CoreGraphics are both refused #when the main display is captured #then the command answers and ScreenCaptureKit is skipped during the cooldown", () => {
	it("falls back once, then goes straight to the command", () => {
		fake.displayImage = false;

		const first = captureDisplayImage(1, 1440, 1440, "png", 72);
		const second = captureDisplayImage(1, 1440, 1440, "png", 72);

		expect(first).toMatchObject({ width: 1440, height: 900 });
		expect(second).toMatchObject({ width: 1440, height: 900 });
		expect(fake.sckCaptures).toBe(1);
		expect(fake.screencaptureArgs).toHaveLength(2);
	});
});

describe("#given in-process capture works #when a region is captured #then the command is not run", () => {
	it("uses the CoreGraphics display image", () => {
		captureDisplayRegionImage(1, REGION, 320, 320, "png", 72);

		expect(fake.calls).toContain("CGDisplayCreateImage");
		expect(fake.screencaptureArgs).toEqual([]);
	});
});

describe("#given a capture the command must not stand in for #when it fails #then the error names the cause and the command never runs", () => {
	it("reports missing Screen Recording instead of raising the permission prompt through the command", () => {
		fake.displayImage = false;
		fake.screenCaptureAllowed = false;

		expect(() => captureDisplayRegionImage(1, REGION, 320, 320, "png", 72)).toThrow(/Screen Recording permission/);
		expect(fake.screencaptureArgs).toEqual([]);
	});

	it("rejects an inactive display before any capture", () => {
		fake.displayBounds = { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } };

		expect(() => captureDisplayRegionImage(7, REGION, 320, 320, "png", 72)).toThrow(/display 7 is not active/);
		expect(fake.calls).not.toContain("CGDisplayCreateImage");
		expect(fake.screencaptureArgs).toEqual([]);
	});
});
