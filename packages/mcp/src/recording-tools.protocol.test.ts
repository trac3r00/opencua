import { afterEach, describe, expect, it } from "bun:test";
import type { FinishedWindowRecording, StopStatus, WindowRecordingInfo, WindowRecordingRequest } from "@opencua/core";
import { createHarness, jsonPayload, jsonText } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

class FakeRecorder {
	readonly starts: WindowRecordingRequest[] = [];
	readonly stops: string[] = [];

	async start(request: WindowRecordingRequest): Promise<WindowRecordingInfo> {
		this.starts.push(request);
		return this.info(request);
	}

	async stop(recordingId: string): Promise<FinishedWindowRecording> {
		this.stops.push(recordingId);
		return {
			recordingId,
			path: "/recordings/finder-71.mov",
			windowId: 71,
			durationSeconds: 3.02,
			bytes: 51_200,
			width: 1000,
			height: 800,
			hasAudio: true,
			audioPeak: 0.25,
			stoppedBy: "request",
		};
	}

	list(): readonly WindowRecordingInfo[] {
		return this.starts.map((request) => this.info(request));
	}

	private info(request: WindowRecordingRequest): WindowRecordingInfo {
		return {
			recordingId: "rec-1",
			path: request.path ?? "/recordings/finder-71.mov",
			windowId: request.windowId,
			...(request.pid === undefined ? {} : { pid: request.pid }),
			...(request.app === undefined ? {} : { app: request.app }),
			audio: request.audio === true,
			maxSeconds: request.maxSeconds ?? 60,
			startedAt: "2026-12-04T06:00:00.000Z",
			width: 1000,
			height: 800,
			state: "recording",
			elapsedSeconds: 0,
		};
	}
}

async function start(status: () => StopStatus = () => ({ stopped: false })) {
	const recorder = new FakeRecorder();
	const computer = Object.assign(new FakeGuardedComputer(), { windowRecorder: recorder });
	computer.stateExtras = { windowId: 71 };
	const harness = await createHarness(computer, undefined, undefined, {
		stopSwitch: { status },
		serverOptions: { toolset: "full" },
	});
	closeHarness = harness.close;
	return { harness, recorder, computer };
}

describe("record_window #given the full toolset #when tools are listed #then it is a read-only tool", () => {
	it("publishes record_window with read-only annotations", async () => {
		const { harness } = await start();

		const tool = (await harness.client.listTools()).tools.find((entry) => entry.name === "record_window");

		expect(tool?.annotations?.readOnlyHint).toBe(true);
		expect(tool?.inputSchema.required).toEqual(["op"]);
	});
});

describe("record_window #given bad arguments #when called #then nothing is recorded", () => {
	it("refuses start without app, stop without recording_id, an out-of-range max_seconds and unknown fields", async () => {
		const { harness, recorder } = await start();

		const calls = [
			{ op: "start" },
			{ op: "stop" },
			{ op: "start", app: "Finder", max_seconds: 601 },
			{ op: "start", app: "Finder", max_seconds: 0 },
			{ op: "start", app: "Finder", fps: 60 },
			{ op: "pause", app: "Finder" },
		];
		const results = await Promise.all(
			calls.map(async (args) => await harness.client.callTool({ name: "record_window", arguments: args })),
		);

		expect(results.map((result) => result.isError)).toEqual([true, true, true, true, true, true]);
		expect(jsonText(results[0])).toContain("start needs app");
		expect(jsonText(results[1])).toContain("stop needs recording_id");
		expect(recorder.starts).toEqual([]);
		expect(recorder.stops).toEqual([]);
	});

	it("refuses a window_id the app's observation does not resolve to", async () => {
		const { harness, recorder } = await start();

		const result = await harness.client.callTool({
			name: "record_window",
			arguments: { op: "start", app: "Finder", window_id: 99 },
		});

		expect(result.isError).toBe(true);
		expect(jsonText(result)).toContain("window 99 is not an open window of Finder");
		expect(recorder.starts).toEqual([]);
	});

	it("is refused while the user's stop switch is on", async () => {
		const { harness, recorder } = await start(() => ({
			stopped: true,
			stoppedAt: "2026-12-04T06:00:00Z",
			reason: "test",
			source: "menu",
		}));

		const result = await harness.client.callTool({
			name: "record_window",
			arguments: { op: "start", app: "Finder" },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)["reason"]).toBe("user-stopped");
		expect(recorder.starts).toEqual([]);
	});
});

describe("record_window #given an app with an observed window #when started, listed and stopped #then the results carry the recording", () => {
	it("records the observed window through the guard without reading the tree, pixels or sending input", async () => {
		const { harness, recorder, computer } = await start();

		const started = await harness.client.callTool({
			name: "record_window",
			arguments: { op: "start", app: "Finder", audio: true, max_seconds: 5 },
		});

		expect(started.isError).not.toBe(true);
		expect(recorder.starts).toEqual([{ windowId: 71, pid: 1234, app: "Finder", audio: true, maxSeconds: 5 }]);
		expect(jsonPayload(started)).toMatchObject({
			recording_id: "rec-1",
			path: "/recordings/finder-71.mov",
			window_id: 71,
			app: "Finder",
			pid: 1234,
			state: "recording",
			max_seconds: 5,
			audio: true,
			audio_source: "app",
		});
		expect(computer.stateOptions.at(-1)).toMatchObject({
			includeScreenshot: false,
			includeAccessibilityTree: false,
			requireWindow: true,
		});
		expect(computer.effects).toEqual([]);
	});

	it("passes an explicit window_id and path through, lists the recording, and stops it with its file facts", async () => {
		const { harness, recorder } = await start();

		await harness.client.callTool({
			name: "record_window",
			arguments: { op: "start", app: "Finder", window_id: 71, path: "/recordings/mine.mov" },
		});
		const listed = await harness.client.callTool({ name: "record_window", arguments: { op: "list" } });
		const stopped = await harness.client.callTool({
			name: "record_window",
			arguments: { op: "stop", recording_id: "rec-1" },
		});

		expect(recorder.starts[0]).toMatchObject({ windowId: 71, path: "/recordings/mine.mov", audio: false });
		expect(jsonPayload(listed)["recordings"]).toEqual([
			expect.objectContaining({ recording_id: "rec-1", path: "/recordings/mine.mov", state: "recording" }),
		]);
		expect(jsonPayload(stopped)).toMatchObject({
			recording_id: "rec-1",
			path: "/recordings/finder-71.mov",
			window_id: 71,
			duration_s: 3.02,
			bytes: 51_200,
			width: 1000,
			height: 800,
			has_audio: true,
			audio_peak: 0.25,
			stopped_by: "request",
		});
	});
});
