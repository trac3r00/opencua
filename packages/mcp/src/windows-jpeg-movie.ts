import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";

// One contiguous chunk per track. JPEG sizes stay in memory; PCM is copied in bounded blocks.
const AUDIO_RATE = 48000;
const SAMPLE_BYTES = 4; // two signed 16-bit channels
function words(...values: number[]): Buffer {
	const bytes = Buffer.alloc(values.length * 4);
	for (const [i, value] of values.entries()) bytes.writeUInt32BE(value, i * 4);
	return bytes;
}

function atom(type: string, ...parts: Buffer[]): Buffer {
	const size = parts.reduce((sum, part) => sum + part.length, 8);
	return Buffer.concat([words(size), Buffer.from(type, "ascii"), ...parts]);
}

const fileType = atom("ftyp", Buffer.from("qt  "), words(0), Buffer.from("qt  "));
// A 64-bit mdat size lets the chunk grow past 4 GiB. Its start offset is fixed.
export const movieHeader = Buffer.concat([fileType, words(1), Buffer.from("mdat"), Buffer.alloc(8)]);
const identity = words(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

interface Track {
	readonly width: number;
	readonly height: number;
	readonly fps: number;
	readonly sizes: readonly number[];
}

function videoDescription(width: number, height: number) {
	const entry = Buffer.alloc(78);
	entry.writeUInt16BE(1, 6); // self-contained data reference
	entry.writeUInt16BE(width, 24);
	entry.writeUInt16BE(height, 26);
	entry.writeUInt32BE(72 * 65536, 28);
	entry.writeUInt32BE(72 * 65536, 32);
	entry.writeUInt16BE(1, 40); // one image per sample
	entry.writeUInt16BE(24, 74);
	entry.writeInt16BE(-1, 76);
	return atom("stsd", words(0, 1), atom("jpeg", entry));
}

const data = atom("dinf", atom("dref", words(0, 1), atom("url ", words(1))));

function audioTrack(offset: number, count: number, duration: number) {
	const header = atom("tkhd", words(7, 0, 0, 2, 0, duration, 0, 0, 0, 0x01000000), identity, words(0, 0));
	const media = atom("mdhd", words(0, 0, 0, AUDIO_RATE, count, 0));
	const handler = atom("hdlr", words(0), Buffer.from("mhlrsoun"), Buffer.alloc(13));
	const entry = atom("sowt", words(0, 1, 0, 0, 0x00020010, 0, AUDIO_RATE * 65536));
	const position = Buffer.alloc(8);
	position.writeBigUInt64BE(BigInt(offset));
	const samples = atom(
		"stbl",
		atom("stsd", words(0, 1), entry),
		atom("stts", words(0, 1, count, 1)),
		atom("stsc", words(0, 1, 1, count, 1)),
		atom("stsz", words(0, SAMPLE_BYTES, count)),
		atom("co64", words(0, 1), position),
	);
	const minf = atom("minf", atom("smhd", words(0, 0)), data, samples);
	return atom("trak", header, atom("mdia", media, handler, minf));
}

function movieIndex({ width, height, fps, sizes }: Track, audio: Buffer | undefined) {
	const count = sizes.length;
	const timing = words(0, 0, 0, fps, count); // version/flags, creation, modification, timescale, duration
	const movie = atom(
		"mvhd",
		timing,
		words(0x10000, 0x01000000, 0, 0),
		identity,
		Buffer.alloc(24),
		words(audio ? 3 : 2),
	);
	const track = atom(
		"tkhd",
		words(7, 0, 0, 1, 0, count),
		Buffer.alloc(16),
		identity,
		words(width * 65536, height * 65536),
	);
	const media = atom("mdhd", timing, words(0));
	const handler = atom("hdlr", words(0), Buffer.from("mhlrvide"), Buffer.alloc(13));
	const video = atom("vmhd", words(1, 0, 0));
	const samples = atom(
		"stbl",
		videoDescription(width, height),
		atom("stts", words(0, 1, count, 1)),
		atom("stsc", words(0, 1, 1, count, 1)),
		atom("stsz", words(0, 0, count, ...sizes)),
		atom("stco", words(0, 1, movieHeader.length)),
	);
	const minf = atom("minf", video, data, samples);
	return atom("moov", movie, atom("trak", track, atom("mdia", media, handler, minf)), audio ?? Buffer.alloc(0));
}

function copyPcm(path: string, fd: number, offset: number, frames: number): number | undefined {
	const source = openSync(path, "r");
	try {
		const size = fstatSync(source).size;
		if (!size) return undefined;
		if (size % SAMPLE_BYTES) throw new Error("Incomplete PCM sample");
		const buffer = Buffer.alloc(65536);
		let peak = 0;
		for (let i = 0; i < frames * SAMPLE_BYTES; i += buffer.length) {
			const bytes = Math.min(buffer.length, frames * SAMPLE_BYTES - i);
			const available = Math.min(bytes, Math.max(0, size - i));
			if (available && readSync(source, buffer, 0, available, i) !== available)
				throw new Error("Incomplete PCM data");
			for (let j = 0; j < available; j += 2) peak = Math.max(peak, Math.abs(buffer.readInt16LE(j)));
			// Complete the last video tick with silence; never extend audio beyond the video.
			buffer.fill(0, available, bytes);
			if (writeSync(fd, buffer, 0, bytes, offset + i) !== bytes) throw new Error("Incomplete PCM write");
		}
		return Math.round((peak / 32768) * 1000) / 1000;
	} finally {
		closeSync(source);
	}
}

/** Patch the private file only after its stream closed. The caller publishes it atomically. */
export function finalizeMovie(path: string, track: Track, pcm?: string) {
	const payload = track.sizes.reduce((sum, size) => sum + size, 0);
	const fd = openSync(path, "r+");
	try {
		const offset = movieHeader.length + payload;
		if (fstatSync(fd).size !== offset) throw new Error("Incomplete JPEG sample data");
		const frames = Math.round((track.sizes.length * AUDIO_RATE) / track.fps);
		const audioPeak = pcm ? copyPcm(pcm, fd, offset, frames) : undefined;
		const audio = audioPeak === undefined ? undefined : audioTrack(offset, frames, track.sizes.length);
		const end = offset + (audio ? frames * SAMPLE_BYTES : 0);
		const index = movieIndex(track, audio);
		const length = Buffer.alloc(8);
		length.writeBigUInt64BE(BigInt(end - fileType.length));
		if (
			writeSync(fd, length, 0, 8, fileType.length + 8) !== 8 ||
			writeSync(fd, index, 0, index.length, end) !== index.length
		)
			throw new Error("Incomplete QuickTime index");
		return { bytes: end + index.length, audioPeak };
	} finally {
		closeSync(fd);
	}
}
