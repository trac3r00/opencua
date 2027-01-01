import { beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

type NativeDone = (error: Error | null, result?: unknown) => void;

const fake = {
	displayImage: true,
	screenCaptureAllowed: true,
	displayBounds: { origin: { x: -1440, y: 0 }, size: { width: 1440, height: 900 } },
	calls: [] as string[],
	screencaptureArgs: [] as (readonly string[])[],
	sckCaptures: 0,
	masked: false,
	pending: new Map<number, (error: null, image: { ref: string } | null) => void>(),
	holdEncoder: false,
	adds: [] as NativeDone[],
	finalizations: [] as NativeDone[],
	holdCommand: false,
	commands: [] as ((error: Error | null) => void)[],
	directories: new Set<string>(),
	files: new Map<string, Buffer>(),
	numbers: [] as number[],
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
		case "CFNumberCreate": {
			const bytes = args[2] as Buffer;
			fake.numbers.push(args[1] === 13 ? bytes.readDoubleLE() : bytes.readInt32LE());
			return { ref: name };
		}
		case "CFDataGetBytes":
			(args[2] as Buffer).set([0xff, 0xd8, 0xff, 0xd9]);
			return undefined;
		case "CGImageDestinationAddImage":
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
					async(...args: unknown[]) {
						const done = args.pop() as NativeDone;
						fake.calls.push(`${name}.async`);
						switch (name) {
							case "CGDisplayCreateImage":
								fake.pending.set(Number(args[0]), done);
								return;
							case "CGImageSourceCreateImageAtIndex":
								return done(null, { ref: "screencapture-image" });
							case "CGImageDestinationAddImage":
								if (fake.holdEncoder) fake.adds.push(done);
								else done(null);
								return;
							case "CGImageDestinationFinalize":
								if (fake.holdEncoder) fake.finalizations.push(done);
								else done(null, true);
								return;
							default:
								throw new Error(name);
						}
					},
				}),
		}),
	},
}));

mock.module("./corefoundation.js", () => ({
	cfRelease: (image: { ref: string }) => fake.released.push(image.ref),
	toCFString: (ref: string) => ({ ref }),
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

function makeDirectory(prefix: string): string {
	const path = `${prefix}${fake.directories.size}`;
	fake.directories.add(path);
	return path;
}

function readPng(path: string): Buffer {
	const bytes = fake.files.get(path);
	if (!bytes) throw new Error(`Missing file ${path}`);
	return bytes;
}

function removeDirectory(path: string): void {
	fake.files.delete(join(path, "display.png"));
	fake.directories.delete(path);
}

mock.module("node:fs", () => ({
	mkdtempSync: makeDirectory,
	readFileSync: readPng,
	rmSync: removeDirectory,
}));

mock.module("node:fs/promises", () => ({
	mkdtemp: async (prefix: string) => makeDirectory(prefix),
	readFile: async (path: string) => readPng(path),
	rm: async (path: string) => removeDirectory(path),
}));

mock.module("node:child_process", () => ({
	execFile: (
		file: string,
		args: readonly string[],
		options: { timeout: number },
		done: (error: Error | null) => void,
	) => {
		fake.calls.push(`async:${file}:${options.timeout}`);
		fake.screencaptureArgs.push(args);
		const finish = (error: Error | null) => {
			if (!error) fake.files.set(args.at(-1) ?? "", Buffer.from("png"));
			done(error);
		};
		if (fake.holdCommand) fake.commands.push(finish);
		else finish(null);
	},
	execFileSync: (file: string, args: readonly string[]) => {
		fake.calls.push(file);
		fake.screencaptureArgs.push(args);
		fake.files.set(args.at(-1) ?? "", Buffer.from("png"));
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
	fake.holdEncoder = false;
	fake.adds = [];
	fake.finalizations = [];
	fake.holdCommand = false;
	fake.commands = [];
	fake.directories.clear();
	fake.files.clear();
	fake.numbers = [];
	fake.released = [];
});

it("overlaps JPEG work, keeping each frame and its properties alive until finalization", async () => {
	fake.holdEncoder = true;
	const first = captureDisplayJpegAsync(1, 720, 450, 72);
	const second = captureDisplayJpegAsync(2, 4000, 3000, 120);
	fake.pending.get(1)?.(null, { ref: "display-image" });
	fake.pending.get(2)?.(null, { ref: "display-image" });
	await nextTurn();
	expect(fake.adds).toHaveLength(2);
	expect(fake.numbers).toEqual([720, 0.72, 2880, 1]);
	expect(fake.finalizations).toHaveLength(0);
	fake.adds[1]?.(null);
	await nextTurn();
	expect(fake.finalizations).toHaveLength(1);
	expect(fake.released).toEqual([]);
	expect(fake.calls).not.toContain("CFDataGetBytes");
	fake.finalizations[0]?.(null, true);
	expect(await second).toEqual({ width: 2880, height: 1800, data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
	const released = [
		"display-image",
		"public.jpeg",
		"kCGImageDestinationImageMaxPixelSize",
		"kCGImageDestinationLossyCompressionQuality",
		"CFNumberCreate",
		"CFNumberCreate",
		"CFDictionaryCreateMutable",
		"CFDataCreateMutable",
		"CGImageDestinationCreateWithData",
	];
	expect([...fake.released].sort()).toEqual([...released].sort());
	const failure = new Error("add failed");
	fake.adds[0]?.(failure);
	await expect(first).rejects.toBe(failure);
	expect(fake.finalizations).toHaveLength(1);
	expect(fake.released.sort()).toEqual([...released, ...released].sort());
	expect(fake.calls).not.toContain("CGImageDestinationAddImage");
	expect(fake.calls).not.toContain("CGImageDestinationFinalize");
});

it("discards failed JPEG finalization without reading bytes", async () => {
	fake.holdEncoder = true;
	const shot = captureDisplayJpegAsync(1, 720, 450, 72);
	fake.pending.get(1)?.(null, { ref: "display-image" });
	await nextTurn();
	fake.adds[0]?.(null);
	await nextTurn();
	fake.finalizations[0]?.(null, false);
	await expect(shot).rejects.toThrow();
	expect(fake.calls).not.toContain("CFDataGetBytes");
	expect(fake.released).toContain("display-image");
	expect(fake.released).toContain("CGImageDestinationCreateWithData");
});

it("discards a frame masked while ImageIO is finalizing it", async () => {
	fake.holdEncoder = true;
	const shot = captureDisplayJpegAsync(1, 720, 450, 72);
	fake.pending.get(1)?.(null, { ref: "display-image" });
	await nextTurn();
	fake.adds[0]?.(null);
	await nextTurn();
	expect(fake.finalizations).toHaveLength(1);
	fake.masked = true;
	fake.finalizations[0]?.(null, true);
	await expect(shot).rejects.toThrow();
	expect(fake.calls).not.toContain("CFDataGetBytes");
	expect(fake.released).toContain("display-image");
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
	expect(fake.calls).toContain("CGImageSourceCreateImageAtIndex.async");
	expect(fake.calls).toContain("CGImageDestinationAddImage.async");
	expect(fake.released).toContain("screencapture-image");
	expect(fake.directories.size).toBe(0);
	fake.screenCaptureAllowed = false;
	await expect(captureDisplayJpegAsync(1, 720, 450, 72)).rejects.toThrow();
	expect(fake.screencaptureArgs).toHaveLength(1);
});

it("runs refusal and cooldown commands concurrently, cleaning up on command failure or a new mask", async () => {
	fake.holdCommand = true;
	const first = captureDisplayJpegAsync(1, 720, 450, 72);
	fake.pending.get(1)?.(null, null);
	await nextTurn();
	expect(fake.commands).toHaveLength(1);
	const second = captureDisplayJpegAsync(2, 720, 450, 72);
	await nextTurn();
	expect(fake.pending.has(2)).toBe(false);
	expect(fake.commands).toHaveLength(2);
	expect(fake.directories.size).toBe(2);
	expect(fake.screencaptureArgs[0]).toEqual(["-x", "-t", "png", "-R-1440,0,1440,900", expect.any(String)]);
	expect(fake.calls.filter((call) => call === "async:/usr/sbin/screencapture:10000")).toHaveLength(2);
	const failure = new Error("timeout");
	fake.commands[1]?.(failure);
	await expect(second).rejects.toBe(failure);
	expect(fake.directories.size).toBe(1);
	fake.masked = true;
	fake.commands[0]?.(null);
	await expect(first).rejects.toThrow();
	expect(fake.calls).not.toContain("CGImageDestinationAddImage.async");
	expect(fake.released).toContain("screencapture-image");
	expect(fake.files.size).toBe(0);
	expect(fake.directories.size).toBe(0);
});

it("rejects a changed display during fallback before encoding", async () => {
	fake.holdCommand = true;
	const shot = captureDisplayJpegAsync(1, 720, 450, 72);
	fake.pending.get(1)?.(null, null);
	await nextTurn();
	fake.displayBounds.origin.x = 0;
	fake.commands[0]?.(null);
	await expect(shot).rejects.toThrow();
	expect(fake.calls).not.toContain("CGImageDestinationAddImage.async");
	expect(fake.directories.size).toBe(0);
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
