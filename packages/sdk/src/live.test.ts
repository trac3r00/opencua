import { describe, expect, it } from "bun:test";
import type {
	AXTreeElement,
	AppInfo,
	AppState,
	AppStateOptions,
	ComputerInterface,
	ScreenshotResult,
	ScreenshotViewport,
	StopStatus,
} from "@opencua/core";
import {
	type AppSession,
	type LiveClock,
	type LiveFrame,
	LiveStream,
	type LiveStreamDeps,
	Observation,
	type RealtimeVideoInput,
	SdkError,
	SharedFrameReader,
	createOpenCUA,
	forwardLiveVideo,
	forwardSharedFrames,
	toRealtimeVideoInput,
} from "./index.js";

const PID = 4242;
const WINDOW = 77;
const APPS: AppInfo[] = [{ name: "Preview", bundleId: "com.apple.Preview", pid: PID, isRunning: true }];

type LogEntry =
	| { readonly kind: "observe"; readonly options: AppStateOptions | undefined }
	| { readonly kind: "input"; readonly method: string }
	| { readonly kind: "send-start"; readonly data: string }
	| { readonly kind: "send-end"; readonly data: string };

function element(id: number, role: string, label: string, value: string | null = null): AXTreeElement {
	return { id, role, label, value, frame: { x: id * 10, y: 0, width: 10, height: 10 }, actions: [], children: [] };
}

function frameImage(index: number): string {
	return Buffer.from(`jpeg-frame-${index}`).toString("base64");
}

function state(index: number, overrides: Partial<AppState> = {}, bound = true): AppState {
	return {
		app: "Preview",
		bundleId: "com.apple.Preview",
		pid: PID,
		frontmost: false,
		axAvailable: true,
		elements: [element(0, "AXWindow", "Doc"), element(1, "AXTextField", "Page", String(index))],
		screenshotBase64: frameImage(index),
		screenshotMimeType: "image/jpeg",
		screenshotWidth: 640,
		screenshotHeight: 480,
		display: { width: 1440, height: 900, scaleFactor: 2 },
		observationKey: `k${index}`,
		...(bound ? { windowId: WINDOW } : {}),
		windowTitle: `Doc ${index}`,
		...overrides,
	};
}

function refuse(log: LogEntry[], method: string): never {
	log.push({ kind: "input", method });
	throw new Error(`${method} must not run while streaming`);
}

/** Answers each read with the next scripted state; an unscripted read fails the test. Input is recorded and refused. */
class ScriptedComputer implements ComputerInterface {
	readonly capabilities = {
		supportsScreenshot: true,
		supportsInput: true,
		supportsAccessibility: true,
		supportsClipboard: false,
	};
	readonly delivery = "background" as const;
	readonly log: LogEntry[];
	private readonly states: AppState[];
	onObserve: (() => void) | undefined;

	constructor(states: readonly AppState[], log: LogEntry[] = []) {
		this.states = [...states];
		this.log = log;
	}

	get observations(): readonly (AppStateOptions | undefined)[] {
		return this.log.flatMap((entry) => (entry.kind === "observe" ? [entry.options] : []));
	}

	async getAppState(targetPid?: number, options?: AppStateOptions): Promise<AppState> {
		this.log.push({ kind: "observe", options });
		this.onObserve?.();
		const next = this.states.shift();
		if (next === undefined || targetPid !== PID) {
			throw new Error(`unscripted read of pid ${String(targetPid)}`);
		}
		return next;
	}

	assertObservationCurrent(): void {}
	async listApps(): Promise<AppInfo[]> {
		return APPS;
	}
	async getScreenshotViewport(): Promise<ScreenshotViewport | undefined> {
		return undefined;
	}
	async screenshot(): Promise<ScreenshotResult> {
		return refuse(this.log, "screenshot");
	}
	setTarget(): void {}
	async move(): Promise<void> {
		refuse(this.log, "move");
	}
	async click(): Promise<void> {
		refuse(this.log, "click");
	}
	async rightClick(): Promise<void> {
		refuse(this.log, "rightClick");
	}
	async middleClick(): Promise<void> {
		refuse(this.log, "middleClick");
	}
	async doubleClick(): Promise<void> {
		refuse(this.log, "doubleClick");
	}
	async type(): Promise<void> {
		refuse(this.log, "type");
	}
	async key(): Promise<void> {
		refuse(this.log, "key");
	}
	async scroll(): Promise<void> {
		refuse(this.log, "scroll");
	}
	async drag(): Promise<void> {
		refuse(this.log, "drag");
	}
	async getCursorPosition(): Promise<{ x: number; y: number }> {
		return { x: 0, y: 0 };
	}
	async getScreenSize(): Promise<{ width: number; height: number }> {
		return { width: 1440, height: 900 };
	}
	async setValue(): Promise<void> {
		refuse(this.log, "setValue");
	}
	async selectText(): Promise<{ readonly verified: boolean }> {
		return refuse(this.log, "selectText");
	}
	async performAction(): Promise<void> {
		refuse(this.log, "performAction");
	}
	async pressAtPosition(): Promise<boolean> {
		return refuse(this.log, "pressAtPosition");
	}
	async typeIntoFocused(): Promise<boolean> {
		return refuse(this.log, "typeIntoFocused");
	}
	async close(): Promise<void> {}
}

async function sessionOver(
	computer: ScriptedComputer,
	options?: { readonly windowId?: number; readonly stopped?: () => boolean },
): Promise<AppSession> {
	const stopped = options?.stopped;
	const client = createOpenCUA({
		computer,
		...(stopped === undefined
			? {}
			: {
					stopSwitch: {
						status: (): StopStatus =>
							stopped()
								? {
										stopped: true,
										stoppedAt: "2026-12-15T00:00:00.000Z",
										reason: "person pressed stop",
										source: "cli",
									}
								: { stopped: false },
					},
				}),
	});
	return await client.app(PID, options?.windowId === undefined ? undefined : { windowId: options.windowId });
}

async function collect(stream: AsyncIterable<LiveFrame>): Promise<LiveFrame[]> {
	const frames: LiveFrame[] = [];
	for await (const frame of stream) frames.push(frame);
	return frames;
}

async function expectSdkError(promise: Promise<unknown>, code: SdkError["code"]): Promise<SdkError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(SdkError);
		expect((error as SdkError).code).toBe(code);
		return error as SdkError;
	}
	throw new Error(`expected SdkError ${code}`);
}

/** Virtual time: a wait moves the clock forward by exactly what was asked, so cadence is deterministic. */
class FakeClock implements LiveClock {
	time = 0;
	readonly waits: number[] = [];
	now(): number {
		return this.time;
	}
	async wait(ms: number): Promise<void> {
		this.waits.push(ms);
		this.time += ms;
	}
}

describe("AppSession.live #given a bound window #when frames are pulled #then each is a guarded observation", () => {
	it("observes nothing until iterated, then yields bound frames with images, AX diffs and timing", async () => {
		const added = state(2, {
			elements: [...state(2).elements, element(2, "AXButton", "Next")],
		});
		const computer = new ScriptedComputer([state(0), state(1), added]);
		const session = await sessionOver(computer);

		const stream = session.live({ intervalMs: 0, maxFrames: 3 });
		expect(computer.log).toEqual([]);

		const frames = await collect(stream);
		expect(stream.endReason).toBe("frames");
		expect(frames.map((frame) => frame.sequence)).toEqual([0, 1, 2]);

		// The first read finds the window; every later read is bound to it, full tree, with an image.
		expect(computer.observations[0]?.windowId).toBeUndefined();
		for (const options of computer.observations) {
			expect(options?.includeScreenshot).toBe(true);
			expect(options?.diffOnly).toBe(false);
			expect(options?.appOnly).toBe(false);
			expect(options?.probe).toBe(false);
		}
		expect(computer.observations.slice(1).map((options) => options?.windowId)).toEqual([WINDOW, WINDOW]);

		expect(frames.map((frame) => frame.windowId)).toEqual([WINDOW, WINDOW, WINDOW]);
		expect(frames.map((frame) => frame.windowTitle)).toEqual(["Doc 0", "Doc 1", "Doc 2"]);
		expect(frames.map((frame) => frame.image?.data.toString())).toEqual([
			"jpeg-frame-0",
			"jpeg-frame-1",
			"jpeg-frame-2",
		]);
		expect(frames[0]?.image?.mimeType).toBe("image/jpeg");
		expect(frames[0]?.image?.width).toBe(640);

		expect(frames[0]?.changes).toBeUndefined();
		expect(frames[1]?.changes?.summary).toEqual({ added: 0, removed: 0, changed: 1 });
		expect(frames[1]?.changes?.changes.changed[0]?.after.value).toBe("1");
		expect(frames[2]?.changes?.summary).toEqual({ added: 1, removed: 0, changed: 1 });
		expect(frames[2]?.changes?.changes.added[0]?.label).toBe("Next");

		for (const frame of frames) {
			expect(Number.isFinite(frame.capturedAt)).toBe(true);
			expect(frame.captureMs).toBeGreaterThanOrEqual(0);
			expect(frame.skippedTicks).toBe(0);
		}
		expect(frames.map((frame) => frame.elapsedMs)).toEqual(
			[...frames.map((frame) => frame.elapsedMs)].sort((a, b) => a - b),
		);

		// Pull-based: the newest frame is the session's actionable observation.
		expect(session.state).toBe(frames[2]?.observation);
		expect(computer.log.filter((entry) => entry.kind === "input")).toEqual([]);
	});

	it("stays on the session's pinned window and fails when the driver answers with another window", async () => {
		const computer = new ScriptedComputer([state(0), state(1, { windowId: 78, windowTitle: "Other" })]);
		const session = await sessionOver(computer, { windowId: WINDOW });
		const stream = session.live({ intervalMs: 0, maxFrames: 5 });
		const iterator = stream[Symbol.asyncIterator]();

		const first = await iterator.next();
		expect(first.done).toBe(false);
		expect(computer.observations[0]?.windowId).toBe(WINDOW);

		await expectSdkError(iterator.next(), "OBSERVATION_REQUIRED");
		expect(stream.endReason).toBe("error");
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(computer.observations).toHaveLength(2);
	});

	it("fails when the window's app identity changes or the read is not bound to a window", async () => {
		const swapped = new ScriptedComputer([state(0), state(1, { bundleId: "com.example.Impostor" })]);
		const swappedStream = (await sessionOver(swapped)).live({ intervalMs: 0, maxFrames: 5 });
		const swappedIterator = swappedStream[Symbol.asyncIterator]();
		await swappedIterator.next();
		await expectSdkError(swappedIterator.next(), "OBSERVATION_REQUIRED");

		const windowless = new ScriptedComputer([state(0, { windowless: true }, false)]);
		const windowlessStream = (await sessionOver(windowless)).live({ intervalMs: 0, maxFrames: 5 });
		await expectSdkError(collect(windowlessStream), "OBSERVATION_REQUIRED");
		expect(windowlessStream.endReason).toBe("error");

		const unbound = new ScriptedComputer([
			state(0, { appOnly: true, unboundWindow: { windowId: 9, title: "Mine" } }, false),
		]);
		await expectSdkError(collect((await sessionOver(unbound)).live({ intervalMs: 0 })), "OBSERVATION_REQUIRED");
	});

	it("ends on stop(), break, abort and the person's stop switch without another read", async () => {
		const stopComputer = new ScriptedComputer([state(0), state(1)]);
		const stopStream = (await sessionOver(stopComputer)).live({ intervalMs: 0 });
		const stopped: LiveFrame[] = [];
		for await (const frame of stopStream) {
			stopped.push(frame);
			stopStream.stop();
		}
		expect(stopped).toHaveLength(1);
		expect(stopStream.endReason).toBe("stopped");
		expect(stopComputer.observations).toHaveLength(1);

		const breakComputer = new ScriptedComputer([state(0), state(1)]);
		const breakStream = (await sessionOver(breakComputer)).live({ intervalMs: 0 });
		for await (const _frame of breakStream) break;
		expect(breakStream.endReason).toBe("stopped");
		expect(breakComputer.observations).toHaveLength(1);

		const abortComputer = new ScriptedComputer([state(0), state(1)]);
		const controller = new AbortController();
		const abortStream = (await sessionOver(abortComputer)).live({ intervalMs: 0, signal: controller.signal });
		let aborted = 0;
		for await (const _frame of abortStream) {
			aborted += 1;
			controller.abort();
		}
		expect(aborted).toBe(1);
		expect(abortStream.endReason).toBe("aborted");
		expect(abortComputer.observations).toHaveLength(1);

		// Aborting while a read is in flight discards that frame instead of delivering it.
		const midComputer = new ScriptedComputer([state(0)]);
		const midController = new AbortController();
		midComputer.onObserve = () => midController.abort();
		const midStream = (await sessionOver(midComputer)).live({ intervalMs: 0, signal: midController.signal });
		expect(await collect(midStream)).toEqual([]);
		expect(midStream.endReason).toBe("aborted");

		let personStopped = false;
		const switchComputer = new ScriptedComputer([state(0), state(1)]);
		const switchStream = (await sessionOver(switchComputer, { stopped: () => personStopped })).live({
			intervalMs: 0,
		});
		const switched: LiveFrame[] = [];
		for await (const frame of switchStream) {
			switched.push(frame);
			personStopped = true;
		}
		expect(switched).toHaveLength(1);
		expect(switchStream.endReason).toBe("user-stopped");
		expect(switchComputer.observations).toHaveLength(1);
	});

	it("allows one running stream per session and frees the session when it ends", async () => {
		const computer = new ScriptedComputer([state(0), state(1)]);
		const session = await sessionOver(computer);
		const first = session.live({ intervalMs: 0, maxFrames: 1 });
		const iterator = first[Symbol.asyncIterator]();
		expect((await iterator.next()).done).toBe(false);

		const second = session.live({ intervalMs: 0, maxFrames: 1 });
		await expectSdkError(collect(second), "STREAM_ACTIVE");
		expect(computer.observations).toHaveLength(1);

		expect((await iterator.next()).done).toBe(true);
		expect(first.endReason).toBe("frames");
		const third = await collect(session.live({ intervalMs: 0, maxFrames: 1 }));
		expect(third).toHaveLength(1);
		expect(() => first[Symbol.asyncIterator]()).toThrow(SdkError);
	});

	it("rejects unbounded or invalid cadence before reading anything", async () => {
		const computer = new ScriptedComputer([]);
		const session = await sessionOver(computer);
		const invalid = [
			{ intervalMs: -1 },
			{ intervalMs: 0, maxIntervalMs: 10 },
			{ intervalMs: 10, maxIntervalMs: 5 },
			{ maxIntervalMs: Number.NaN },
			{ maxIntervalMs: Number.POSITIVE_INFINITY },
			{ intervalMs: Number.MIN_VALUE, maxIntervalMs: 1 },
			{ intervalMs: 0.5, maxIntervalMs: Number.MAX_VALUE },
			{ intervalMs: Number.NaN },
			{ maxDurationMs: 0 },
			{ maxDurationMs: Number.POSITIVE_INFINITY },
			{ maxDurationMs: 3_600_001 },
			{ maxFrames: 0 },
			{ maxFrames: 1.5 },
		];
		for (const options of invalid) {
			let thrown: unknown;
			try {
				session.live(options);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(SdkError);
			expect((thrown as SdkError).code).toBe("INVALID_TARGET");
		}
		expect(computer.log).toEqual([]);
	});

	it.each(["1000", 1000n])("rejects a non-number maxIntervalMs from JavaScript: %s", async (maxIntervalMs) => {
		const computer = new ScriptedComputer([]);
		const session = await sessionOver(computer);
		expect(() => Reflect.apply(session.live, session, [{ maxIntervalMs }])).toThrow(SdkError);
		expect(computer.log).toEqual([]);
	});

	it("omits the image when asked and reports why a frame has none", async () => {
		const computer = new ScriptedComputer([
			state(0, { screenshotBase64: "" }),
			state(1, { screenshotBase64: "", screenshotUnavailable: "window-minimized" }),
		]);
		const frames = await collect((await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 2, images: false }));
		expect(computer.observations.map((options) => options?.includeScreenshot)).toEqual([false, false]);
		expect(frames.map((frame) => frame.image)).toEqual([undefined, undefined]);
		expect(frames[1]?.imageUnavailable).toBe("window-minimized");
	});
});

describe("LiveStream cadence #given a virtual clock #then ticks, skipped ticks and the duration bound are exact", () => {
	async function clocked(states: readonly AppState[], clock: FakeClock, maxDurationMs: number) {
		const computer = new ScriptedComputer(states);
		const session = await sessionOver(computer);
		const stream = new LiveStream(
			{
				observe: (options) => session.observe(options),
				assertNotStopped: () => {},
				pid: PID,
				claim: () => {},
				release: () => {},
				clock,
			},
			{ intervalMs: 1000, maxDurationMs },
		);
		return { computer, stream };
	}

	it("captures on each interval tick and ends at the duration bound", async () => {
		const clock = new FakeClock();
		const { computer, stream } = await clocked([state(0), state(1), state(2), state(3)], clock, 3500);
		const frames = await collect(stream);
		expect(frames.map((frame) => frame.elapsedMs)).toEqual([0, 1000, 2000, 3000]);
		expect(clock.waits).toEqual([1000, 1000, 1000]);
		expect(stream.endReason).toBe("duration");
		expect(computer.observations).toHaveLength(4);
	});

	it("skips the ticks a slow consumer missed instead of queueing stale frames", async () => {
		const clock = new FakeClock();
		const { computer, stream } = await clocked([state(0), state(1), state(2)], clock, 3500);
		const frames: LiveFrame[] = [];
		for await (const frame of stream) {
			frames.push(frame);
			if (frame.sequence === 0) clock.time += 2500;
		}
		expect(frames.map((frame) => [frame.elapsedMs, frame.skippedTicks])).toEqual([
			[0, 0],
			[2500, 1],
			[3000, 0],
		]);
		expect(stream.endReason).toBe("duration");
		expect(computer.observations).toHaveLength(3);
	});

	it("counts capture time against the next tick", async () => {
		const clock = new FakeClock();
		const { computer, stream } = await clocked([state(0), state(1)], clock, 1500);
		computer.onObserve = () => {
			clock.time += 300;
		};
		const frames = await collect(stream);
		expect(frames.map((frame) => [frame.elapsedMs, frame.captureMs])).toEqual([
			[300, 300],
			[1300, 300],
		]);
		expect(clock.waits).toEqual([700]);
	});

	it("drops a frame whose read returns after the duration bound", async () => {
		const clock = new FakeClock();
		const { computer, stream } = await clocked([state(0)], clock, 1000);
		computer.onObserve = () => {
			clock.time += 1200;
		};
		expect(await collect(stream)).toEqual([]);
		expect(stream.endReason).toBe("duration");
	});
});

describe("LiveStream lifecycle #given direct reads #then binding, release and ordering hold", () => {
	function direct(observe: LiveStreamDeps["observe"], windowId?: number): LiveStreamDeps {
		return {
			observe,
			assertNotStopped: () => {},
			pid: PID,
			...(windowId === undefined ? {} : { windowId }),
			claim: () => {},
			release: () => {},
		};
	}

	it("checks the first read against an explicit window and the session pid", async () => {
		for (const read of [state(0, { windowId: 78 }), state(0, { pid: 9 })]) {
			const stream = new LiveStream(
				direct(async () => new Observation(read), WINDOW),
				{ intervalMs: 0 },
			);
			await expectSdkError(collect(stream), "OBSERVATION_REQUIRED");
		}
	});

	it("releases the session as soon as stop() is called between pulls", async () => {
		const computer = new ScriptedComputer([state(0), state(1)]);
		const session = await sessionOver(computer);
		const first = session.live({ intervalMs: 0 });
		const iterator = first[Symbol.asyncIterator]();
		await iterator.next();
		first.stop();
		expect(first.endReason).toBe("stopped");
		expect(await collect(session.live({ intervalMs: 0, maxFrames: 1 }))).toHaveLength(1);
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(computer.observations).toHaveLength(2);
	});

	it("serializes overlapping next() calls so reads never overlap", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		let index = 0;
		const stream = new LiveStream(
			direct(async () => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise<void>((resolve) => setImmediate(resolve));
				inFlight -= 1;
				return new Observation(state(index++));
			}),
			{ intervalMs: 0, maxFrames: 2 },
		);
		const iterator = stream[Symbol.asyncIterator]();
		const results = await Promise.all([iterator.next(), iterator.next(), iterator.next()]);
		expect(results.map((result) => (result.done ? "done" : result.value.sequence))).toEqual([0, 1, "done"]);
		expect(maxInFlight).toBe(1);
		expect(stream.endReason).toBe("frames");
	});
});

/** A recording stand-in for a Gemini Live session: every call to it is logged, and it never touches a network. */
interface GeminiBlob {
	data?: string;
	mimeType?: string;
	displayName?: string;
}

class RecordingLiveSession {
	readonly sent: RealtimeVideoInput[] = [];
	readonly other: string[] = [];
	private readonly log: LogEntry[];
	private readonly asyncGap: boolean;
	failOn: number | undefined;

	constructor(log: LogEntry[], asyncGap = false) {
		this.log = log;
		this.asyncGap = asyncGap;
	}

	/** The same parameter shape as @google/genai's Session.sendRealtimeInput. */
	async sendRealtimeInput(params: {
		media?: GeminiBlob;
		audio?: GeminiBlob;
		video?: GeminiBlob;
		text?: string;
	}): Promise<void> {
		const { video, ...rest } = params;
		if (Object.keys(rest).length > 0) this.other.push(JSON.stringify(rest));
		const data = video?.data ?? "";
		this.log.push({ kind: "send-start", data });
		if (this.failOn === this.sent.length) throw new Error("socket closed");
		this.sent.push({ video: { data, mimeType: video?.mimeType ?? "" } });
		if (this.asyncGap) await new Promise<void>((resolve) => setImmediate(resolve));
		this.log.push({ kind: "send-end", data });
	}

	sendClientContent(): void {
		this.other.push("sendClientContent");
	}
}

describe("forwardLiveVideo #given a supplied video model session #then only explicit frames are sent", () => {
	it("sends each frame's own image bytes in the realtime video shape and nothing else", async () => {
		const log: LogEntry[] = [];
		const computer = new ScriptedComputer(
			[state(0), state(1, { screenshotBase64: "", screenshotUnavailable: "window-capture-failed" }), state(2)],
			log,
		);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 3 });
		const live = new RecordingLiveSession(log);

		const result = await forwardLiveVideo(stream, live);
		expect(result).toEqual({ framesSent: 2, framesWithoutImage: 1, endReason: "frames" });
		expect(live.sent).toEqual([
			{ video: { data: frameImage(0), mimeType: "image/jpeg" } },
			{ video: { data: frameImage(2), mimeType: "image/jpeg" } },
		]);
		expect(live.other).toEqual([]);
	});

	it("does not read the next frame until the session accepted the previous one", async () => {
		const log: LogEntry[] = [];
		const computer = new ScriptedComputer([state(0), state(1), state(2)], log);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 3 });
		await forwardLiveVideo(stream, new RecordingLiveSession(log, true));
		expect(log.map((entry) => entry.kind)).toEqual([
			"observe",
			"send-start",
			"send-end",
			"observe",
			"send-start",
			"send-end",
			"observe",
			"send-start",
			"send-end",
		]);
	});

	it("stops reading and frees the session when sending fails", async () => {
		const log: LogEntry[] = [];
		const computer = new ScriptedComputer([state(0), state(1), state(2)], log);
		const session = await sessionOver(computer);
		const stream = session.live({ intervalMs: 0 });
		const live = new RecordingLiveSession(log);
		live.failOn = 1;

		await expect(forwardLiveVideo(stream, live)).rejects.toThrow("socket closed");
		expect(stream.endReason).toBe("stopped");
		expect(computer.observations).toHaveLength(2);
		expect(await collect(session.live({ intervalMs: 0, maxFrames: 1 }))).toHaveLength(1);
	});

	it("converts a frame without an image to nothing", async () => {
		const computer = new ScriptedComputer([state(0, { screenshotBase64: "" })]);
		const [frame] = await collect((await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 1 }));
		expect(frame).toBeDefined();
		if (frame !== undefined) expect(toRealtimeVideoInput(frame)).toBeUndefined();
	});
});

/** A read that holds until the test lets it finish, and says when it started. */
function heldRead(): { started: Promise<void>; markStarted: () => void; finish: () => void; gate: Promise<void> } {
	let markStarted = () => {};
	let finish = () => {};
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { started, markStarted, finish, gate };
}

describe("LiveStream onlyOnChange #given unchanged reads #then they stay local and changed ones are yielded", () => {
	it("reports a title-only transition without waiting for another element or pixel change", async () => {
		const computer = new ScriptedComputer([state(0), state(0, { windowTitle: "Saved" }), state(2)]);
		const frames = await collect(
			(await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 2, onlyOnChange: true }),
		);
		expect(frames.map((frame) => frame.windowTitle)).toEqual(["Doc 0", "Saved"]);
		expect(computer.observations).toHaveLength(2);
	});

	it("lets an abort run between unchanged zero-interval reads and releases the session", async () => {
		const controller = new AbortController();
		const computer = new ScriptedComputer([state(0), state(0), state(2)]);
		const session = await sessionOver(computer);
		const stream = session.live({ intervalMs: 0, maxFrames: 2, onlyOnChange: true, signal: controller.signal });
		const timer = setTimeout(() => controller.abort(), 0);
		try {
			expect(await collect(stream)).toHaveLength(1);
			expect(stream.endReason).toBe("aborted");
			expect(computer.observations).toHaveLength(2);
			expect(await collect(session.live({ maxFrames: 1 }))).toHaveLength(1);
		} finally {
			clearTimeout(timer);
		}
	});

	it("yields frame 0, skips an unchanged read, then yields on an AX-only change and an image-only change", async () => {
		const computer = new ScriptedComputer([
			state(0),
			state(0, { observationKey: "k1" }),
			state(2, { screenshotBase64: frameImage(0) }),
			state(2, { screenshotBase64: frameImage(0), observationKey: "k3" }),
			state(2, { screenshotBase64: frameImage(4), observationKey: "k4" }),
		]);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 3, onlyOnChange: true });
		const frames = await collect(stream);

		expect(frames.map((frame) => frame.sequence)).toEqual([0, 1, 2]);
		expect(frames.map((frame) => frame.observation.observationKey)).toEqual(["k0", "k2", "k4"]);
		// The AX-only change is diffed against the last yielded frame, not the dropped read.
		expect(frames[1]?.changes?.summary).toEqual({ added: 0, removed: 0, changed: 1 });
		expect(frames[1]?.image?.data.toString()).toBe("jpeg-frame-0");
		expect(frames[2]?.changes?.summary).toEqual({ added: 0, removed: 0, changed: 0 });
		expect(frames[2]?.image?.data.toString()).toBe("jpeg-frame-4");
		expect(stream.endReason).toBe("frames");
		expect(computer.observations).toHaveLength(5);
	});

	it("yields every read by default, unchanged or not", async () => {
		const computer = new ScriptedComputer([state(0), state(0, { observationKey: "k1" })]);
		const frames = await collect((await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 2 }));
		expect(frames.map((frame) => frame.observation.observationKey)).toEqual(["k0", "k1"]);
	});

	it("keeps the tick cadence across dropped reads and still ends at the duration bound", async () => {
		const clock = new FakeClock();
		const computer = new ScriptedComputer([state(0), state(0, { observationKey: "k1" }), state(2), state(2)]);
		const session = await sessionOver(computer);
		const stream = new LiveStream(
			{
				observe: (options) => session.observe(options),
				assertNotStopped: () => {},
				pid: PID,
				claim: () => {},
				release: () => {},
				clock,
			},
			{ intervalMs: 1000, maxDurationMs: 3500, onlyOnChange: true },
		);
		const frames = await collect(stream);
		expect(frames.map((frame) => [frame.elapsedMs, frame.skippedTicks])).toEqual([
			[0, 0],
			[2000, 0],
		]);
		expect(clock.waits).toEqual([1000, 1000, 1000]);
		expect(stream.endReason).toBe("duration");
		expect(computer.observations).toHaveLength(4);
	});
});

describe("LiveStream stop() #given a read in flight #then its frame is never yielded or sent", () => {
	it("drops the in-flight read, starts no other and releases the session only after the read returns", async () => {
		const held = heldRead();
		let reads = 0;
		let releases = 0;
		const stream = new LiveStream(
			{
				observe: async () => {
					const index = reads++;
					if (index === 1) {
						held.markStarted();
						await held.gate;
					}
					return new Observation(state(index));
				},
				assertNotStopped: () => {},
				pid: PID,
				claim: () => {},
				release: () => {
					releases += 1;
				},
			},
			{ intervalMs: 0 },
		);
		const iterator = stream[Symbol.asyncIterator]();
		expect((await iterator.next()).done).toBe(false);

		const pending = iterator.next();
		await held.started;
		stream.stop();
		expect(releases).toBe(0);
		held.finish();

		expect(await pending).toEqual({ done: true, value: undefined });
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(stream.endReason).toBe("stopped");
		expect(reads).toBe(2);
		expect(releases).toBe(1);
	});

	it("sends nothing read after a slow consumer's stop()", async () => {
		const log: LogEntry[] = [];
		const computer = new ScriptedComputer([state(0), state(1), state(2)], log);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0 });
		computer.onObserve = () => {
			if (computer.observations.length === 2) stream.stop();
		};
		const live = new RecordingLiveSession(log, true);

		const result = await forwardLiveVideo(stream, live);
		expect(result).toEqual({ framesSent: 1, framesWithoutImage: 0, endReason: "stopped" });
		expect(live.sent).toEqual([{ video: { data: frameImage(0), mimeType: "image/jpeg" } }]);
		expect(computer.observations).toHaveLength(2);
	});
});

describe("forwardLiveVideo consent #given consent is refused #then nothing is read or sent", () => {
	for (const [name, consent] of [
		["false", false],
		["() => false", () => false],
		["async () => false", async () => false],
	] as const) {
		it(`rejects with SdkError and stops the stream for consent ${name}`, async () => {
			const log: LogEntry[] = [];
			const computer = new ScriptedComputer([state(0), state(1)], log);
			const session = await sessionOver(computer);
			const stream = session.live({ intervalMs: 0 });
			const live = new RecordingLiveSession(log);

			await expectSdkError(forwardLiveVideo(stream, live, { consent }), "ABORTED");
			expect(live.sent).toEqual([]);
			expect(computer.observations).toHaveLength(0);
			expect(stream.endReason).toBe("stopped");
			expect(await collect(session.live({ intervalMs: 0, maxFrames: 1 }))).toHaveLength(1);
		});
	}

	it("stops before the next send when consent is revoked mid-stream", async () => {
		const log: LogEntry[] = [];
		const computer = new ScriptedComputer([state(0), state(1), state(2)], log);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0 });
		const live = new RecordingLiveSession(log);
		const answers = [true, true, false];

		const error = await expectSdkError(
			forwardLiveVideo(stream, live, { consent: () => answers.shift() ?? false }),
			"ABORTED",
		);
		expect(error.detail).toBe("consent refused after 1 frame(s) sent");
		expect(live.sent).toEqual([{ video: { data: frameImage(0), mimeType: "image/jpeg" } }]);
		expect(computer.observations).toHaveLength(2);
		expect(stream.endReason).toBe("stopped");
	});

	it("forwards as before when consent is given", async () => {
		const computer = new ScriptedComputer([state(0), state(1)]);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 2 });
		const live = new RecordingLiveSession([]);
		const result = await forwardLiveVideo(stream, live, { consent: async () => true });
		expect(result).toEqual({ framesSent: 2, framesWithoutImage: 0, endReason: "frames" });
	});
});

const SECURITY_PROMPT: NonNullable<AppState["systemPrompts"]> = [
	{
		windowId: 900,
		ownerPid: 88,
		owner: "SecurityAgent",
		title: "",
		kind: "authentication",
		bounds: { x: 0, y: 0, width: 400, height: 200 },
	},
];

function sheet(id: number, children: number[] = []): AXTreeElement {
	return { ...element(id, "AXSheet", `Sheet ${id}`), children };
}

function overlay(elementId: number, role: string): NonNullable<AppState["overlays"]>[number] {
	return { elementId, role, title: null, frame: { x: 0, y: 0, width: 10, height: 10 } };
}

/** Let one capture tick run, then give all continuations of that read a turn. */
class TickClock implements LiveClock {
	private time = 0;
	private resume: (() => void) | undefined;

	now(): number {
		return this.time;
	}

	wait(ms: number, signal: AbortSignal): Promise<void> {
		if (this.resume) throw new Error("overlapping waits");
		return new Promise((resolve) => {
			const done = () => {
				this.resume = undefined;
				signal.removeEventListener("abort", done);
				resolve();
			};
			this.resume = () => {
				this.time += ms;
				done();
			};
			signal.addEventListener("abort", done, { once: true });
		});
	}

	async tick(): Promise<void> {
		if (!this.resume) throw new Error("no capture scheduled");
		this.resume();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

describe("LiveStream latest delivery", () => {
	function latest(states: AppState[], options: Parameters<AppSession["live"]>[0] = {}) {
		const clock = new TickClock();
		const computer = new ScriptedComputer(states);
		let releases = 0;
		let stopped = false;
		const stream = new LiveStream(
			{
				clock,
				pid: PID,
				observe: async (read) => new Observation(await computer.getAppState(PID, read)),
				assertNotStopped: () => {
					if (stopped) throw new SdkError("stopped", { code: "USER_STOPPED" });
				},
				claim: () => {},
				release: () => {
					releases++;
				},
			},
			{ delivery: "latest", intervalMs: 10, ...options },
		);
		return {
			clock,
			computer,
			stream,
			releases: () => releases,
			userStop: () => {
				stopped = true;
			},
		};
	}

	it("backs off on repeated reads, delivers a handoff and resumes fast despite a slow consumer", async () => {
		const { clock, stream, computer } = latest(
			[state(0), state(1), state(1), state(1), state(1), state(1, { systemPrompts: SECURITY_PROMPT }), state(2)],
			{ maxIntervalMs: 40, onlyOnChange: true },
		);
		const reads: number[] = [];
		computer.onObserve = () => reads.push(clock.now());
		const iterator = stream[Symbol.asyncIterator]();
		try {
			await iterator.next();
			for (let tick = 0; tick < 5; tick++) await clock.tick();
			expect((await iterator.next()).value?.handoffReason).toBe("system_prompt");
			await clock.tick();
			expect((await iterator.next()).value?.needsHandoff).toBe(false);
			expect(reads).toEqual([0, 10, 20, 40, 80, 120, 130]);
		} finally {
			await iterator.return?.();
		}
	});

	it("reconstructs the latest frame from the last shared delivery after a worker stalls", async () => {
		const { clock, stream } = latest([state(0), state(1), state(2)], { maxFrames: 2 });
		const reader = new SharedFrameReader();
		const sent: string[] = [];
		try {
			const result = await forwardSharedFrames(
				stream,
				async (frame) => {
					const image = reader.read(frame);
					if (!image) throw new Error("Published frame expired before acknowledgement");
					sent.push(Buffer.from(image.data).toString("base64"));
					if (frame.sequence === 0) {
						await clock.tick();
						await clock.tick();
					}
				},
				{ consent: true },
			);
			expect(result.endReason).toBe("frames");
			expect(sent).toEqual([frameImage(0), frameImage(2)]);
		} finally {
			reader.reset();
		}
	});

	it("probes while a send is blocked, then sends only the newest change without overlapping sends", async () => {
		const { clock, computer, stream } = latest([state(0), state(1), state(2), state(3)], {
			onlyOnChange: true,
			maxFrames: 2,
		});
		const send = heldRead();
		const sent: string[] = [];
		expect(computer.log).toEqual([]);
		const forwarding = forwardLiveVideo(stream, {
			async sendRealtimeInput({ video }) {
				sent.push(video.data);
				send.markStarted();
				await send.gate;
			},
		});
		await send.started;
		for (let i = 0; i < 3; i++) await clock.tick();
		expect(sent).toEqual([frameImage(0)]);
		expect(computer.observations.map((read) => read?.probe)).toEqual([true, true, true, true]);
		expect(computer.observations.slice(1).map((read) => read?.windowId)).toEqual([WINDOW, WINDOW, WINDOW]);
		send.finish();
		expect(await forwarding).toMatchObject({ endReason: "frames", framesSent: 2 });
		expect(sent).toEqual([frameImage(0), frameImage(3)]);
	});

	it("drops a reverted change and diffs the newest snapshot against the last delivery, without a token", async () => {
		const { clock, stream } = latest([state(0), state(1), state(0), state(3), state(4)], { onlyOnChange: true });
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		expect(first.value?.observation.observationKey).toBeUndefined();
		await clock.tick();
		await clock.tick();
		const next = iterator.next();
		await clock.tick();
		const changed = await next;
		expect(changed.value?.windowTitle).toBe("Doc 3");
		expect(changed.value?.sequence).toBe(1);
		expect(changed.value?.changes?.changes.changed[0]?.before.value).toBe("0");
		await clock.tick();
		expect((await iterator.next()).value?.changes?.changes.changed[0]?.before.value).toBe("3");
		await iterator.return?.();
	});

	it("holds a transient handoff for the consumer even without stream-level stopOnHandoff", async () => {
		for (const stopOnHandoff of [false, true]) {
			const { clock, computer, stream } = latest(
				[state(0), state(1), state(1, { systemPrompts: SECURITY_PROMPT }), state(3)],
				{ stopOnHandoff },
			);
			const iterator = stream[Symbol.asyncIterator]();
			await iterator.next();
			await clock.tick();
			await clock.tick();
			expect((await iterator.next()).value?.handoffReason).toBe("system_prompt");
			expect(computer.observations).toHaveLength(3);
			if (stopOnHandoff) {
				expect(stream.endReason).toBe("handoff");
			} else {
				await clock.tick();
				expect((await iterator.next()).value?.windowTitle).toBe("Doc 3");
				stream.stop();
			}
		}
	});

	it("discards buffered images on stop, abort, user stop or expiry and releases once", async () => {
		for (const reason of ["stopped", "aborted", "user-stopped", "duration"] as const) {
			const controller = new AbortController();
			const { clock, stream, releases, userStop } = latest([state(0), state(1)], {
				signal: controller.signal,
				maxDurationMs: 20,
			});
			const iterator = stream[Symbol.asyncIterator]();
			await iterator.next();
			await clock.tick();
			if (reason === "stopped") stream.stop();
			if (reason === "aborted") controller.abort();
			if (reason === "user-stopped") userStop();
			if (reason === "duration") await clock.tick();
			expect((await iterator.next()).done).toBe(true);
			expect(stream.endReason).toBe(reason);
			expect(releases()).toBe(1);
		}
	});

	it("rejects the next pull once if a background read loses the window", async () => {
		const { clock, stream, releases } = latest([state(0), state(1), state(2, { windowId: WINDOW + 1 })]);
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		await clock.tick();
		await clock.tick();
		expect(releases()).toBe(1);
		await expectSdkError(iterator.next(), "OBSERVATION_REQUIRED");
		expect(stream.endReason).toBe("error");
		expect((await iterator.next()).done).toBe(true);
	});

	it("waits for a stopped background read before next reports the stream is done", async () => {
		const held = heldRead();
		let released = false;
		let reads = 0;
		const stream = new LiveStream(
			{
				pid: PID,
				claim() {},
				release() {
					released = true;
				},
				assertNotStopped() {},
				async observe() {
					if (++reads === 2) {
						held.markStarted();
						await held.gate;
					}
					return new Observation(state(0));
				},
			},
			{ delivery: "latest", intervalMs: 0 },
		);
		const iterator = stream[Symbol.asyncIterator]();
		await iterator.next();
		await held.started;
		stream.stop();
		const closing = iterator.next().then(({ done }) => ({ done, released }));
		await new Promise<void>((resolve) => setImmediate(resolve));
		held.finish();
		expect(await closing).toEqual({ done: true, released: true });
	});

	it("drains a background probe on loop exit before the session can refresh an action token", async () => {
		const held = heldRead();
		class SlowComputer extends ScriptedComputer {
			override async getAppState(pid?: number, options?: AppStateOptions): Promise<AppState> {
				const read = await super.getAppState(pid, options);
				if (this.observations.length === 2) {
					held.markStarted();
					await held.gate;
				}
				return read;
			}
		}
		const computer = new SlowComputer([state(0), state(1), state(2)]);
		const session = await sessionOver(computer);
		const stream = session.live({ delivery: "latest", intervalMs: 0 });
		const iterator = stream[Symbol.asyncIterator]();
		expect((await iterator.next()).value?.observation.observationKey).toBeUndefined();
		await held.started;
		const closing = iterator.return?.();
		try {
			await expectSdkError(collect(session.live({ maxFrames: 1 })), "STREAM_ACTIVE");
		} finally {
			held.finish();
		}
		await closing;
		expect(stream.endReason).toBe("stopped");
		expect((await iterator.next()).done).toBe(true);
		const [fresh] = await collect(session.live({ maxFrames: 1 }));
		expect(fresh?.observation.observationKey).toBe("k2");
		expect(session.state).toBe(fresh?.observation);
		expect(computer.observations.map((read) => read?.probe)).toEqual([true, true, false]);
	});
});

describe("LiveFrame handoff #given a system prompt or a nested sheet #then the frame needs the person", () => {
	const window = (children: number[]): AXTreeElement => ({ ...element(0, "AXWindow", "Doc"), children });

	it("flags system prompts and stacked sheets, and not a single sheet over the window", async () => {
		const cases: readonly [AppState, LiveFrame["handoffReason"]][] = [
			[state(0), undefined],
			[state(0, { elements: [window([1]), sheet(1)], overlays: [overlay(1, "AXSheet")] }), undefined],
			[state(0, { systemPrompts: SECURITY_PROMPT }), "system_prompt"],
			[
				state(0, {
					elements: [window([1]), sheet(1, [2]), sheet(2)],
					overlays: [overlay(1, "AXSheet"), overlay(2, "AXSheet")],
				}),
				"nested_sheet",
			],
			[state(0, { elements: [window([1]), sheet(1, [2]), sheet(2)] }), "nested_sheet"],
			[
				state(0, {
					elements: [window([1]), sheet(1)],
					overlays: [overlay(1, "AXSheet")],
					focusedDialog: { windowId: WINDOW, role: "AXDialog" },
				}),
				"nested_sheet",
			],
			[
				state(0, {
					elements: [window([1]), sheet(1, [2]), sheet(2)],
					overlays: [overlay(1, "AXSheet"), overlay(2, "AXSheet")],
					systemPrompts: SECURITY_PROMPT,
				}),
				"system_prompt",
			],
		];
		for (const [read, reason] of cases) {
			const [frame] = await collect(
				(await sessionOver(new ScriptedComputer([read]))).live({ intervalMs: 0, maxFrames: 1 }),
			);
			expect(frame?.needsHandoff).toBe(reason !== undefined);
			expect(frame?.handoffReason).toBe(reason);
		}
	});

	it("with stopOnHandoff, yields the handoff frame and ends with endReason handoff before another read", async () => {
		const computer = new ScriptedComputer([state(0), state(1, { systemPrompts: SECURITY_PROMPT }), state(2)]);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0, stopOnHandoff: true });
		const frames = await collect(stream);
		expect(frames.map((frame) => [frame.needsHandoff, frame.handoffReason])).toEqual([
			[false, undefined],
			[true, "system_prompt"],
		]);
		expect(stream.endReason).toBe("handoff");
		expect(computer.observations).toHaveLength(2);
	});

	it("yields a handoff frame under onlyOnChange even when the window itself did not change", async () => {
		const computer = new ScriptedComputer([state(0), state(0, { systemPrompts: SECURITY_PROMPT })]);
		const frames = await collect(
			(await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 2, onlyOnChange: true }),
		);
		expect(frames.map((frame) => frame.handoffReason)).toEqual([undefined, "system_prompt"]);
	});

	it("does not forward a captured frame if the person stops during the consent check", async () => {
		const computer = new ScriptedComputer([state(0), state(1)]);
		let stopped = false;
		const session = await sessionOver(computer, { stopped: () => stopped });
		const live = new RecordingLiveSession([]);
		const result = await forwardLiveVideo(session.live({ intervalMs: 0 }), live, {
			consent: async () => {
				stopped = computer.observations.length > 0;
				return true;
			},
		});
		expect(result).toMatchObject({ endReason: "user-stopped", framesSent: 0 });
		expect(live.sent).toEqual([]);
		stopped = false;
		expect(await collect(session.live({ maxFrames: 1 }))).toHaveLength(1);
	});

	it("forwardLiveVideo halts at the handoff frame without sending it", async () => {
		const nested = state(1, {
			elements: [window([1]), sheet(1, [2]), sheet(2)],
			overlays: [overlay(1, "AXSheet"), overlay(2, "AXSheet")],
		});
		const log: LogEntry[] = [];
		const computer = new ScriptedComputer([state(0), nested, state(2)], log);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0 });
		const live = new RecordingLiveSession(log);

		const result = await forwardLiveVideo(stream, live);
		expect(result).toEqual({
			framesSent: 1,
			framesWithoutImage: 0,
			endReason: "handoff",
			handoffReason: "nested_sheet",
		});
		expect(live.sent).toEqual([{ video: { data: frameImage(0), mimeType: "image/jpeg" } }]);
		expect(stream.endReason).toBe("stopped");
		expect(computer.observations).toHaveLength(2);
	});

	it("forwardLiveVideo sends handoff frames only when stopOnHandoff is false", async () => {
		const computer = new ScriptedComputer([state(0), state(1, { systemPrompts: SECURITY_PROMPT })]);
		const stream = (await sessionOver(computer)).live({ intervalMs: 0, maxFrames: 2 });
		const live = new RecordingLiveSession([]);
		const result = await forwardLiveVideo(stream, live, { stopOnHandoff: false });
		expect(result).toEqual({ framesSent: 2, framesWithoutImage: 0, endReason: "frames" });
	});
});
