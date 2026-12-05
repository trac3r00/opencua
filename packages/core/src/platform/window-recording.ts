import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { assertScreenUnlocked } from "../computer/lock-guard.js";
import { isScreenLocked } from "./macos-ffi/lock-screen.js";
import {
	type NativeWindowRecording,
	type NativeWindowRecordingEnd,
	type NativeWindowRecordingStatus,
	getSckitLoadError,
	startWindowRecordingViaSck,
	stopWindowRecordingViaSck,
	stopWindowRecordingViaSckSync,
	windowRecordingStatusViaSck,
} from "./macos-ffi/sckit.js";
import { resolveStateDir } from "./stop-switch.js";

export const WINDOW_RECORDING_MAX_SECONDS = 600;
const DEFAULT_MAX_SECONDS = 60;
const DEFAULT_FPS = 30;
/** The native side stops the capture at max_seconds itself; this side collects the file just after. */
const AUTO_STOP_GRACE_MS = 250;
/** Finished recordings kept for list and a repeated stop. */
const FINISHED_KEPT = 50;

/** The native recorder, replaceable in tests. Null answers mean the native library is unavailable. */
export interface WindowRecordingBinding {
	start(
		windowId: number,
		path: string,
		options: { readonly audio: boolean; readonly maxSeconds: number; readonly fps: number },
	): Promise<NativeWindowRecording | null>;
	stop(handle: number): Promise<NativeWindowRecordingEnd | null>;
	/** Blocks until the file is finished; only for an exiting process. */
	stopSync(handle: number): NativeWindowRecordingEnd | null;
	status(handle: number): NativeWindowRecordingStatus | undefined | null;
}

export interface WindowRecordingRequest {
	readonly windowId: number;
	readonly pid?: number;
	readonly app?: string;
	readonly audio?: boolean;
	/** 1..600, default 60. */
	readonly maxSeconds?: number;
	/** A new .mov file; default: <state dir>/recordings/<app>-<window>-<time>.mov. */
	readonly path?: string;
}

export type WindowRecordingState = "recording" | "finished" | "failed";
export type WindowRecordingStopCause = "request" | "max_seconds" | "exit";

export interface WindowRecordingInfo {
	readonly recordingId: string;
	readonly path: string;
	readonly windowId: number;
	readonly pid?: number;
	readonly app?: string;
	readonly audio: boolean;
	readonly maxSeconds: number;
	readonly startedAt: string;
	readonly width: number;
	readonly height: number;
	readonly state: WindowRecordingState;
	readonly elapsedSeconds: number;
}

export interface FinishedWindowRecording {
	readonly recordingId: string;
	readonly path: string;
	readonly windowId: number;
	readonly durationSeconds: number;
	readonly bytes: number;
	readonly width: number;
	readonly height: number;
	/** Audio was asked for and at least one audio buffer arrived. */
	readonly hasAudio: boolean;
	/** Loudest sample heard (0..1), when audio was asked for. */
	readonly audioPeak?: number;
	readonly stoppedBy: WindowRecordingStopCause;
}

export interface WindowRecorderOptions {
	readonly binding?: WindowRecordingBinding;
	readonly directory?: string;
	readonly now?: () => number;
	readonly schedule?: (milliseconds: number, run: () => void) => { cancel(): void };
	readonly fileSize?: (path: string) => number | undefined;
	/** Registers the stop-everything hook run when the process exits; default process.once("exit"). */
	readonly onExit?: (stopAll: () => void) => void;
	/** Whether the Mac is locked: a recording behind the lock screen would be blank frames, so none starts. */
	readonly isLocked?: () => boolean;
}

interface RecordingEntry {
	readonly recordingId: string;
	readonly handle: number;
	readonly path: string;
	readonly windowId: number;
	readonly pid: number | undefined;
	readonly app: string | undefined;
	readonly audio: boolean;
	readonly maxSeconds: number;
	readonly startedAt: number;
	readonly width: number;
	readonly height: number;
	timer: { cancel(): void } | undefined;
	ending: Promise<FinishedWindowRecording> | undefined;
	outcome: { readonly finished: FinishedWindowRecording } | { readonly error: Error } | undefined;
	endedAt: number | undefined;
}

const nativeBinding: WindowRecordingBinding = {
	start: startWindowRecordingViaSck,
	stop: stopWindowRecordingViaSck,
	stopSync: stopWindowRecordingViaSckSync,
	status: windowRecordingStatusViaSck,
};

function defaultSchedule(milliseconds: number, run: () => void): { cancel(): void } {
	const timer = setTimeout(run, milliseconds);
	timer.unref();
	return { cancel: () => clearTimeout(timer) };
}

function defaultFileSize(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}

function slug(text: string): string {
	const cleaned = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.length === 0 ? "window" : cleaned.slice(0, 40);
}

/**
 * Owns the window recordings this process started: their native handles, files and start times. Each one stops on
 * request, on its own at max_seconds, or when the process exits, which finalizes its file; a stopped recording
 * answers a repeated stop with the same result.
 */
export class WindowRecorder {
	private readonly entries = new Map<string, RecordingEntry>();
	private readonly binding: WindowRecordingBinding;
	private readonly now: () => number;
	private readonly schedule: (milliseconds: number, run: () => void) => { cancel(): void };
	private readonly fileSize: (path: string) => number | undefined;
	private exitHooked = false;

	constructor(private readonly options: WindowRecorderOptions = {}) {
		this.binding = options.binding ?? nativeBinding;
		this.now = options.now ?? Date.now;
		this.schedule = options.schedule ?? defaultSchedule;
		this.fileSize = options.fileSize ?? defaultFileSize;
	}

	async start(request: WindowRecordingRequest): Promise<WindowRecordingInfo> {
		const maxSeconds = request.maxSeconds ?? DEFAULT_MAX_SECONDS;
		if (!Number.isSafeInteger(request.windowId) || request.windowId <= 0) {
			throw new Error("window recording needs a positive integer window id");
		}
		if (!Number.isSafeInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > WINDOW_RECORDING_MAX_SECONDS) {
			throw new Error(`max_seconds must be an integer from 1 to ${WINDOW_RECORDING_MAX_SECONDS}`);
		}
		assertScreenUnlocked((this.options.isLocked ?? isScreenLocked)());
		const busy = [...this.entries.values()].find(
			(entry) => entry.windowId === request.windowId && entry.ending === undefined,
		);
		if (busy !== undefined) {
			throw new Error(`window ${request.windowId} is already being recorded (${busy.recordingId})`);
		}
		const recordingId = `rec-${randomUUID().slice(0, 8)}`;
		const startedAt = this.now();
		const path = this.resolvePath(request, recordingId, startedAt);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const audio = request.audio === true;
		const native = await this.binding.start(request.windowId, path, { audio, maxSeconds, fps: DEFAULT_FPS });
		if (native === null) {
			throw new Error(`window recording needs the native capture library: ${getSckitLoadError()}`);
		}
		this.hookExit();
		const entry: RecordingEntry = {
			recordingId,
			handle: native.handle,
			path,
			windowId: request.windowId,
			pid: request.pid,
			app: request.app,
			audio,
			maxSeconds,
			startedAt,
			width: native.width,
			height: native.height,
			timer: undefined,
			ending: undefined,
			outcome: undefined,
			endedAt: undefined,
		};
		entry.timer = this.schedule(maxSeconds * 1000 + AUTO_STOP_GRACE_MS, () => {
			this.finish(entry, "max_seconds").catch(() => undefined);
		});
		this.entries.set(recordingId, entry);
		this.prune();
		return this.describe(entry);
	}

	/** Stops a recording and returns its finished file; a recording already stopped answers with the same result. */
	async stop(recordingId: string): Promise<FinishedWindowRecording> {
		const entry = this.entries.get(recordingId);
		if (entry === undefined) {
			throw new Error(`no recording ${recordingId}; list shows the recordings this server started`);
		}
		return await this.finish(entry, "request");
	}

	list(): readonly WindowRecordingInfo[] {
		return [...this.entries.values()].map((entry) => this.describe(entry));
	}

	/** Stops every recording still running, blocking until each file is finished: the process is exiting. */
	stopAllSync(): void {
		for (const entry of this.entries.values()) {
			if (entry.ending !== undefined) continue;
			entry.timer?.cancel();
			entry.endedAt = this.now();
			try {
				const end = this.binding.stopSync(entry.handle);
				const finished = this.finished(entry, end, "exit");
				entry.outcome = { finished };
				entry.ending = Promise.resolve(finished);
			} catch (error: unknown) {
				const failure = error instanceof Error ? error : new Error(String(error));
				entry.outcome = { error: failure };
				entry.ending = Promise.reject(failure);
				entry.ending.catch(() => undefined);
			}
		}
	}

	private finish(entry: RecordingEntry, cause: WindowRecordingStopCause): Promise<FinishedWindowRecording> {
		if (entry.ending === undefined) {
			entry.timer?.cancel();
			entry.endedAt = this.now();
			entry.ending = (async () => {
				try {
					const finished = this.finished(entry, await this.binding.stop(entry.handle), cause);
					entry.outcome = { finished };
					return finished;
				} catch (error: unknown) {
					const failure = error instanceof Error ? error : new Error(String(error));
					entry.outcome = { error: failure };
					throw failure;
				}
			})();
		}
		return entry.ending;
	}

	private finished(
		entry: RecordingEntry,
		end: NativeWindowRecordingEnd | null,
		cause: WindowRecordingStopCause,
	): FinishedWindowRecording {
		if (end === null) {
			throw new Error(`window recording needs the native capture library: ${getSckitLoadError()}`);
		}
		return {
			recordingId: entry.recordingId,
			path: entry.path,
			windowId: entry.windowId,
			durationSeconds: Math.round(end.seconds * 100) / 100,
			bytes: this.fileSize(entry.path) ?? 0,
			width: entry.width,
			height: entry.height,
			hasAudio: entry.audio && end.audioBuffers > 0,
			...(entry.audio ? { audioPeak: Math.round(end.audioPeak * 1000) / 1000 } : {}),
			stoppedBy: cause,
		};
	}

	private describe(entry: RecordingEntry): WindowRecordingInfo {
		const native = entry.ending === undefined ? this.binding.status(entry.handle) : undefined;
		const state: WindowRecordingState =
			entry.outcome !== undefined
				? "finished" in entry.outcome
					? "finished"
					: "failed"
				: entry.ending !== undefined
					? "finished"
					: (native?.state ?? "recording");
		const elapsedSeconds = native?.elapsedSeconds ?? ((entry.endedAt ?? this.now()) - entry.startedAt) / 1000;
		return {
			recordingId: entry.recordingId,
			path: entry.path,
			windowId: entry.windowId,
			...(entry.pid === undefined ? {} : { pid: entry.pid }),
			...(entry.app === undefined ? {} : { app: entry.app }),
			audio: entry.audio,
			maxSeconds: entry.maxSeconds,
			startedAt: new Date(entry.startedAt).toISOString(),
			width: entry.width,
			height: entry.height,
			state,
			elapsedSeconds: Math.round(elapsedSeconds * 10) / 10,
		};
	}

	private resolvePath(request: WindowRecordingRequest, recordingId: string, startedAt: number): string {
		if (request.path === undefined) {
			const directory = this.options.directory ?? join(resolveStateDir(), "recordings");
			const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
			return join(directory, `${slug(request.app ?? "window")}-${request.windowId}-${stamp}-${recordingId}.mov`);
		}
		const path = resolve(request.path);
		if (extname(path).toLowerCase() !== ".mov") {
			throw new Error("path must name a .mov file");
		}
		if (existsSync(path)) {
			throw new Error(`path ${path} already exists; recordings never overwrite a file`);
		}
		return path;
	}

	private hookExit(): void {
		if (this.exitHooked) return;
		this.exitHooked = true;
		const register = this.options.onExit ?? ((stopAll: () => void) => process.once("exit", stopAll));
		register(() => this.stopAllSync());
	}

	private prune(): void {
		const finished = [...this.entries.values()].filter((entry) => entry.outcome !== undefined);
		for (const entry of finished.slice(0, Math.max(0, finished.length - FINISHED_KEPT))) {
			this.entries.delete(entry.recordingId);
		}
	}
}

let sharedRecorder: WindowRecorder | undefined;

export function windowRecorder(): WindowRecorder {
	sharedRecorder ??= new WindowRecorder();
	return sharedRecorder;
}
