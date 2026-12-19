import type { AXTreeElement, AppState, AppStateOptions } from "@opencua/core";
import { SdkError } from "./errors.js";
import type { Observation, ObservationDiff } from "./observation.js";
import type { ObservationScreenshot } from "./types.js";

export const LIVE_MAX_DURATION_MS = 3_600_000;

export type LiveEndReason = "frames" | "duration" | "stopped" | "aborted" | "user-stopped" | "handoff" | "error";

/**
 * Why a frame needs the person: a dialog macOS itself put on screen, or a sheet or dialog stacked on another one, which
 * an agent cannot answer deterministically.
 */
export type LiveHandoffReason = "system_prompt" | "nested_sheet";

export interface LiveStreamOptions {
	/** Time between capture ticks; default 1000 (1 FPS). 0 captures each time the consumer asks for a frame. */
	readonly intervalMs?: number;
	/** The stream ends this long after its first frame was asked for; default 60000, at most one hour. */
	readonly maxDurationMs?: number;
	readonly maxFrames?: number;
	/** Capture the window image with each frame; default true. */
	readonly images?: boolean;
	/**
	 * Yield a frame only when it differs from the last yielded one: its accessibility tree changed (an element added,
	 * removed or changed), its image bytes changed, or its handoff state changed. Unchanged reads stay in this process
	 * and the stream waits for the next tick. Default false: every read is yielded.
	 */
	readonly onlyOnChange?: boolean;
	/** Yield the first frame that needs a handoff, then end the stream with endReason "handoff". Default false. */
	readonly stopOnHandoff?: boolean;
	readonly signal?: AbortSignal;
	readonly observeOptions?: Omit<
		AppStateOptions,
		"windowId" | "appOnly" | "diffOnly" | "probe" | "subtreeOf" | "includeScreenshot"
	>;
}

export interface LiveFrame {
	readonly sequence: number;
	/** Wall-clock time (epoch ms) when the read returned. */
	readonly capturedAt: number;
	/** Time since the stream started, when the read returned. */
	readonly elapsedMs: number;
	readonly captureMs: number;
	/**
	 * Interval ticks passed over because the consumer or the previous read was slower than the interval. Ticks whose
	 * read onlyOnChange dropped as unchanged are not counted.
	 */
	readonly skippedTicks: number;
	readonly windowId: number;
	readonly windowTitle: string | undefined;
	/** The read itself; it is also the session's current observation until the next frame is asked for. */
	readonly observation: Observation;
	readonly image: ObservationScreenshot | undefined;
	readonly imageUnavailable: AppState["screenshotUnavailable"];
	/** The accessibility diff from the previous frame; absent on the first frame or when either read has no tree. */
	readonly changes: ObservationDiff | undefined;
	/** The person has to answer something on screen before an agent can go on; see {@link handoffReason}. */
	readonly needsHandoff: boolean;
	readonly handoffReason?: LiveHandoffReason;
}

/** Monotonic time and an interruptible wait; the wait resolves early when the signal aborts. */
export interface LiveClock {
	now(): number;
	wait(ms: number, signal: AbortSignal): Promise<void>;
}

export interface LiveStreamDeps {
	readonly observe: (options: AppStateOptions) => Promise<Observation>;
	readonly assertNotStopped: () => void;
	readonly pid: number;
	/** The window to bind before the first read; otherwise the first read's window is bound. */
	readonly windowId?: number;
	/** Called when iteration starts (it may refuse by throwing), and once after the stream ends and no pull runs. */
	readonly claim: () => void;
	readonly release: () => void;
	readonly clock?: LiveClock;
}

const systemClock: LiveClock = {
	now: () => performance.now(),
	wait: (ms, signal) =>
		new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
		}),
};

function invalid(message: string): SdkError {
	return new SdkError(message, { code: "INVALID_TARGET" });
}

function hasTree(observation: Observation): boolean {
	const { axAvailable, treeSkipped, treeOmitted } = observation.state;
	return axAvailable && treeSkipped !== true && treeOmitted !== true;
}

/** Roles an overlay (or the observed dialog) is reported under when it is a sheet, a dialog or a modal window. */
const SHEET_OR_DIALOG_OVERLAY_ROLES: ReadonlySet<string> = new Set([
	"AXSheet",
	"AXDialog",
	"AXSystemDialog",
	"AXWindow",
]);
const SHEET_OR_DIALOG_ELEMENT_ROLES: ReadonlySet<string> = new Set(["AXSheet", "AXDialog"]);

/** An AXSheet element with a sheet or dialog element among its ancestors in the walk. */
function hasSheetInsideSheet(elements: readonly AXTreeElement[]): boolean {
	const parents = new Map<number, AXTreeElement>();
	for (const element of elements) {
		for (const child of element.children) parents.set(child, element);
	}
	for (const element of elements) {
		if (element.role !== "AXSheet") continue;
		const seen = new Set<number>([element.id]);
		for (let parent = parents.get(element.id); parent !== undefined; parent = parents.get(parent.id)) {
			if (seen.has(parent.id)) break;
			seen.add(parent.id);
			if (SHEET_OR_DIALOG_ELEMENT_ROLES.has(parent.role)) return true;
		}
	}
	return false;
}

/**
 * A system prompt on screen, or a sheet or dialog stacked on another one: two sheet/dialog overlays, one overlay over
 * an observed window that is itself a dialog, or an AXSheet nested inside a sheet or dialog in the tree. A single sheet
 * over the window (a Save panel) is not a handoff: it is answered like any other control.
 */
function liveHandoffReason(state: AppState): LiveHandoffReason | undefined {
	if ((state.systemPrompts?.length ?? 0) > 0) return "system_prompt";
	const observedDialog =
		state.focusedDialog !== undefined &&
		state.windowId !== undefined &&
		state.focusedDialog.windowId === state.windowId;
	const stacked =
		(observedDialog ? 1 : 0) +
		(state.overlays?.filter((overlay) => SHEET_OR_DIALOG_OVERLAY_ROLES.has(overlay.role)).length ?? 0);
	if (stacked >= 2 || hasSheetInsideSheet(state.elements)) return "nested_sheet";
	return undefined;
}

/** Whether a read differs from the last yielded one in its tree, its image or its handoff state. */
function frameChanged(
	previous: Observation,
	observation: Observation,
	changes: ObservationDiff | undefined,
	handoff: LiveHandoffReason | undefined,
): boolean {
	if (changes !== undefined) {
		const { added, removed, changed } = changes.summary;
		if (added + removed + changed > 0) return true;
	} else if (hasTree(previous) !== hasTree(observation)) {
		return true;
	}
	if (previous.state.screenshotBase64 !== observation.state.screenshotBase64) return true;
	return liveHandoffReason(previous.state) !== handoff;
}

function done(): IteratorReturnResult<undefined> {
	return { done: true, value: undefined };
}

/**
 * A bounded series of guarded reads of one window. Frames are read only when the consumer asks for the next one, so a
 * slow consumer slows capture instead of queueing frames, and the frame in hand is always the session's current
 * observation. Nothing is captured before iteration starts and nothing leaves the process.
 */
export class LiveStream implements AsyncIterable<LiveFrame> {
	private readonly deps: LiveStreamDeps;
	private readonly clock: LiveClock;
	private readonly intervalMs: number;
	private readonly maxDurationMs: number;
	private readonly maxFrames: number | undefined;
	private readonly images: boolean;
	private readonly onlyOnChange: boolean;
	private readonly stopOnHandoff: boolean;
	private readonly signal: AbortSignal | undefined;
	private readonly observeOptions: LiveStreamOptions["observeOptions"];
	private readonly wake = new AbortController();
	private readonly onAbort = () => this.finish("aborted");
	private iterated = false;
	private started = false;
	private pulling = false;
	private released = false;
	private tail: Promise<unknown> = Promise.resolve();
	private ended: LiveEndReason | undefined;
	private startedAt = 0;
	private nextTick = 0;
	private sequence = 0;
	private windowId: number | undefined;
	private bundleId: string | undefined;
	private previous: Observation | undefined;

	constructor(deps: LiveStreamDeps, options: LiveStreamOptions = {}) {
		const intervalMs = options.intervalMs ?? 1000;
		if (!Number.isFinite(intervalMs) || intervalMs < 0) {
			throw invalid("Live intervalMs must be a finite number of milliseconds, 0 or more");
		}
		const maxDurationMs = options.maxDurationMs ?? 60_000;
		if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > LIVE_MAX_DURATION_MS) {
			throw invalid(`Live maxDurationMs must be more than 0 and at most ${LIVE_MAX_DURATION_MS}`);
		}
		if (options.maxFrames !== undefined && (!Number.isSafeInteger(options.maxFrames) || options.maxFrames <= 0)) {
			throw invalid("Live maxFrames must be a positive integer");
		}
		this.deps = deps;
		this.clock = deps.clock ?? systemClock;
		this.intervalMs = intervalMs;
		this.maxDurationMs = maxDurationMs;
		this.maxFrames = options.maxFrames;
		this.images = options.images ?? true;
		this.onlyOnChange = options.onlyOnChange ?? false;
		this.stopOnHandoff = options.stopOnHandoff ?? false;
		this.signal = options.signal;
		this.observeOptions = options.observeOptions;
		this.windowId = deps.windowId;
	}

	get endReason(): LiveEndReason | undefined {
		return this.ended;
	}

	/** End the stream now; a read in flight finishes but its frame is not delivered, and no read starts after it. */
	stop(): void {
		this.finish("stopped");
	}

	[Symbol.asyncIterator](): AsyncIterator<LiveFrame, undefined> {
		if (this.iterated) {
			throw invalid("A live stream can be iterated once; start a new one with session.live()");
		}
		this.iterated = true;
		return {
			next: () => {
				const result = this.tail.then(() => this.pull());
				this.tail = result.catch(() => undefined);
				return result;
			},
			return: async () => this.finish("stopped"),
		};
	}

	private async pull(): Promise<IteratorResult<LiveFrame, undefined>> {
		if (this.ended !== undefined) return done();
		this.pulling = true;
		try {
			const halt = this.halt();
			if (halt !== undefined) return this.finish(halt);
			if (!this.started) {
				this.deps.claim();
				this.started = true;
				this.startedAt = this.clock.now();
				this.signal?.addEventListener("abort", this.onAbort, { once: true });
			}
			if (this.maxFrames !== undefined && this.sequence >= this.maxFrames) return this.finish("frames");

			const deadline = this.startedAt + this.maxDurationMs;
			// One read per tick; with onlyOnChange a read like the last yielded frame is dropped and the next tick read.
			for (;;) {
				const due = this.startedAt + this.nextTick * this.intervalMs;
				if (due >= deadline) return this.finish("duration");
				const waitFrom = this.clock.now();
				if (waitFrom < due) await this.clock.wait(due - waitFrom, this.wake.signal);
				if (this.ended !== undefined) return done();
				const woken = this.halt();
				if (woken !== undefined) return this.finish(woken);
				const readAt = this.clock.now();
				if (readAt >= deadline) return this.finish("duration");
				const skippedTicks = this.intervalMs > 0 ? Math.floor((readAt - due) / this.intervalMs) : 0;
				this.nextTick += skippedTicks + 1;

				const observation = await this.deps.observe({
					...this.observeOptions,
					includeScreenshot: this.images,
					diffOnly: false,
					appOnly: false,
					probe: false,
					...(this.windowId === undefined ? {} : { windowId: this.windowId }),
				});
				const readDone = this.clock.now();
				if (this.ended !== undefined) return done();
				const late = this.halt();
				if (late !== undefined) return this.finish(late);
				if (readDone >= deadline) return this.finish("duration");
				const windowId = this.bind(observation);

				const previous = this.previous;
				const changes =
					previous !== undefined && hasTree(previous) && hasTree(observation)
						? observation.diff(previous)
						: undefined;
				const handoffReason = liveHandoffReason(observation.state);
				if (
					this.onlyOnChange &&
					previous !== undefined &&
					!frameChanged(previous, observation, changes, handoffReason)
				) {
					continue;
				}
				const frame: LiveFrame = {
					sequence: this.sequence,
					capturedAt: Date.now(),
					elapsedMs: readDone - this.startedAt,
					captureMs: readDone - readAt,
					skippedTicks,
					windowId,
					windowTitle: observation.windowTitle,
					observation,
					image: observation.screenshot(),
					imageUnavailable: observation.state.screenshotUnavailable,
					changes,
					needsHandoff: handoffReason !== undefined,
					...(handoffReason === undefined ? {} : { handoffReason }),
				};
				this.previous = observation;
				this.sequence += 1;
				// The handoff frame is delivered; the stream is already over, so no later read starts.
				if (this.stopOnHandoff && handoffReason !== undefined) this.finish("handoff");
				return { done: false, value: frame };
			}
		} catch (error) {
			this.finish("error");
			throw error;
		} finally {
			this.pulling = false;
			this.releaseIfIdle();
		}
	}

	private bind(observation: Observation): number {
		const { state } = observation;
		const windowId = observation.windowId ?? 0;
		if (state.windowless || state.appOnly || state.unboundWindow !== undefined || windowId <= 0) {
			throw new SdkError("A live stream needs one window; the read was not bound to a window", {
				code: "OBSERVATION_REQUIRED",
			});
		}
		const expectedWindow = this.windowId ?? windowId;
		const expectedBundle = this.bundleId ?? observation.bundleId;
		if (observation.pid !== this.deps.pid || windowId !== expectedWindow || observation.bundleId !== expectedBundle) {
			throw new SdkError(
				`The live window changed: expected pid ${this.deps.pid} ${expectedBundle} window ${expectedWindow}, read pid ${observation.pid} ${observation.bundleId} window ${windowId}`,
				{ code: "OBSERVATION_REQUIRED" },
			);
		}
		this.windowId = windowId;
		this.bundleId = observation.bundleId;
		return windowId;
	}

	private halt(): LiveEndReason | undefined {
		if (this.signal?.aborted) return "aborted";
		try {
			this.deps.assertNotStopped();
		} catch (error) {
			if (error instanceof SdkError && error.code === "USER_STOPPED") return "user-stopped";
			throw error;
		}
		return undefined;
	}

	private finish(reason: LiveEndReason): IteratorReturnResult<undefined> {
		if (this.ended === undefined) {
			this.ended = reason;
			this.wake.abort();
			this.signal?.removeEventListener("abort", this.onAbort);
		}
		this.releaseIfIdle();
		return done();
	}

	private releaseIfIdle(): void {
		if (this.ended !== undefined && this.started && !this.pulling && !this.released) {
			this.released = true;
			this.deps.release();
		}
	}
}
