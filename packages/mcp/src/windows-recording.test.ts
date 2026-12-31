import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ScreenshotResult, StopStatus } from "@opencua/core";
import { PowerShellWindowsDriver, WindowsHostComputer } from "@opencua/core/windows";
import type { StartWindowsAudio } from "./windows-process-audio.js";
import { registerWindowsRecording } from "./windows-recording.js";
import { WindowsSession } from "./windows-session.js";

const ffmpeg = Bun.which("ffmpeg");
const video = test.skipIf(!ffmpeg);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

function frame(): ScreenshotResult {
	// A 64x48 blue JPEG. Only the independent decoder check needs ffmpeg.
	const data = Buffer.from(
		"/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAE0AAQEAAAAAAAAAAAAAAAAAAAAHAQEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAwAEADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAN/SgAAAAAAAAAAAAAAAAAAAAAH/2Q==",
		"base64",
	);
	return { data, width: 64, height: 48, mimeType: "image/jpeg" };
}

class FakeDriver extends PowerShellWindowsDriver {
	override async processStart() {
		return "100.1";
	}
	readonly captures: unknown[] = [];
	status = (): StopStatus => ({ stopped: false });
	capture = async (): Promise<ScreenshotResult> => frame();

	override async listApps() {
		return [{ name: "Editor", bundleId: "editor", pid: 42, isRunning: true, isFrontmost: false }];
	}

	override async listWindows() {
		const bounds = { x: 0, y: 0, width: 128, height: 96 };
		return [
			{ id: 71, processId: 42, bundleId: "editor", title: "Doc", bounds },
			{ id: 99, processId: 42, bundleId: "denied", title: "Other", bounds },
		];
	}

	override async screenshot(options: Parameters<PowerShellWindowsDriver["screenshot"]>[0]) {
		this.captures.push(options);
		return this.capture();
	}
}

async function connect(startAudio?: StartWindowsAudio) {
	const directory = mkdtempSync(join(process.cwd(), ".windows-recording-"));
	const path = join(directory, "test video.mov");
	const server = new McpServer({ name: "recording", version: "1" });
	const client = new Client({ name: "tester", version: "1" });
	const [left, right] = InMemoryTransport.createLinkedPair();
	const fake = new FakeDriver({ shell: "nonexistent-windows-test-shell" });
	const computer = new WindowsHostComputer({ driver: fake });
	const session = new WindowsSession(computer, fake, { status: () => fake.status() });
	session.approvals.approveForSession("editor");
	session.approvals.deny("denied");
	const dispose = registerWindowsRecording(server, session, startAudio);
	cleanups.push(async () => {
		try {
			await dispose();
			await client.close();
			await server.close();
			await computer.close();
			await fake.close();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
	await Promise.all([client.connect(left), server.connect(right)]);
	async function call(args: Record<string, unknown>) {
		const result = await client.callTool({ name: "record_window", arguments: args });
		const text = Array.isArray(result.content) ? String(result.content[0]?.text) : "";
		if (result.isError) throw new Error(text);
		const payload: Record<string, unknown> = JSON.parse(text);
		return payload;
	}
	const start = { op: "start", app: "Editor", window_id: 71, path };
	const waitForState = async (state: string, recording_id: unknown) => {
		const deadline = performance.now() + 2500;
		do {
			const { recordings } = await call({ op: "list" });
			if (Array.isArray(recordings) && recordings.some((r) => r.recording_id === recording_id && r.state === state))
				return;
			await delay(20);
		} while (performance.now() < deadline);
		throw new Error(`Recording did not reach ${state}`);
	};
	return { fake, call, start, path, directory, captures: fake.captures, dispose, session, waitForState };
}

const stopped: StopStatus = { stopped: true, source: "cli", stoppedAt: "now", reason: "test" };

function reserve(session: WindowsSession, windowId = 71) {
	session.workers.set(windowId, {
		windowId,
		pid: 42,
		worker: "other",
		session: "other",
		label: "other",
		status: "running",
		revision: 0,
	});
}

function audioFixture(pcm: Buffer) {
	const targets: number[][] = [];
	let stops = 0;
	const startAudio: StartWindowsAudio = (window, path) => {
		targets.push([window.processId, window.id]);
		const { promise, resolve } = Promise.withResolvers<void>();
		return {
			ready: Promise.resolve(),
			done: promise,
			stop() {
				stops++;
				writeFileSync(path, pcm, { flag: "wx" });
				resolve();
			},
		};
	};
	return { startAudio, targets, stops: () => stops };
}

video("app audio preserves stereo samples, aligns the tail to the video and reports a decoded peak", async () => {
	const pcm = Buffer.alloc(4800 * 4);
	for (let i = 0; i < 4800; i++) {
		pcm.writeInt16LE(i % 2 === 0 ? 16384 : -16384, 4 * i);
		pcm.writeInt16LE(i - 2400, 4 * i + 2);
	}
	const audio = audioFixture(pcm);
	const { call, fake, start, path, directory } = await connect(audio.startAudio);
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.slice(0, 1);
	const first = await call({ ...start, audio: true });
	expect(first).toMatchObject({ audio: true, audio_source: "app" });
	const movie = await call({ op: "stop", recording_id: first["recording_id"] });
	expect(movie).toMatchObject({ has_audio: true, audio_peak: 0.5, bytes: statSync(path).size });
	expect(audio.targets).toEqual([[42, 71]]);
	expect(audio.stops()).toBe(1);
	const decoded = execFileSync(ffmpeg ?? "ffmpeg", ["-v", "error", "-i", path, "-map", "0:a", "-f", "s16le", "-"]);
	const expected = Buffer.alloc(Math.round(Number(movie["duration_s"]) * 48000) * 4);
	pcm.copy(expected);
	expect(decoded.equals(expected)).toBe(true);
	expect(readdirSync(directory)).toEqual(["test video.mov"]);
});

test("audio rejects a denied sibling before capture and discards the movie on a new sibling reservation", async () => {
	const audio = audioFixture(Buffer.alloc(4));
	const { call, fake, start, session, directory } = await connect(audio.startAudio);
	await expect(call({ ...start, audio: true })).rejects.toThrow(/audio.*app-not-approved/i);
	expect(audio.targets).toEqual([]);
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.map((w) => ({ ...w, bundleId: "editor" }));
	const first = await call({ ...start, audio: true });
	reserve(session, 99);
	await expect(call({ op: "stop", recording_id: first["recording_id"] })).rejects.toThrow(/different worker/);
	expect(audio.stops()).toBe(1);
	expect(readdirSync(directory)).toEqual([]);
});

test("a failed audio helper never publishes a video-only success", async () => {
	const { call, fake, start, directory } = await connect(() => ({
		ready: Promise.reject(new Error("WASAPI unavailable")),
		done: Promise.resolve(),
		stop() {},
	}));
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.slice(0, 1);
	await expect(call({ ...start, audio: true })).rejects.toThrow(/WASAPI unavailable/);
	expect(readdirSync(directory)).toEqual([]);
});

test("a sibling reserved during native setup blocks the final audio start handshake", async () => {
	const prepared = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const { call, fake, start, session, directory } = await connect((_window, _path, _seconds, authorize) => {
		prepared.resolve();
		return { ready: resume.promise.then(authorize), done: Promise.resolve(), stop() {} };
	});
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.map((w) => ({ ...w, bundleId: "editor" }));
	const request = call({ ...start, audio: true });
	await Promise.race([prepared.promise, request]);
	reserve(session, 99);
	resume.resolve();
	await expect(request).rejects.toThrow(/different worker/);
	expect(readdirSync(directory)).toEqual([]);
});

test("an audio source with no packets reports no track rather than synthesizing a silent track", async () => {
	const audio = audioFixture(Buffer.alloc(0));
	const { call, fake, start, path } = await connect(audio.startAudio);
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.slice(0, 1);
	const first = await call({ ...start, audio: true });
	const movie = await call({ op: "stop", recording_id: first["recording_id"] });
	expect(movie).toMatchObject({ has_audio: false, audio_peak: 0 });
	expect(readFileSync(path).includes(Buffer.from("sowt"))).toBe(false);
});

test("truncated stereo input fails atomically even after successful video capture", async () => {
	const audio = audioFixture(Buffer.alloc(7));
	const { call, fake, start, directory } = await connect(audio.startAudio);
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.slice(0, 1);
	const first = await call({ ...start, audio: true });
	await expect(call({ op: "stop", recording_id: first["recording_id"] })).rejects.toThrow(/Incomplete PCM/);
	expect(readdirSync(directory)).toEqual([]);
});

test("a stop during audio initialization cancels the helper and publishes nothing", async () => {
	const starting = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	let stopped = 0;
	const { call, fake, start, directory, dispose } = await connect(() => {
		starting.resolve();
		return {
			ready: new Promise<void>(() => {}),
			done: closed.promise,
			stop() {
				stopped++;
				closed.resolve();
			},
		};
	});
	const windows = await fake.listWindows();
	fake.listWindows = async () => windows.slice(0, 1);
	const request = call({ ...start, audio: true }).catch((error: unknown) => error);
	await Promise.race([starting.promise, request]);
	await dispose();
	expect(await request).toBeInstanceOf(Error);
	expect(stopped).toBe(1);
	expect(readdirSync(directory)).toEqual([]);
});

test("a separate worker's window cannot be recorded even with a known HWND", async () => {
	const { session, call, start, captures } = await connect();
	reserve(session);
	await expect(call(start)).rejects.toThrow("different worker");
	expect(captures).toEqual([]);
});

test("a reservation during a stalled capture stops the recorder instead of repeating old pixels", async () => {
	const { session, fake, call, start, captures, waitForState, directory } = await connect();
	fake.capture = () => (captures.length === 1 ? Promise.resolve(frame()) : new Promise(() => {}));
	const { recording_id } = await call(start);
	expect(captures).toHaveLength(2);
	reserve(session);
	await waitForState("failed", recording_id);
	await expect(call({ op: "stop", recording_id })).rejects.toThrow("different worker");
	expect(captures).toHaveLength(2);
	expect(readdirSync(directory)).toEqual([]);
});

test("policy, audio, duration, extension and existing files are checked before capture", async () => {
	const { call, start, path, fake, captures } = await connect();
	await expect(call({ ...start, audio: true })).rejects.toThrow(/audio/i);
	await expect(call({ ...start, max_seconds: 601 })).rejects.toThrow();
	await expect(call({ ...start, path: `${path}.txt` })).rejects.toThrow(".mov");
	await expect(call({ ...start, window_id: 99 })).rejects.toThrow("app-not-approved");
	writeFileSync(path, "existing");
	await expect(call(start)).rejects.toThrow(/exist/i);
	fake.status = () => stopped;
	await expect(call({ ...start, path: `${path}.mov` })).rejects.toThrow(/stopped/i);
	expect(readFileSync(path, "utf8")).toBe("existing");
	expect(captures).toEqual([]);
});

test("a host without ffmpeg produces a self-contained JPEG movie and leaves no scratch files", async () => {
	const { call, start, directory, captures } = await connect();
	const original = process.env["PATH"];
	try {
		process.env["PATH"] = directory;
		const { recording_id } = await call(start);
		const movie = await call({ op: "stop", recording_id });
		expect(movie).toMatchObject({ has_audio: false, width: 64, height: 48, duration_s: 0.2 });
		const data = readFileSync(start.path);
		expect(data.includes(frame().data)).toBe(true);
		expect(data.includes(Buffer.from("moov"))).toBe(true);
	} finally {
		if (original === undefined) Reflect.deleteProperty(process.env, "PATH");
		else process.env["PATH"] = original;
	}
	expect(captures.length).toBeGreaterThan(0);
	expect(readdirSync(directory)).toEqual(["test video.mov"]);
});

test("a truncated JPEG cannot be published as a movie", async () => {
	const { fake, call, start, directory } = await connect();
	fake.capture = async () => ({ ...frame(), data: frame().data.subarray(0, -2) });
	await expect(call(start)).rejects.toThrow(/JPEG/);
	expect(readdirSync(directory)).toEqual([]);
});

video("records only the resolved HWND; repeated stops return the same decodable movie", async () => {
	const { call, start, captures, path } = await connect();
	const first = await call(start);
	const recording_id = first["recording_id"];
	expect(first).toMatchObject({ window_id: 71, pid: 42, path, audio: false, width: 64, height: 48, max_seconds: 60 });
	expect(await call({ op: "list" })).toMatchObject({ recordings: [{ recording_id, state: "recording" }] });
	await expect(call({ ...start, path: `${path}.mov` })).rejects.toThrow(/already/i);
	// The first capture primes the recorder; the third request follows the second frame write.
	const deadline = performance.now() + 2000;
	while (captures.length < 3 && performance.now() < deadline) await delay(10);
	expect(captures.length).toBeGreaterThanOrEqual(3);
	const stop = { op: "stop", recording_id };
	const result = await call(stop);
	expect(await call(stop)).toEqual(result);
	expect(result).toMatchObject({ path, bytes: statSync(path).size, has_audio: false, stopped_by: "request" });
	for (const request of captures) expect(request).toEqual({ pid: 42, windowId: 71, format: "jpeg" });
	const output = ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"];
	const raw = execFileSync(ffmpeg ?? "ffmpeg", ["-v", "error", "-i", path, ...output]);
	expect(raw.length).toBeGreaterThan(64 * 48 * 3);
	expect(raw.length).toBe(Math.round(Number(result["duration_s"]) * 5) * 64 * 48 * 3);
	expect(raw[2]).toBeGreaterThan(240);
});

test("a destination that appears during recording is never replaced", async () => {
	const { call, start, path, directory } = await connect();
	const { recording_id } = await call(start);
	writeFileSync(path, "someone else");
	await expect(call({ op: "stop", recording_id })).rejects.toThrow(/exist/i);
	expect(readFileSync(path, "utf8")).toBe("someone else");
	expect(readdirSync(directory)).toEqual(["test video.mov"]);
});

test("capture failure removes partial output and releases the HWND", async () => {
	const { fake, call, start, directory, waitForState } = await connect();
	fake.capture = async () => {
		throw new Error("window disappeared");
	};
	await expect(call(start)).rejects.toThrow("window disappeared");
	expect(readdirSync(directory)).toEqual([]);
	fake.capture = async () => frame();
	const { recording_id } = await call(start);
	fake.status = () => stopped;
	await waitForState("finished", recording_id);
	expect(await call({ op: "stop", recording_id })).toMatchObject({ stopped_by: "user-stopped" });
});

test("max_seconds and disposal finish even when a subsequent driver call never resolves", async () => {
	const { call, fake, start, dispose, path, waitForState } = await connect();
	const { recording_id } = await call({ ...start, max_seconds: 1 });
	fake.capture = () => new Promise(() => {});
	await waitForState("finished", recording_id);
	expect(await call({ op: "stop", recording_id })).toMatchObject({ stopped_by: "max_seconds" });
	fake.capture = async () => frame();
	const next = await call({ ...start, path: `${path}.mov` });
	await dispose();
	expect(await call({ op: "stop", recording_id: next["recording_id"] })).toMatchObject({ stopped_by: "exit" });
});

test("shutdown interrupts a hung first frame and prevents a new capture", async () => {
	const { fake, call, start, directory, dispose } = await connect();
	let notify = () => {};
	const pending = new Promise<void>((resolve) => {
		notify = resolve;
	});
	fake.capture = () => {
		notify();
		return new Promise(() => {});
	};
	const first = call(start).catch((error: unknown) => error);
	await Promise.race([pending, first]);
	await dispose();
	expect(await first).toBeInstanceOf(Error);
	expect(fake.captures).toHaveLength(1);
	await expect(call(start)).rejects.toThrow(/closed/);
	expect(readdirSync(directory)).toEqual([]);
});
