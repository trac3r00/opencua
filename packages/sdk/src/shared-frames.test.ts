import { describe, expect, it } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import {
	type AppState,
	LiveStream,
	Observation,
	type SharedFrame,
	type SharedFrameChange,
	SharedFrameReader,
	forwardSharedFrames,
} from "./index.js";

function image(bytes: string, overrides: Partial<AppState> = {}): AppState {
	return {
		app: "Fixture",
		pid: 42,
		bundleId: "test.fixture",
		frontmost: false,
		axAvailable: true,
		elements: [],
		windowId: 7,
		display: { width: 100, height: 100, scaleFactor: 1 },
		screenshotBase64: Buffer.from(bytes).toString("base64"),
		screenshotMimeType: "image/png",
		screenshotWidth: 3,
		screenshotHeight: 2,
		...overrides,
	};
}

function source(...states: AppState[]) {
	let reads = 0;
	const stream = new LiveStream(
		{
			pid: 42,
			claim() {},
			release() {},
			assertNotStopped() {},
			async observe() {
				const state = states[reads++];
				if (!state) throw new Error("Unexpected capture");
				return new Observation(state);
			},
		},
		{ intervalMs: 0, maxFrames: states.length },
	);
	return { stream, reads: () => reads };
}

describe("local shared live frames", () => {
	it("shares one slot through a message port, awaits the reader and rejects overwritten or closed frames", async () => {
		const { stream, reads } = source(image("abcde"), image("aXcYe"), image("aXcYe"));
		const { port1, port2 } = new MessageChannel();
		const reader = new SharedFrameReader();
		const received: SharedFrame[] = [];
		const decoded: string[] = [];
		try {
			const result = await forwardSharedFrames(
				stream,
				async (frame) => {
					const reply = new Promise<SharedFrame>((resolve) => port2.once("message", resolve));
					port1.postMessage(frame);
					const message = await reply;
					expect(reads()).toBe(frame.sequence + 1);
					expect(message.buffer).toBeInstanceOf(SharedArrayBuffer);
					const previous = received.at(-1);
					if (previous) expect(reader.read(previous)).toBeUndefined();
					const snapshot = reader.read(message);
					expect(snapshot?.change).toEqual(frame.change);
					decoded.push(Buffer.from(snapshot?.data ?? []).toString());
					received.push(message);
				},
				{ consent: true },
			);
			expect(result).toEqual({ framesSent: 3, framesWithoutImage: 0, endReason: "frames" });
			expect(decoded).toEqual(["abcde", "aXcYe", "aXcYe"]);
			expect(received.map((frame) => frame.change)).toEqual([
				{ kind: "full" },
				{ kind: "bytes", offset: 1, length: 3 },
				{ kind: "unchanged" },
			]);
			for (const frame of received) {
				expect(reader.read(frame)).toBeUndefined();
				expect(new Uint8Array(frame.buffer).every((byte) => byte === 0)).toBe(true);
			}
		} finally {
			port1.close();
			port2.close();
		}
	});

	it("applies a strided RGBA rectangle and fully resyncs a consumer that missed the preceding frame", async () => {
		const { stream } = source(image("a"), image("b"), image("c"));
		const reader = new SharedFrameReader();
		const slow = new SharedFrameReader();
		const pixels = new Uint8Array(24);
		await forwardSharedFrames(
			stream,
			(frame) => {
				expect(frame.format).toBe("rgba8");
				const snapshot = reader.read(frame);
				expect(snapshot?.data).toEqual(pixels);
				if (frame.sequence === 1) {
					expect(snapshot?.change).toEqual({ kind: "rect", x: 1, y: 0, width: 1, height: 2 });
					return;
				}
				const recovered = slow.read(frame);
				expect(recovered?.change).toEqual({ kind: "full" });
				expect(recovered?.data).toEqual(pixels);
			},
			{
				consent: true,
				decodeRgba: ({ data }) => {
					if (data.toString() === "b") {
						pixels[7] = 4;
						pixels[16] = 9;
					}
					if (data.toString() === "c") pixels[23] = 2;
					return pixels;
				},
			},
		);
	});

	it("preserves exact encoded offsets across block boundaries and an odd trailing byte", async () => {
		const block = 64 * 1024;
		const original = "a".repeat(4 * block + 1);
		const edited = `${original.slice(0, 2 * block - 1)}XY${original.slice(2 * block + 1)}`;
		const tail = `${edited.slice(0, -1)}Z`;
		const frames = [original, edited, edited, tail];
		const reader = new SharedFrameReader();
		const changes: SharedFrameChange[] = [];
		await forwardSharedFrames(
			source(...frames.map((bytes) => image(bytes))).stream,
			(frame) => {
				const snapshot = reader.read(frame);
				const expected = frames[frame.sequence];
				if (!snapshot || expected === undefined) throw new Error(`Unexpected frame ${frame.sequence}`);
				expect(Buffer.from(snapshot.data).toString()).toBe(expected);
				changes.push(frame.change);
			},
			{ consent: true },
		);
		expect(changes).toEqual([
			{ kind: "full" },
			{ kind: "bytes", offset: 2 * block - 1, length: 2 },
			{ kind: "unchanged" },
			{ kind: "bytes", offset: 4 * block, length: 1 },
		]);
	});

	it("copies a full-width interior band from an unaligned decoder view without retaining it", async () => {
		const size = { screenshotWidth: 256, screenshotHeight: 256 };
		const { stream } = source(image("a", size), image("b", size));
		const pixels = new Uint8Array(256 * 256 * 4 + 3).subarray(3).fill(17);
		const reader = new SharedFrameReader();
		let retained: Uint8Array | undefined;
		await forwardSharedFrames(
			stream,
			(frame) => {
				const expected = pixels.slice();
				pixels.fill(0);
				const snapshot = reader.read(frame);
				expect(snapshot?.data).toEqual(expected);
				if (frame.sequence === 1) {
					expect(snapshot?.change).toEqual({ kind: "rect", x: 0, y: 64, width: 256, height: 128 });
					retained = snapshot?.data;
				}
			},
			{
				consent: true,
				decodeRgba: ({ data }) => {
					pixels.fill(17);
					if (data.toString() === "b") pixels.fill(255, 64 * 1024, 192 * 1024);
					return pixels;
				},
			},
		);
		expect(retained?.[64 * 1024]).toBe(255);
		reader.reset();
		expect(retained?.every((byte) => byte === 0)).toBe(true);
	});

	it("invalidates the base after a missing image, resize, encoding switch or length change", async () => {
		const { stream } = source(
			image("abc"),
			image(""),
			image("axc"),
			image("ayc", { screenshotWidth: 4 }),
			image("azc", { screenshotWidth: 4, screenshotMimeType: "image/jpeg" }),
			image("azcd", { screenshotWidth: 4, screenshotMimeType: "image/jpeg" }),
		);
		let prior: SharedFrame | undefined;
		const result = await forwardSharedFrames(
			stream,
			(frame) => {
				expect(frame.change.kind).toBe("full");
				if (prior) expect(new Uint8Array(prior.buffer).every((byte) => byte === 0)).toBe(true);
				prior = frame;
			},
			{ consent: true },
		);
		expect(result).toEqual({ framesSent: 5, framesWithoutImage: 1, endReason: "frames" });
	});

	it("fails closed before capture and clears shared memory on revocation", async () => {
		const denied = source(image("private"));
		const sent: SharedFrame[] = [];
		const send = (frame: SharedFrame) => {
			sent.push(frame);
		};
		await expect(forwardSharedFrames(denied.stream, send, { consent: false })).rejects.toMatchObject({
			code: "ABORTED",
		});
		expect(denied.reads()).toBe(0);
		expect(denied.stream.endReason).toBe("stopped");
		const { stream, reads } = source(image("abc"), image("axc"));
		await expect(forwardSharedFrames(stream, send, { consent: async () => reads() < 2 })).rejects.toMatchObject({
			code: "ABORTED",
		});
		expect(sent).toHaveLength(1);
		for (const frame of sent) expect(new Uint8Array(frame.buffer).every((byte) => byte === 0)).toBe(true);
	});

	it("checks stop after asynchronous consent and never shares a handoff frame", async () => {
		const { stream, reads } = source(image("abc"));
		const unexpected = () => {
			throw new Error("Must not publish");
		};
		const stopped = await forwardSharedFrames(stream, unexpected, {
			consent: async () => {
				if (reads()) stream.stop();
				return true;
			},
		});
		expect(stopped.framesSent).toBe(0);
		const nested = source(
			image("abc", {
				overlays: [1, 2].map((elementId) => ({
					elementId,
					role: "AXSheet",
					title: null,
					frame: { x: 0, y: 0, width: 2, height: 2 },
				})),
			}),
		);
		expect(await forwardSharedFrames(nested.stream, unexpected, { consent: true })).toMatchObject({
			framesSent: 0,
			endReason: "handoff",
			handoffReason: "nested_sheet",
		});
	});

	it("checks consent before handing bytes to a decoder and again after it returns", async () => {
		for (const revokeDuringDecode of [false, true]) {
			const { stream, reads } = source(image("abc"));
			let decoded = false;
			let sent = false;
			const result = forwardSharedFrames(
				stream,
				() => {
					sent = true;
				},
				{
					consent: () => reads() === 0 || (revokeDuringDecode && !decoded),
					decodeRgba: async () => {
						decoded = true;
						return new Uint8Array(24);
					},
				},
			);
			await expect(result).rejects.toMatchObject({ code: "ABORTED" });
			expect(decoded).toBe(revokeDuringDecode);
			expect(sent).toBe(false);
		}
	});

	it("refuses malformed decoded planes and wipes the slot if the consumer fails", async () => {
		const invalid = source(image("abc"));
		await expect(
			forwardSharedFrames(invalid.stream, () => {}, { consent: true, decodeRgba: () => new Uint8Array(23) }),
		).rejects.toMatchObject({ code: "INVALID_TARGET" });
		const { stream } = source(image("abc"), image("def"));
		const slots: SharedArrayBuffer[] = [];
		await expect(
			forwardSharedFrames(
				stream,
				({ buffer }) => {
					slots.push(buffer);
					throw new Error("worker failed");
				},
				{ consent: true },
			),
		).rejects.toThrow("worker failed");
		expect(stream.endReason).toBe("stopped");
		expect(slots).toHaveLength(1);
		for (const slot of slots) expect(new Uint8Array(slot).every((byte) => byte === 0)).toBe(true);
	});
});
