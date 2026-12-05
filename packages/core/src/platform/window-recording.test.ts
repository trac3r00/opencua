import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeWindowRecordingEnd } from "./macos-ffi/sckit.js";
import { WindowRecorder, type WindowRecordingBinding } from "./window-recording.js";

interface FakeBinding extends WindowRecordingBinding {
	readonly starts: { windowId: number; path: string; options: { audio: boolean; maxSeconds: number; fps: number } }[];
	readonly stops: number[];
	readonly syncStops: number[];
}

function fakeBinding(end: NativeWindowRecordingEnd = { seconds: 3.456, audioBuffers: 0, audioPeak: 0 }): FakeBinding {
	let nextHandle = 1;
	const starts: FakeBinding["starts"] = [];
	const stops: number[] = [];
	const syncStops: number[] = [];
	return {
		starts,
		stops,
		syncStops,
		start: async (windowId, path, options) => {
			starts.push({ windowId, path, options: { ...options } });
			const handle = nextHandle;
			nextHandle += 1;
			return { handle, width: 1280, height: 800 };
		},
		stop: async (handle) => {
			stops.push(handle);
			return end;
		},
		stopSync: (handle) => {
			syncStops.push(handle);
			return end;
		},
		status: () => ({ state: "recording", elapsedSeconds: 1.25 }),
	};
}

interface Scheduled {
	readonly milliseconds: number;
	readonly run: () => void;
	cancelled: boolean;
}

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function setup(binding: WindowRecordingBinding = fakeBinding(), locked = false) {
	const directory = mkdtempSync(join(tmpdir(), "window-recording-"));
	directories.push(directory);
	const scheduled: Scheduled[] = [];
	const exitHooks: (() => void)[] = [];
	const recorder = new WindowRecorder({
		binding,
		directory,
		now: () => Date.parse("2026-12-04T06:00:00.000Z"),
		schedule: (milliseconds, run) => {
			const entry: Scheduled = { milliseconds, run, cancelled: false };
			scheduled.push(entry);
			return {
				cancel: () => {
					entry.cancelled = true;
				},
			};
		},
		fileSize: () => 4096,
		onExit: (stopAll) => exitHooks.push(stopAll),
		isLocked: () => locked,
	});
	return { recorder, directory, scheduled, exitHooks };
}

describe("WindowRecorder #given a locked Mac #when a recording is asked for #then none starts", () => {
	it("refuses with the unlock request before the native capture runs, since it would record blank frames", async () => {
		const binding = fakeBinding();
		const { recorder } = setup(binding, true);

		await expect(recorder.start({ windowId: 71, pid: 1234, app: "TextEdit" })).rejects.toThrow(/Mac is locked/);
		expect(binding.starts).toEqual([]);
	});
});

describe("WindowRecorder #given a native binding #when a recording starts and stops #then it reports the finished file", () => {
	it("starts with defaults under the recordings directory and stops with duration, size and no audio", async () => {
		const binding = fakeBinding();
		const { recorder, directory } = setup(binding);

		const started = await recorder.start({ windowId: 71, pid: 1234, app: "Text Edit" });
		const finished = await recorder.stop(started.recordingId);

		expect(binding.starts).toEqual([
			{ windowId: 71, path: started.path, options: { audio: false, maxSeconds: 60, fps: 30 } },
		]);
		expect(started.path.startsWith(join(directory, "text-edit-71-"))).toBe(true);
		expect(started.path.endsWith(".mov")).toBe(true);
		expect(started).toMatchObject({ windowId: 71, pid: 1234, app: "Text Edit", state: "recording", width: 1280 });
		expect(finished).toEqual({
			recordingId: started.recordingId,
			path: started.path,
			windowId: 71,
			durationSeconds: 3.46,
			bytes: 4096,
			width: 1280,
			height: 800,
			hasAudio: false,
			stoppedBy: "request",
		});
		expect(recorder.list().map((recording) => recording.state)).toEqual(["finished"]);
	});

	it("reports audio when it was asked for and buffers arrived", async () => {
		const { recorder } = setup(fakeBinding({ seconds: 2, audioBuffers: 12, audioPeak: 0.31234 }));

		const started = await recorder.start({ windowId: 9, audio: true });
		const finished = await recorder.stop(started.recordingId);

		expect(finished.hasAudio).toBe(true);
		expect(finished.audioPeak).toBe(0.312);
	});

	it("says no audio when audio was asked for but none arrived", async () => {
		const { recorder } = setup(fakeBinding({ seconds: 2, audioBuffers: 0, audioPeak: 0 }));

		const started = await recorder.start({ windowId: 9, audio: true });

		expect((await recorder.stop(started.recordingId)).hasAudio).toBe(false);
	});
});

describe("WindowRecorder #given a stopped recording #when stop is called again #then the same result returns without a second native stop", () => {
	it("answers a double stop with the first result", async () => {
		const binding = fakeBinding();
		const { recorder } = setup(binding);
		const started = await recorder.start({ windowId: 71 });

		const [first, second] = await Promise.all([
			recorder.stop(started.recordingId),
			recorder.stop(started.recordingId),
		]);
		const third = await recorder.stop(started.recordingId);

		expect(second).toBe(first);
		expect(third).toBe(first);
		expect(binding.stops).toEqual([1]);
	});

	it("keeps a failed stop's error for every later stop and lists the recording as failed", async () => {
		const binding: WindowRecordingBinding = {
			...fakeBinding(),
			stop: async () => {
				throw new Error("window recording did not finish cleanly: ScreenCaptureKit timed out (code -6)");
			},
		};
		const { recorder } = setup(binding);
		const started = await recorder.start({ windowId: 71 });

		await expect(recorder.stop(started.recordingId)).rejects.toThrow("timed out");
		await expect(recorder.stop(started.recordingId)).rejects.toThrow("timed out");
		expect(recorder.list().map((recording) => recording.state)).toEqual(["failed"]);
	});
});

describe("WindowRecorder #given max_seconds #when its timer fires #then the recording is collected once and stop reports it", () => {
	it("collects the file at max_seconds and answers a later stop with stoppedBy max_seconds", async () => {
		const binding = fakeBinding();
		const { recorder, scheduled } = setup(binding);
		const started = await recorder.start({ windowId: 71, maxSeconds: 5 });

		expect(scheduled).toHaveLength(1);
		expect(scheduled[0]?.milliseconds).toBeGreaterThanOrEqual(5_000);
		scheduled[0]?.run();
		const finished = await recorder.stop(started.recordingId);

		expect(finished.stoppedBy).toBe("max_seconds");
		expect(binding.stops).toEqual([1]);
	});

	it("cancels the timer when the recording is stopped first", async () => {
		const { recorder, scheduled } = setup();
		const started = await recorder.start({ windowId: 71 });

		await recorder.stop(started.recordingId);

		expect(scheduled[0]?.cancelled).toBe(true);
	});
});

describe("WindowRecorder #given recordings still running #when the process exits #then each is stopped synchronously", () => {
	it("stops only the recordings not already stopped, registering the exit hook once", async () => {
		const binding = fakeBinding();
		const { recorder, exitHooks } = setup(binding);
		const stopped = await recorder.start({ windowId: 1 });
		await recorder.start({ windowId: 2 });
		await recorder.stop(stopped.recordingId);

		expect(exitHooks).toHaveLength(1);
		exitHooks[0]?.();

		expect(binding.syncStops).toEqual([2]);
		expect(recorder.list().map((recording) => recording.state)).toEqual(["finished", "finished"]);
	});
});

describe("WindowRecorder #given bad arguments #when start is called #then nothing native starts", () => {
	it("refuses bad window ids, durations, paths and a window already being recorded", async () => {
		const binding = fakeBinding();
		const { recorder, directory } = setup(binding);
		const existing = join(directory, "taken.mov");
		writeFileSync(existing, "");

		await expect(recorder.start({ windowId: 0 })).rejects.toThrow("window id");
		await expect(recorder.start({ windowId: 1, maxSeconds: 0 })).rejects.toThrow("max_seconds");
		await expect(recorder.start({ windowId: 1, maxSeconds: 601 })).rejects.toThrow("max_seconds");
		await expect(recorder.start({ windowId: 1, maxSeconds: 1.5 })).rejects.toThrow("max_seconds");
		await expect(recorder.start({ windowId: 1, path: join(directory, "clip.mp4") })).rejects.toThrow(".mov");
		await expect(recorder.start({ windowId: 1, path: existing })).rejects.toThrow("already exists");
		expect(binding.starts).toEqual([]);

		await recorder.start({ windowId: 1 });
		await expect(recorder.start({ windowId: 1 })).rejects.toThrow("already being recorded");
		expect(binding.starts).toHaveLength(1);
	});

	it("refuses an unknown recording id on stop", async () => {
		const { recorder } = setup();

		await expect(recorder.stop("rec-missing")).rejects.toThrow("no recording rec-missing");
	});

	it("fails start honestly when the native library is unavailable", async () => {
		const { recorder, exitHooks } = setup({ ...fakeBinding(), start: async () => null });

		await expect(recorder.start({ windowId: 1 })).rejects.toThrow("native capture library");
		expect(recorder.list()).toEqual([]);
		expect(exitHooks).toHaveLength(0);
	});
});
