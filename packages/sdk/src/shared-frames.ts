import { randomUUID } from "node:crypto";
import { SdkError } from "./errors.js";
import type { LiveVideoForwardResult } from "./live-video.js";
import type { LiveStream } from "./live.js";
import type { ObservationScreenshot } from "./types.js";

export interface ForwardSharedFramesOptions {
	/** Explicit local permission. Checked before iteration, before calling a decoder and before every publication. */
	readonly consent: boolean | (() => boolean | Promise<boolean>);
	/** Optional local decoder for pixel rectangles. Return tightly packed, row-major RGBA at the captured size. */
	readonly decodeRgba?: (image: ObservationScreenshot) => Uint8Array | Promise<Uint8Array>;
}

/** Relative to sequence - 1 in the same slot. Encoded byte ranges are not pixel coordinates. */
export type SharedFrameChange =
	| { readonly kind: "full" }
	| { readonly kind: "unchanged" }
	| { readonly kind: "bytes"; readonly offset: number; readonly length: number }
	| { readonly kind: "rect"; readonly x: number; readonly y: number; readonly width: number; readonly height: number };

/** Structured-clone this descriptor to a trusted worker, without a transfer list. Not an MCP/JSON transport. */
export interface SharedFrame {
	readonly buffer: SharedArrayBuffer;
	readonly slotId: string;
	readonly sequence: number;
	readonly windowId: number;
	readonly capturedAt: number;
	readonly width: number;
	readonly height: number;
	readonly format: ObservationScreenshot["mimeType"] | "rgba8";
	readonly change: SharedFrameChange;
}

// Zero invalidates the slot during updates and on close. A published version is the live sequence plus one.
const HEADER = BigUint64Array.BYTES_PER_ELEMENT;
const MAX_BYTES = 128 * 1024 * 1024;
const BLOCK = 64 * 1024;

function clear(buffer: SharedArrayBuffer): void {
	Atomics.store(new BigUint64Array(buffer, 0, 1), 0, 0n);
	new Uint8Array(buffer, HEADER).fill(0);
}

function changed(
	before: Uint8Array,
	after: Uint8Array,
	format: SharedFrame["format"],
	width: number,
): SharedFrameChange {
	let start = 0;
	let end = after.length;
	if (end >= BLOCK) {
		const slot = Buffer.from(before.buffer, before.byteOffset, before.byteLength);
		while (start + BLOCK <= end && slot.compare(after, start, start + BLOCK, start, start + BLOCK) === 0) {
			start += BLOCK;
		}
		while (end - BLOCK >= start && slot.compare(after, end - BLOCK, end, end - BLOCK, end) === 0) {
			end -= BLOCK;
		}
	}
	while (start < end && before[start] === after[start]) start++;
	if (start === end) return { kind: "unchanged" };
	while (before[end - 1] === after[end - 1]) end--;
	if (format !== "rgba8") {
		return end - start === after.length ? { kind: "full" } : { kind: "bytes", offset: start, length: end - start };
	}

	const stride = width * 4;
	const top = Math.floor(start / stride);
	const bottom = Math.ceil(end / stride);
	let left = stride;
	let right = 0;
	for (let row = top; row < bottom; row++) {
		const base = row * stride;
		let x = 0;
		while (x < left && before[base + x] === after[base + x]) x++;
		left = x;
		x = stride;
		while (x > right && before[base + x - 1] === after[base + x - 1]) x--;
		right = x;
		if (left === 0 && right === stride) break;
	}
	const x = Math.floor(left / 4);
	const columns = Math.ceil(right / 4) - x;
	if (columns === width && (bottom - top) * stride === after.length) return { kind: "full" };
	return { kind: "rect", x, y: top, width: columns, height: bottom - top };
}

function copyChange(target: Uint8Array, source: Uint8Array, width: number, change: SharedFrameChange): void {
	switch (change.kind) {
		case "full":
			target.set(source);
			break;
		case "unchanged":
			break;
		case "bytes":
			target.set(source.subarray(change.offset, change.offset + change.length), change.offset);
			break;
		case "rect":
			if (change.width === width) {
				const offset = change.y * width * 4;
				target.set(source.subarray(offset, offset + change.height * width * 4), offset);
				break;
			}
			for (let row = change.y; row < change.y + change.height; row++) {
				const offset = (row * width + change.x) * 4;
				target.set(source.subarray(offset, offset + change.width * 4), offset);
			}
			break;
	}
}

/**
 * One reader per consumer. A missed update, new slot or reset automatically copies the entire current frame.
 * The returned bytes belong to the reader: do not mutate them; copy to retain them past the next read or reset.
 */
export class SharedFrameReader {
	private base: { slotId: string; sequence: number; data: Uint8Array } | undefined;

	/** An expired or concurrently overwritten descriptor returns undefined. Read the next publication instead. */
	read(frame: SharedFrame): { data: Uint8Array; change: SharedFrameChange } | undefined {
		const { buffer, slotId, sequence } = frame;
		const version = new BigUint64Array(buffer, 0, 1);
		const expected = BigInt(sequence) + 1n;
		if (Atomics.load(version, 0) !== expected) return undefined;
		const source = new Uint8Array(buffer, HEADER);
		const base = this.base;
		const contiguous =
			base?.slotId === slotId && base.sequence + 1 === sequence && base.data.length === source.length;
		const change: SharedFrameChange = contiguous ? frame.change : { kind: "full" };
		if (!contiguous) this.reset();
		const data = contiguous ? base.data : new Uint8Array(source.length);
		copyChange(data, source, frame.width, change);
		if (Atomics.load(version, 0) !== expected) {
			data.fill(0);
			this.base = undefined;
			return undefined;
		}
		this.base = { slotId, sequence, data };
		return { data, change };
	}

	/** Wipe this consumer's private copy, e.g. on worker shutdown. */
	reset(): void {
		this.base?.data.fill(0);
		this.base = undefined;
	}
}

/**
 * Opt-in, in-process only. The callback must finish reading (or await a worker acknowledgement) before resolving.
 * Only changed bytes are written; the slot always contains a full image for resync. Retired slots are invalidated
 * and wiped. Trusted consumers must not write the shared buffer and are responsible for their own copies.
 */
export async function forwardSharedFrames(
	stream: LiveStream,
	consume: (frame: SharedFrame) => void | Promise<void>,
	options: ForwardSharedFramesOptions,
): Promise<LiveVideoForwardResult> {
	let framesSent = 0;
	let framesWithoutImage = 0;
	let previous: SharedFrame | undefined;
	const consent = options?.consent;
	const decode = options?.decodeRgba;
	async function requireConsent(): Promise<void> {
		if ((typeof consent === "function" ? await consent() : consent) !== true) {
			throw new SdkError("Sharing live frames with a local worker requires consent", { code: "ABORTED" });
		}
	}

	try {
		await requireConsent();
		for await (const frame of stream) {
			if (frame.needsHandoff) {
				return {
					framesSent,
					framesWithoutImage,
					endReason: "handoff",
					...(frame.handoffReason === undefined ? {} : { handoffReason: frame.handoffReason }),
				};
			}
			const { image, sequence, windowId, capturedAt } = frame;
			if (!image) {
				framesWithoutImage++;
				if (previous) clear(previous.buffer);
				previous = undefined;
				continue;
			}
			const { width, height } = image;
			if (
				!Number.isSafeInteger(width) ||
				!Number.isSafeInteger(height) ||
				width <= 0 ||
				height <= 0 ||
				(decode && width * height * 4 > MAX_BYTES)
			) {
				throw new SdkError("Invalid shared frame dimensions", { code: "INVALID_TARGET" });
			}
			if (decode) {
				await requireConsent();
				if (!stream.canForward()) break;
			}
			const format = decode ? "rgba8" : image.mimeType;
			const data = decode ? await decode(image) : image.data;
			if (data.length === 0 || data.length > MAX_BYTES || (decode && data.length !== width * height * 4)) {
				throw new SdkError("Invalid shared frame byte length", { code: "INVALID_TARGET" });
			}
			await requireConsent();
			if (!stream.canForward()) break;
			const size = HEADER + data.length;
			if (
				previous &&
				(previous.sequence + 1 !== sequence ||
					previous.windowId !== windowId ||
					previous.width !== width ||
					previous.height !== height ||
					previous.format !== format ||
					previous.buffer.byteLength !== size)
			) {
				clear(previous.buffer);
				previous = undefined;
			}
			const buffer: SharedArrayBuffer = previous?.buffer ?? new SharedArrayBuffer(size);
			const slotId: string = previous?.slotId ?? randomUUID();
			const target = new Uint8Array(buffer, HEADER);
			const change: SharedFrameChange = previous ? changed(target, data, format, width) : { kind: "full" };
			const version = new BigUint64Array(buffer, 0, 1);
			Atomics.store(version, 0, 0n);
			copyChange(target, data, width, change);
			Atomics.store(version, 0, BigInt(sequence) + 1n);
			previous = { buffer, slotId, sequence, windowId, capturedAt, width, height, format, change };
			await consume({ ...previous });
			framesSent++;
		}
		return { framesSent, framesWithoutImage, endReason: stream.endReason };
	} finally {
		if (previous) clear(previous.buffer);
		stream.stop();
	}
}
