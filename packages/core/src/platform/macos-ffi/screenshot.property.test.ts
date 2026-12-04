import { describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";

const state = {
	imageWidth: 100,
	imageHeight: 100,
	sckQuality: Number.NaN,
	sckAsyncQuality: Number.NaN,
	encodeQuality: Number.NaN,
};

const nativeImpl = (name: string, args: readonly unknown[]): unknown => {
	switch (name) {
		case "CGPreflightScreenCaptureAccess":
			return true;
		case "CGMainDisplayID":
			return 1;
		case "CGDisplayBounds":
			return { origin: { x: 0, y: 0 }, size: { width: 1000, height: 1000 } };
		case "CGImageGetWidth":
			return state.imageWidth;
		case "CGImageGetHeight":
			return state.imageHeight;
		case "CGImageDestinationFinalize":
			return true;
		case "CFDataGetLength":
			return 4;
		case "CGImageDestinationAddImage":
		case "CFDataGetBytes":
		case "CFDictionarySetValue":
			return undefined;
		case "CFNumberCreate": {
			const buffer = args[2];
			if (args[1] === 13 && buffer instanceof Buffer) {
				state.encodeQuality = buffer.readDoubleLE(0);
			}
			return { ref: name };
		}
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
			func:
				(name: string) =>
				(...args: unknown[]) =>
					nativeImpl(name, args),
		}),
	},
}));

mock.module("./corefoundation.js", () => ({
	cfRelease: () => undefined,
	toCFString: () => ({ cf: true }),
	withCFString: <T>(_value: string, run: (ref: unknown) => T): T => run({ cf: true }),
}));

mock.module("./sckit.js", () => ({
	captureMainDisplayPngViaSck: () => null,
	captureWindowViaSck: (_id: number, _w: number, _h: number, _f: string, quality: number) => {
		state.sckQuality = quality;
		return Buffer.from([1]);
	},
	captureWindowViaSckAsync: async (_id: number, _w: number, _h: number, _f: string, quality: number) => {
		state.sckAsyncQuality = quality;
		return Buffer.from([1]);
	},
	getSckitLoadError: () => "",
	isSckitAvailable: () => false,
}));

mock.module("../capture-mask.js", () => ({
	CaptureMaskedError: class CaptureMaskedError extends Error {},
	maskedCaptureWindows: () => [],
}));

mock.module("./window-list.js", () => ({
	listWindows: () => [],
}));

mock.module("./workspace.js", () => ({
	findRunningApplication: () => undefined,
}));

const { computeDisplayCrop, captureWindowImage, captureWindowImageAsync, captureDisplayImage } = await import(
	"./screenshot.js"
);

const edgy = gen.pick([0, 1, 100, 100.5, 1440, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
const positiveEdgy = gen.pick([1, 100, 100.5, 1440, 2880, 0.3, Number.NaN, Number.POSITIVE_INFINITY]);

describe("screenshot properties", () => {
	it.failing(
		"#given finite region and arbitrary display and image sizes #when computeDisplayCrop runs #then it throws or returns an in-bounds integer rectangle (invariant inv-758)",
		() => {
			const run = forAll(
				gen.record({
					rx: gen.float(-2000, 2000),
					ry: gen.float(-2000, 2000),
					rw: gen.float(0.5, 3000),
					rh: gen.float(0.5, 3000),
					ox: edgy,
					oy: edgy,
					dw: positiveEdgy,
					dh: positiveEdgy,
					iw: positiveEdgy,
					ih: positiveEdgy,
				}),
				(v) => {
					let crop: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
					try {
						crop = computeDisplayCrop(
							{ x: v.rx, y: v.ry, width: v.rw, height: v.rh },
							{ origin: { x: v.ox, y: v.oy }, size: { width: v.dw, height: v.dh } },
							{ width: v.iw, height: v.ih },
						);
					} catch {
						return true;
					}
					expect(Number.isInteger(crop.x)).toBe(true);
					expect(Number.isInteger(crop.y)).toBe(true);
					expect(Number.isInteger(crop.width)).toBe(true);
					expect(Number.isInteger(crop.height)).toBe(true);
					expect(crop.x >= 0 && crop.y >= 0).toBe(true);
					expect(crop.width >= 1 && crop.height >= 1).toBe(true);
					expect(crop.x + crop.width <= v.iw).toBe(true);
					expect(crop.y + crop.height <= v.ih).toBe(true);
					return true;
				},
				{ cases: 400 },
			);
			expect(run.cases).toBe(400);
		},
	);

	it.failing(
		"#given a jpeg quality argument #when it goes through window sync, window async and the CoreGraphics encode path #then every path uses the same finite quality in 1..100 (invariant inv-763)",
		async () => {
			const run = await forAllAsync(
				gen.pick([
					Number.NaN,
					Number.NEGATIVE_INFINITY,
					-1,
					0,
					0.4,
					0.5,
					1,
					50.5,
					100,
					101,
					Number.POSITIVE_INFINITY,
				]),
				async (quality) => {
					state.imageWidth = 100;
					state.imageHeight = 100;
					captureWindowImage(7, 100, 100, "jpeg", quality);
					await captureWindowImageAsync(7, 100, 100, "jpeg", quality);
					captureDisplayImage(1, 100, 100, "jpeg", quality);
					const sync = state.sckQuality;
					expect(Number.isNaN(sync)).toBe(false);
					expect(sync >= 1 && sync <= 100).toBe(true);
					expect(state.sckAsyncQuality).toBe(sync);
					expect(Number.isNaN(state.encodeQuality)).toBe(false);
					expect(Math.round(state.encodeQuality * 100)).toBe(sync);
					return true;
				},
				{ cases: 60 },
			);
			expect(run.cases).toBe(60);
		},
	);

	it("#given positive integer source size and positive target #when captureDisplayImage computes output dimensions #then they are positive integers within max(1, maxPixelSize) and unchanged when the source fits (invariant inv-761)", () => {
		const run = forAll(
			gen.record({
				sw: gen.oneOf(gen.int(1, 20000), gen.pick([1, 2, 20000])),
				sh: gen.oneOf(gen.int(1, 20000), gen.pick([1, 2, 20000])),
				max: gen.oneOf(gen.int(1, 20000), gen.pick([0.4, 1, 2, 20000])),
			}),
			(v) => {
				state.imageWidth = v.sw;
				state.imageHeight = v.sh;
				const shot = captureDisplayImage(1, v.max, v.max, "jpeg", 80);
				expect(Number.isInteger(shot.width) && shot.width >= 1).toBe(true);
				expect(Number.isInteger(shot.height) && shot.height >= 1).toBe(true);
				expect(Math.max(shot.width, shot.height) <= Math.max(1, v.max)).toBe(true);
				if (Math.max(v.sw, v.sh) <= v.max) {
					expect(shot.width).toBe(v.sw);
					expect(shot.height).toBe(v.sh);
				}
				return true;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
		const edges = exhaustive(
			[
				[1, 3, 20000],
				[1, 20000],
				[0.4, 1, 20000],
			],
			(sw, sh, max) => {
				state.imageWidth = sw;
				state.imageHeight = sh;
				const shot = captureDisplayImage(1, max, max, "jpeg", 80);
				return Math.max(shot.width, shot.height) <= Math.max(1, max) && shot.width >= 1 && shot.height >= 1;
			},
		);
		expect(edges.cases).toBe(18);
	});
});
