#!/usr/bin/env node
// Independent decoder on the controller. The Windows host needs neither binary.
// Pipe verify-windows-sdk.mjs --emit-test-movie here; only the two test forms are involved.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

let data;
let frames;
let audio = false;
let finished = false;
for await (const line of createInterface({ input: process.stdin })) {
	if (line.startsWith("FIXTURE_MOV ")) {
		assert.ok(!data && line.length < 8_000_000, "expected one small fixture movie");
		data = Buffer.from(line.slice("FIXTURE_MOV ".length), "base64");
		continue;
	}
	const match = /^MOV_OK frames=(\d+) /.exec(line);
	if (match) frames = Number(match[1]);
	if (line === "AUDIO_CAPTURE_OK has_audio=true peak=0") audio = true;
	if (line === "ALL WINDOWS SDK LIVE CHECKS PASSED.") finished = true;
	process.stdout.write(`${line}\n`);
}
assert.ok(finished && data && frames >= 4, "Windows check failed or omitted the test movie");
const directory = mkdtempSync(join(tmpdir(), "opencua-movie-decoder-"));
try {
	const path = join(directory, "fixture.mov");
	writeFileSync(path, data, { flag: "wx", mode: 0o600 });
	const info = execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path], {
		timeout: 10_000,
		encoding: "utf8",
	});
	const { streams } = JSON.parse(info);
	assert.equal(streams.length, audio ? 2 : 1);
	const [video] = streams;
	assert.equal(video.codec_name, "mjpeg");
	assert.equal(video.width, 320);
	assert.equal(video.height, 100);
	assert.equal(video.avg_frame_rate, "5/1");
	assert.equal(Number(video.nb_frames), frames);
	assert.equal(Number(video.duration), frames / 5);
	if (audio) {
		const sound = streams[1];
		assert.equal(sound.codec_name, "pcm_s16le");
		assert.equal(sound.channels, 2);
		assert.equal(Number(sound.sample_rate), 48000);
		assert.equal(Number(sound.duration), frames / 5);
		const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", path, "-map", "0:a", "-f", "s16le", "-"], {
			timeout: 10_000,
			maxBuffer: 2_000_000,
		});
		assert.equal(pcm.length, frames * 9600 * 4);
		let peak = 0;
		let nonzero = 0;
		for (let i = 0; i < pcm.length; i += 2) {
			const value = pcm.readInt16LE(i);
			if (value !== 0) nonzero++;
			peak = Math.max(peak, Math.abs(value));
		}
		assert.equal(nonzero, 0, `silent fixture contains ${nonzero} nonzero samples, peak=${peak}/32768`);
		process.stdout.write(`AUDIO_DECODE_OK stereo 48000 Hz frames=${pcm.length / 4} silence\n`);
	}
	// The bottom-left patch belongs to the form, outside both text controls.
	const raw = execFileSync(
		"ffmpeg",
		["-v", "error", "-xerror", "-i", path, "-vf", "crop=8:8:8:80", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
		{ timeout: 10_000 },
	);
	const stride = 8 * 8 * 3;
	assert.equal(raw.length, frames * stride);
	const colors = Array.from({ length: frames }, (_, index) => {
		const [r, g, b] = raw.subarray(index * stride, index * stride + 3);
		if (b > 200 && r < 50 && g < 50) return "blue";
		if (r > 200 && b < 50 && g < 50) return "red";
		throw new Error(`Unexpected frame ${index} RGB ${r},${g},${b}; check for blank frames or the green sibling`);
	});
	assert.match(colors.join(" "), /^(blue )+red( red)*$/);
	process.stdout.write(`DECODE_OK ${video.width}x${video.height} 5fps ${colors.join(" ")}\n`);
} finally {
	rmSync(directory, { recursive: true, force: true });
}
