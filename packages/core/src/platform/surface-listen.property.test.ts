import { describe, expect, it, mock } from "bun:test";
import { forAllAsync, gen } from "@opencua/test-support";
import type { SurfaceListenDependencies } from "./surface-listen.js";

let psLine = "";
let surfaceIso = "";

mock.module("node:child_process", () => ({
	execFileSync: () => psLine,
}));

mock.module("./macos-ffi/sckit.js", () => ({
	measureProcessAudioViaSck: async () => ({ rms: 0.1, peak: 0.2, samples: 1 }),
}));

mock.module("./owned-surfaces.js", () => ({
	isOwnedSurfacePid: (pid: number) => pid === 4242,
	readOwnedSurfaces: () => [{ pid: 4242, startedAt: surfaceIso }],
	surfaceAudioState: (pid: number) => (pid === 4242 ? { gpuPid: 777 } : undefined),
	surfaceAudioStatePath: () => "",
}));

const { listenToSurface } = await import("./surface-listen.js");

const GPU =
	"/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU";
const SURFACE_STARTED = 1_794_036_000_000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const two = (value: number): string => String(value).padStart(2, "0");

const lstart = (epochMs: number): string => {
	const date = new Date(epochMs);
	return `${DAYS[date.getDay()] ?? ""} ${MONTHS[date.getMonth()] ?? ""} ${String(date.getDate()).padStart(2, " ")} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())} ${date.getFullYear()}`;
};

const withLevel = (rms: number, peak: number): SurfaceListenDependencies => ({
	owned: (pid) => pid === 4242,
	measure: async () => ({ rms, peak, samples: 96_000 }),
	identity: (pid) => (pid === 777 ? { command: GPU, startedAt: SURFACE_STARTED + 1_000 } : undefined),
	surfaceStartedAt: (pid) => (pid === 4242 ? SURFACE_STARTED : undefined),
});

const special = gen.pick([
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	-0,
	0,
	5e-324,
	-1,
	1,
	2,
	1e308,
	Number.MAX_VALUE,
]);
const level = gen.oneOf(special, gen.float(-2, 2), gen.float(0, 1e6));

describe("surface-listen properties", () => {
	it("#given a WebKit GPU process started later in the same wall-clock second as the surface #when listening with native identity #then it is accepted (invariant inv-1026)", async () => {
		const base = new Date(2026, 11, 4, 12, 0, 0, 0).getTime();
		const run = await forAllAsync(
			gen.map(gen.tuple(gen.int(1, 998), gen.int(0, 998)), ([surfaceMs, extra]) => ({
				surfaceMs,
				gpuMs: Math.min(999, surfaceMs + 1 + extra),
			})),
			async ({ surfaceMs, gpuMs }) => {
				surfaceIso = new Date(base + surfaceMs).toISOString();
				psLine = `${lstart(base + gpuMs)}     ${GPU}\n`;
				const heard = await listenToSurface(4242, 1_000, {});
				expect(typeof heard.rmsDb).toBe("number");
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it("rejects a WebKit GPU process from the preceding second", async () => {
		surfaceIso = new Date(SURFACE_STARTED).toISOString();
		psLine = `${lstart(SURFACE_STARTED - 1)}     ${GPU}\n`;
		await expect(listenToSurface(4242, 1_000)).rejects.toThrow(/is gone or is not its WebKit GPU process/);
	});

	it.failing(
		"#given any rms and peak from measure including NaN and infinities #when listening #then rmsDb and peakDb are finite and at least -160 (invariant inv-1022)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(level, level),
				async ([rms, peak]) => {
					const heard = await listenToSurface(4242, 1_000, {}, withLevel(rms, peak));
					expect(Number.isFinite(heard.rmsDb)).toBe(true);
					expect(Number.isFinite(heard.peakDb)).toBe(true);
					expect(heard.rmsDb).toBeGreaterThanOrEqual(-160);
					expect(heard.peakDb).toBeGreaterThanOrEqual(-160);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);
});
