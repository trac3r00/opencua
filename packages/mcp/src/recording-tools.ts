import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	type FinishedWindowRecording,
	type GuardedComputerInterface,
	WINDOW_RECORDING_MAX_SECONDS,
	type WindowRecorder,
	type WindowRecordingInfo,
	windowRecorder,
} from "@opencua/core";
import { z } from "zod/v4";
import type { GuardedSession } from "./guarded-session.js";
import { textResult } from "./tool-result.js";

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false } as const;

/**
 * What a window recording's audio holds: a desktop-independent window filter scopes ScreenCaptureKit's audio to the
 * window's application (all of its windows), so another app's sound is not in the file.
 */
export const RECORDING_AUDIO_SOURCE = "app";

export const recordWindowSchema = z
	.object({
		op: z.enum(["start", "stop", "list"]),
		app: z.string().min(1).optional(),
		window_id: z.number().int().positive().optional(),
		audio: z.boolean().optional(),
		max_seconds: z.number().int().min(1).max(WINDOW_RECORDING_MAX_SECONDS).optional(),
		path: z.string().min(1).optional(),
		recording_id: z.string().min(1).optional(),
	})
	.strict();

/** The recorder a test computer may carry in place of the process's recorder of real windows. */
type RecordingComputer = GuardedComputerInterface & {
	readonly windowRecorder?: Pick<WindowRecorder, "start" | "stop" | "list">;
};

/**
 * record_window: video (and audio when asked) of one app window wherever it is, covered or on another Space, without
 * raising it, like sharing a window in a meeting. Observation only: no input, and the observation guard decides.
 */
export function registerRecordingTools(
	server: McpServer,
	session: GuardedSession,
	computer: GuardedComputerInterface,
): void {
	const recordingComputer: RecordingComputer = computer;
	const recorder = recordingComputer.windowRecorder ?? windowRecorder();
	server.registerTool(
		"record_window",
		{
			description:
				"Record an app window to .mov, never raising it (covered or other Space ok). start: app, window_id?, audio? (that app's sound only), max_seconds (60, max 600), path?; stop: recording_id; list.",
			inputSchema: recordWindowSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) => {
			if (input.op === "list") {
				return textResult(JSON.stringify({ recordings: recorder.list().map(describeRecording) }));
			}
			if (input.op === "stop") {
				if (input.recording_id === undefined) throw new Error("stop needs recording_id");
				return textResult(JSON.stringify(describeFinished(await recorder.stop(input.recording_id))));
			}
			if (input.app === undefined) throw new Error("start needs app");
			return await session.observedWindow(input.app, input.window_id, async (window) => {
				const started = await recorder.start({
					windowId: window.windowId,
					pid: window.pid,
					app: window.app,
					audio: input.audio === true,
					...(input.max_seconds === undefined ? {} : { maxSeconds: input.max_seconds }),
					...(input.path === undefined ? {} : { path: input.path }),
				});
				return textResult(
					JSON.stringify({
						...describeRecording(started),
						...(started.audio ? { audio_source: RECORDING_AUDIO_SOURCE } : {}),
					}),
				);
			});
		},
	);
}

function describeRecording(recording: WindowRecordingInfo): Record<string, unknown> {
	return {
		recording_id: recording.recordingId,
		path: recording.path,
		window_id: recording.windowId,
		...(recording.app === undefined ? {} : { app: recording.app }),
		...(recording.pid === undefined ? {} : { pid: recording.pid }),
		state: recording.state,
		elapsed_s: recording.elapsedSeconds,
		max_seconds: recording.maxSeconds,
		audio: recording.audio,
		width: recording.width,
		height: recording.height,
	};
}

function describeFinished(recording: FinishedWindowRecording): Record<string, unknown> {
	return {
		recording_id: recording.recordingId,
		path: recording.path,
		window_id: recording.windowId,
		duration_s: recording.durationSeconds,
		bytes: recording.bytes,
		width: recording.width,
		height: recording.height,
		has_audio: recording.hasAudio,
		...(recording.audioPeak === undefined ? {} : { audio_peak: recording.audioPeak }),
		stopped_by: recording.stoppedBy,
	};
}
