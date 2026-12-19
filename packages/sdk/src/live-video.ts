import { SdkError } from "./errors.js";
import type { LiveEndReason, LiveFrame, LiveHandoffReason, LiveStream } from "./live.js";

/** One video frame in the realtime input shape of Gemini Live (`session.sendRealtimeInput({ video })`). */
export interface RealtimeVideoInput {
	readonly video: { readonly data: string; readonly mimeType: string };
}

/**
 * A connected video model session the caller created and owns, such as a `@google/genai` Live `Session`. A returned
 * promise is awaited before the next frame is read.
 */
export interface RealtimeVideoSession {
	sendRealtimeInput(input: RealtimeVideoInput): unknown;
}

export interface ForwardLiveVideoOptions {
	/**
	 * The person's consent to send their window to the video model. Checked before the first frame is read; a function is
	 * asked again before every send, so revoking it stops forwarding before the next frame leaves. False stops the
	 * stream and rejects with SdkError ABORTED. Omitted: no consent check.
	 */
	readonly consent?: boolean | (() => boolean | Promise<boolean>);
	/** Stop the stream at the first frame that needs a handoff, without sending that frame. Default true. */
	readonly stopOnHandoff?: boolean;
}

export interface LiveVideoForwardResult {
	readonly framesSent: number;
	readonly framesWithoutImage: number;
	/** "handoff" when forwarding stopped at a frame that needs a handoff; otherwise the stream's own end reason. */
	readonly endReason: LiveEndReason | undefined;
	/** Why the frame that stopped forwarding needs the person; absent when forwarding did not stop for a handoff. */
	readonly handoffReason?: LiveHandoffReason;
}

/** The frame's captured image as base64 with its MIME type, unchanged; undefined when the frame has no image. */
export function toRealtimeVideoInput(frame: LiveFrame): RealtimeVideoInput | undefined {
	if (frame.image === undefined) return undefined;
	return { video: { data: frame.observation.state.screenshotBase64, mimeType: frame.image.mimeType } };
}

async function requireConsent(
	consent: NonNullable<ForwardLiveVideoOptions["consent"]>,
	stream: LiveStream,
	framesSent: number,
): Promise<void> {
	let granted = false;
	try {
		granted = typeof consent === "function" ? await consent() : consent;
	} finally {
		if (!granted) stream.stop();
	}
	if (!granted) {
		throw new SdkError("Live video forwarding has no consent; the stream was stopped", {
			code: "ABORTED",
			detail: `consent refused after ${framesSent} frame(s) sent`,
		});
	}
}

/**
 * Sends every frame of the stream that has an image to the supplied session, one at a time, until the stream ends. A
 * send that throws ends the stream and rejects with that error. A frame read after the stream ended is never sent, nor
 * one that needs a handoff (unless stopOnHandoff is false), nor any frame once consent is refused.
 */
export async function forwardLiveVideo(
	stream: LiveStream,
	session: RealtimeVideoSession,
	options: ForwardLiveVideoOptions = {},
): Promise<LiveVideoForwardResult> {
	const { consent } = options;
	const stopOnHandoff = options.stopOnHandoff ?? true;
	let framesSent = 0;
	let framesWithoutImage = 0;
	let handoffReason: LiveHandoffReason | undefined;
	if (consent !== undefined) await requireConsent(consent, stream, framesSent);
	for await (const frame of stream) {
		if (stopOnHandoff && frame.needsHandoff) {
			handoffReason = frame.handoffReason;
			stream.stop();
			break;
		}
		const input = toRealtimeVideoInput(frame);
		if (input === undefined) {
			framesWithoutImage += 1;
			continue;
		}
		if (typeof consent === "function") await requireConsent(consent, stream, framesSent);
		if (stream.endReason !== undefined) break;
		await session.sendRealtimeInput(input);
		framesSent += 1;
	}
	return handoffReason === undefined
		? { framesSent, framesWithoutImage, endReason: stream.endReason }
		: { framesSent, framesWithoutImage, endReason: "handoff", handoffReason };
}
