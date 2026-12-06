import { ToolFailure } from "../computer/tool-failure.js";
import {
	AX_ERROR_CANNOT_COMPLETE,
	isAxMessagingTimeout,
	resolveAxMessagingTimeoutSeconds,
} from "./macos-ffi/ax-timeout.js";
import type { StaleFilePanel } from "./stale-file-panels.js";

/**
 * A read the app left unanswered past the messaging timeout, before anything was pressed or typed: the app is busy, and
 * nothing was sent. When it keeps Open or Save panels off every display, those are named as the cause (see
 * staleFilePanelsAmong); otherwise the usual causes are. The message keeps the AX error, so it still reads as a
 * messaging timeout (isAxMessagingTimeout).
 */
export function appNotAnswering(pid: number, panels: readonly StaleFilePanel[], what = "the read"): ToolFailure {
	const ids = panels.map((panel) => panel.windowId);
	const cause =
		panels.length === 0
			? "it may be busy loading, or showing a sheet only a person can clear"
			: `it holds ${panels.length} stale Open/Save panel${panels.length === 1 ? "" : "s"} off screen (window ids ${ids.join(", ")}), which AppKit lays out again on every pass; close them`;
	return new ToolFailure(
		`${what}: the app (pid ${pid}) did not answer within the accessibility messaging timeout of ${resolveAxMessagingTimeoutSeconds()}s (AXError ${AX_ERROR_CANNOT_COMPLETE}); ${cause}. Nothing was sent.`,
		{
			code: "APP_BUSY",
			delivery: "not_sent",
			retry: "safe",
			hint:
				panels.length === 0
					? "Nothing was sent. Retry in a moment; if the app keeps not answering, call ask_user: it may show a sheet only a person can clear."
					: "Nothing was sent. Panels this session opened are closed by their Cancel button (apple.cleanUp() cancels the ones it left open); the rest were left by earlier runs: ask the person to close them, then retry.",
			evidence: { pid, ...(panels.length === 0 ? {} : { stale_panels: ids }) },
		},
	);
}

/**
 * How long an app whose accessibility action went unanswered is spared another. A press the app left waiting on a
 * service (an Open panel's Open button, drawn by the panel service) timed out, and a second press then kept the app
 * from answering accessibility at all for minutes (read live); keys still reached it.
 */
export const UNANSWERED_ACTION_COOLDOWN_MILLISECONDS = 60_000;

/**
 * Accessibility actions (a press, a value or selection write) block until the app answers or the messaging timeout
 * passes. After one went unanswered, the next to the same app is refused before it is sent, for a cooldown: an app
 * that answers a read again can still be stuck on the service the first action waits for.
 */
export class UnansweredAccessibility {
	private readonly unansweredAt = new Map<number, number>();

	constructor(private readonly now: () => number = Date.now) {}

	async run<T>(pid: number, action: string, perform: () => Promise<T>): Promise<T> {
		const since = this.unansweredAt.get(pid);
		if (since !== undefined) {
			const left = since + UNANSWERED_ACTION_COOLDOWN_MILLISECONDS - this.now();
			if (left > 0) {
				throw unanswered(action, left);
			}
			this.unansweredAt.delete(pid);
		}
		try {
			return await perform();
		} catch (error) {
			if (isAxMessagingTimeout(error)) {
				this.unansweredAt.set(pid, this.now());
			}
			throw error;
		}
	}
}

function unanswered(action: string, leftMilliseconds: number): ToolFailure {
	const seconds = Math.ceil(leftMilliseconds / 1_000);
	return new ToolFailure(
		`${action} refused: the app left its last accessibility action unanswered past the messaging timeout, and another blocking accessibility action can keep it from answering at all. Nothing was sent.`,
		{
			code: "AX_ACTION_UNANSWERED",
			delivery: "not_sent",
			retry: "safe",
			hint: `Nothing was sent. Observe the app to see whether the earlier action landed. Keys still reach it: press a dialog's default button with press_keys Return, or retry this action in ${seconds} s.`,
			evidence: { retry_after_seconds: seconds },
		},
	);
}
