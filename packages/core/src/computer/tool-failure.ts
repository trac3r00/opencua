/** How far a failed call got before it failed: nothing reached the app, input reached it, or it is not known. */
export type FailureDelivery = "not_sent" | "sent" | "unknown";

/** Whether the same call may be repeated: safe (nothing changed), unsafe (verify first), or never (ask the user). */
export type FailureRetry = "safe" | "unsafe" | "never";

/** The machine-readable facts a failure carries from where it was thrown to the tool error envelope. */
export interface ToolFailureFields {
	readonly code: string;
	readonly delivery: FailureDelivery;
	readonly retry: FailureRetry;
	readonly hint: string;
	/** Facts that justify the code (ids, points, the element found instead), when there are any. */
	readonly evidence?: Readonly<Record<string, unknown>>;
}

/**
 * A failure whose meaning is decided where it is thrown, so the error envelope reads its code, delivery and retry
 * from fields instead of guessing them from the message text.
 */
export class ToolFailure extends Error {
	readonly code: string;
	readonly delivery: FailureDelivery;
	readonly retry: FailureRetry;
	readonly hint: string;
	readonly evidence: Readonly<Record<string, unknown>> | undefined;

	constructor(message: string, fields: ToolFailureFields) {
		super(message);
		this.name = "ToolFailure";
		this.code = fields.code;
		this.delivery = fields.delivery;
		this.retry = fields.retry;
		this.hint = fields.hint;
		this.evidence = fields.evidence;
	}
}

/** App resolution failed before any read or input: the app is closed (or not an app), not unusable. */
export function appNotRunning(message: string): ToolFailure {
	return new ToolFailure(message, {
		code: "APP_NOT_RUNNING",
		delivery: "not_sent",
		retry: "safe",
		hint: "Nothing was sent: no running app matched. Check list_apps, or open it with open_app (an installed app by name or bundle id), then observe it again.",
	});
}

/**
 * Why a window asked for by id cannot be read as itself: it is on a Space no display shows and macOS keeps it out of
 * accessibility there (`other-space`), or its app answers for other windows but not for this one (`not-in-ax`: it is
 * closing, still opening, or not a window the app exposes).
 */
export type WindowNotAccessibleReason = "other-space" | "not-in-ax";

/**
 * A window-bound read refused because the window cannot be resolved to its own accessibility window. Nothing stands in
 * for it: neither the app's root nor another window, whose content would come back labelled as this window's. The
 * message speaks of the read alone: the same refusal ends the read after an action, whose input did go out (a recorded
 * run typed its text again on "nothing was sent"), so whether anything was sent is told by the fields, not the text.
 */
export function windowNotAccessible(
	window: { readonly app: string; readonly windowId: number; readonly title?: string | undefined },
	reason: WindowNotAccessibleReason,
): ToolFailure {
	const named = `window ${window.windowId}${window.title ? ` ("${window.title}")` : ""} of ${window.app}`;
	return new ToolFailure(
		reason === "other-space"
			? `${named} is on another Space, and macOS keeps it out of accessibility there while ${window.app} is not active on that Space: none of its controls can be read or acted on from here. Nothing was read, and no other window was read in its place.`
			: `${named} is not among the windows ${window.app} exposes over accessibility (it may be closing or still opening). Nothing was read, and no other window was read in its place.`,
		{
			code: "WINDOW_NOT_ACCESSIBLE",
			delivery: "not_sent",
			retry: reason === "other-space" ? "never" : "safe",
			hint:
				reason === "other-space"
					? "Nothing was sent. The window is on a Space the person is not looking at: ask them to bring it to their Space (or call ask_user), then observe it again. list_windows shows which windows are on the current Space."
					: "Nothing was sent. Observe the window again in a moment; if this persists, call list_windows to check that it is still open.",
			evidence: { window_id: window.windowId, reason },
		},
	);
}
