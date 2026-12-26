import {
	type AXOverlay,
	type AXTreeElement,
	type AppState,
	type AxTreeChanges,
	type ElementMatch,
	type InputObservation,
	type KnownSection,
	type SystemPrompt,
	type ToolFailureFields,
	axUnavailableNote,
	isPrivateBrowserTitle,
	withoutSecret,
	withoutSecrets,
} from "@opencua/core";
import { textResult } from "./text-result.js";
import { UNTRUSTED_CONTENT_NOTE, detectUntrustedContent } from "./untrusted-content.js";
import { windowRef } from "./window-refs.js";

export type ToolContent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: "image/png" | "image/jpeg" };

export type ToolResult = {
	readonly content: ToolContent[];
	/**
	 * True when the request was refused rather than carried out, so a caller that only reads
	 * this flag still learns nothing happened; the payload then names the reason.
	 */
	readonly isError?: boolean;
};

/**
 * Cap per diff bucket in a compact post-action result, paired with the element projection
 * below: a post-action answer must stay far smaller than the tree it replaces, so the worst
 * case (long labels in every entry) stays within a few thousand characters per bucket.
 * Omitted entries are counted so the model knows to re-observe instead of assuming.
 */
const MAX_COMPACT_DIFF_ELEMENTS = 25;

export const OMITTED_ELEMENTS_NOTE =
	"diff only: pass full_state=true or call get_app_state for the tree and its element ids";

/**
 * How many elements wholly outside the window's visible area a table lists before it counts the rest instead. A long
 * list scrolled out of view was most of a default read (61 reminders, 40 files), and the rows past the first few are
 * read by nobody: a search finds them and a scroll shows them.
 */
const MAX_OUT_OF_VIEW_ELEMENTS = 60;

const OUT_OF_VIEW_NOTE =
	"elements scrolled out of the window's view were left out past the first 60: find_elements searches all of them, scrolling brings them into view, and max_elements lists every one";

/**
 * How many rows that say the same thing (one role, label, value and actions: the kind cell of every file in a list,
 * the checkbox of every reminder) a table lists whole before it names the rest by id in one row.
 */
const REPEATED_ROWS_LISTED = 3;

const REPEATED_ROWS_NOTE =
	"a row whose id cell names several ids (a-b is every id from a to b) stands for that many more elements like the rows of that role and text above it: each has those actions and is named among its own parent's children; find_elements or max_elements lists them one by one";

/** How many of an app's other windows an observation names; list_windows has all of them. */
const MAX_WINDOW_CANDIDATES = 8;

export const NO_CHANGE_LIST_NOTE =
	"elements omitted and no change list: this reply carries no post-action read; call get_app_state or find_elements to see the result";

const WINDOW_CONTENT_UNAVAILABLE_NOTE =
	"this session does not own the Mac's physical screen (Screen Sharing or fast user switching), so the app's window content is not reachable over accessibility: ocrText is the window read from pixels, with screen frames. Keyboard input (type_text, press_keys) still reaches the app; pointer clicks and window-level menu items such as Save do not. Use keyboard routes, and call ask_user when a step needs a click or Save.";

const SCREENSHOT_UNAVAILABLE_NOTE =
	"no image: the process running opencua lacks macOS Screen Recording permission, so no capture was attempted (it would raise a permission prompt over the person's screen). Elements and ids are complete and actions work. If pixels are needed, ask the user to grant Screen Recording to the app that launches this server and restart it.";

const WINDOW_CAPTURE_FAILED_NOTE =
	"no image: the window capture failed twice (ScreenCaptureKit refused or timed out), although Screen Recording is granted. Elements and ids are complete and actions work. Retry the observation; if it keeps failing, ask the user to turn Screen Recording off and on again for the app that launches this server.";

const CREDENTIALS_NOT_COVERED_NOTE =
	"no image: this window shows, or may show, a credential that could not be covered in it, most often because a web page there has not reached accessibility yet. The elements listed are usable. Observe again in a moment.";

export const CAPTURE_MASKED_NOTE =
	"no image, on purpose: this window belongs to a password manager or an authentication prompt, and captures mask it. The app is not blocked: elements, ids and actions work as usual, so read and act through them. Never ask the person to unmask it to get pixels.";

export const SYSTEM_PROMPT_NOTE =
	"a macOS system dialog is on screen (see systemPrompts): it belongs to no app you are driving and can block input or capture until it is answered. To read or answer one of kind permission or system-alert, use get_app_state with app set to its owner and window_id to its window_id, then press its button. Allow or turn on access only when the person asked for exactly that grant; otherwise call ask_user, naming what it asks for. One of kind authentication takes a password or Touch ID: you may read it, to say who asks and what for, or press Cancel, but typing into it is refused; when the task needs that prompt and you have enter_saved_password, call it with the window_id, else call ask_user.";

const OVERLAY_NOTE =
	"an overlay (see overlays) covers the app's content and takes input first: act inside it (the elements under its element_index) or dismiss it, then continue.";

export type ActionEffect =
	| "confirmed"
	| "partial"
	| "observed_change"
	| "unverifiable"
	| "suspected_noop"
	| "no_change"
	| "refused";
export type ActionRoute = "accessibility" | "synthetic_events" | "unknown";
export type ActionDelivery = "background" | "foreground" | "not_applicable" | "unknown";
export type ActionEvidenceKind =
	| "value_readback"
	| "selection_readback"
	| "clipboard_change"
	| "file_saved"
	| "window_state"
	| "ax_change"
	| "ax_events"
	| "window_change";
export type EscalationTarget = "pixel" | "foreground" | "page" | "session" | "human";
export type EscalationReason =
	| "route_unavailable"
	| "delivery_failed"
	| "effect_unconfirmed"
	| "suspected_noop"
	| "permission_required"
	| "no_window_target"
	| "stale_observation"
	| "screen_locked"
	| "user_stopped"
	| "needs_user";

export interface ActionEvidence {
	readonly kind: ActionEvidenceKind;
}

/** What the action helper actually did, reported by the helper itself rather than assumed. */
export interface ActionDispatch {
	readonly route: ActionRoute;
	readonly delivery: ActionDelivery;
	/** Set when the first route failed and the action completed through the reported one instead. */
	readonly fallback?: ActionFallback;
	/**
	 * `not_written_by_this_session`: a paste of a clipboard this session never wrote (the person's content, or another
	 * agent's). `not_from_bound_window`: a Copy or Cut changed the clipboard, but not with what the bound window had
	 * selected (the command reached another window), so it is not confirmed.
	 */
	readonly clipboard?: "not_written_by_this_session" | "not_from_bound_window";
	/**
	 * What the action itself read back that proves it took effect where the window's tree shows nothing: the selection
	 * it set (select_text), the pasteboard's change count moving (Edit > Copy), the document's file written (File > Save).
	 */
	readonly confirmed?: "selection_readback" | "clipboard_change" | "file_saved" | "window_state";
	/** The key equivalent of the menu item a menu command pressed, as the app publishes it. */
	readonly shortcut?: string;
	/** The input drew a stroke: pixels, which no accessibility tree describes. */
	readonly stroke?: true;
}

export interface ActionFallback {
	readonly from: ActionRoute;
	readonly reason: string;
}

export interface ActionEscalation {
	readonly target: EscalationTarget;
	readonly reason: EscalationReason;
}

interface ActionEnvelope {
	/**
	 * How strongly this driver can account for the action: `confirmed` needs readback
	 * evidence that the requested value holds, `partial` means some of several updates
	 * were read back, `observed_change` means the target window changed after the
	 * action without proving the requested outcome, `suspected_noop` means no change
	 * was observed, `no_change` means a menu command the app accepted (AXPress) opened
	 * no window and changed nothing read, `unverifiable` means input was delivered with
	 * no evidence either way, and `refused` means nothing was dispatched.
	 */
	readonly effect: ActionEffect;
	/** Which mechanism actually delivered the input. */
	readonly route: ActionRoute;
	readonly delivery: ActionDelivery;
	readonly evidence: readonly ActionEvidence[];
	escalation?: ActionEscalation;
	readonly fallback?: ActionFallback;
}

interface CompactControl {
	readonly id: number;
	readonly role: string;
	readonly label: string | null;
	readonly value?: string | null;
	readonly actions?: readonly string[];
}

interface CompactChanges {
	readonly added: readonly CompactControl[];
	readonly removed: readonly CompactControl[];
	readonly changed: readonly {
		readonly id: number;
		readonly before: CompactControl;
		readonly after: CompactControl;
	}[];
}

export interface WindowEvent {
	readonly id: number;
	readonly ownerPid: number;
	readonly ownerName: string;
	readonly title: string;
	/** macOS put the window on a Space not shown now: it opened, but it may be out of reach (see list_windows). */
	readonly space?: "other";
	/**
	 * The window this one belongs to, when it is a popover or a menu: a window to the WindowServer that accessibility
	 * names none for. It is not observed by its own id; its controls are read through this owner.
	 */
	readonly ownerWindowId?: number;
}

/**
 * The window a post-action read moved to instead of the observed one, and why: a sheet or dialog the observed window
 * opened (`dialog_opened`), the observed sheet or dialog closed and the window it came from took over
 * (`dialog_closed`), the observed window closed and a window this session opened took over (`window_closed`), or the
 * action opened a window while the read was of none of this server's own, or of no window (`window_opened`).
 * A window the session did not open (the person's, another agent's) is never followed: see BoundWindowClosed.
 */
export interface FollowedWindow {
	readonly window_id: number;
	readonly title: string;
	readonly role: string;
	readonly reason: "dialog_opened" | "dialog_closed" | "window_closed" | "window_opened";
}

/**
 * The bound window (or sheet, or dialog) closed. It is reported whenever that happens, so the token never moves to
 * another window silently: with a followed_window beside it, reads went on in that window of this session's;
 * without one, the read is app-level (the menu bar, a token for menu commands only), and the agent observes a window
 * by its id to go on.
 */
export interface BoundWindowClosed {
	readonly window_id: number;
	readonly reason: "dialog_closed" | "window_closed";
}

/**
 * A window a background action left over what the person could see of their own windows, read once the windows it
 * opened or closed have settled: one that came up over the window they work in, or one that landed under it but over
 * another window of theirs (an app behind the person's orders what it opens just under their front window, over
 * everything else). Background delivery never raises a window; this names one the app put there itself, so the agent
 * can say so, and move it, instead of leaving it over the person's work.
 */
export interface RaisedOverUser {
	readonly window_id: number;
	readonly title: string;
	readonly app: string;
	/** The apps whose windows it newly hides part of. */
	readonly over: readonly string[];
}

/** A post-action read, naming the window it followed when it left the observed one, or that the bound one closed. */
export type OutcomeState = AppState & {
	readonly followed_window?: FollowedWindow;
	readonly bound_window_closed?: BoundWindowClosed;
	readonly raised_over_user?: readonly RaisedOverUser[];
	/**
	 * True: the action told the app it is active in a way that can bring its windows over the person's front app (keys
	 * for a native window, an inline name editor, a window a command opens in its press, a menu), allowed because the
	 * person was away from the Mac. While they are at it, such a command is refused instead (USER_PRESENT_WOULD_RAISE)
	 * and keys go without telling the app. With raised_over_user it is always there where presence can be read, true
	 * or false: false is a window that came up over the person's work while they were at the Mac.
	 */
	readonly user_away?: boolean;
};

/** The windows a call left over the person's, and whether the person was at the Mac then (see OutcomeState). */
export type RaiseReport = Pick<OutcomeState, "raised_over_user" | "user_away">;

/** A window opened, closed or followed: evidence the action took effect. */
function windowChanged(windowEvents: readonly WindowEvent[], state: OutcomeState): boolean {
	return windowEvents.length > 0 || state.followed_window !== undefined || state.bound_window_closed !== undefined;
}

/**
 * The action's window events, and the windows it opened that the read did not follow, for the agent to bind to:
 * `new_windows` is always there, empty when the action opened none.
 */
function windowEventFields(windowEvents: readonly WindowEvent[], state: OutcomeState): Record<string, unknown> {
	const opened = windowEvents.filter((event) => event.id !== state.followed_window?.window_id);
	return {
		...(windowEvents.length === 0 ? {} : { windowEvents }),
		new_windows: newWindowsField(opened).new_windows ?? [],
	};
}

/** The windows a call opened, for the agent to bind to; nothing when it opened none. */
export function newWindowsField(opened: readonly WindowEvent[]): { readonly new_windows?: readonly unknown[] } {
	return opened.length === 0
		? {}
		: {
				new_windows: opened.map((event) => ({
					window_id: event.id,
					title: event.title,
					app: event.ownerName,
					...(event.space === undefined ? {} : { space: event.space }),
					...(event.ownerWindowId === undefined ? {} : { owner_window_id: event.ownerWindowId }),
				})),
			};
}

export interface VerificationCheck {
	readonly check: string;
	readonly verified: boolean;
	readonly actual: string;
}

export interface Verification {
	readonly verified: boolean;
	readonly checks: readonly VerificationCheck[];
}

export interface SetFieldStepReport {
	readonly element_index: number;
	readonly requested_value: string;
	/** Absent only when the write failed without saying whether it reached the app. */
	readonly input_dispatched?: boolean;
	readonly observed_value?: string | null;
	readonly status: "verified" | "unverified" | "skipped";
	readonly reason?: string;
	readonly failure?: ToolFailureFields;
}

export interface SetFieldsReport {
	readonly requested: number;
	readonly inputDispatched: number;
	readonly verified: number;
	readonly outcomeVerified: boolean;
	readonly stoppedEarly: boolean;
	/** The refusal reason when the batch was halted by a refusal (`user-stopped`) rather than a step failure. */
	readonly refused?: string;
	readonly uiChanged?: boolean;
	readonly steps: readonly SetFieldStepReport[];
}

/** How one batch step actually dispatched, plus any detail the dispatcher itself reports. */
export interface StepDispatch extends ActionDispatch {
	readonly detail?: unknown;
	readonly unconfirmed?: string;
	readonly alreadySatisfied?: boolean;
}

export interface RunHandsLaneReport {
	readonly hand: "left" | "right" | "vision";
	readonly lane: "keyboard" | "pointer" | "vision";
	/** The chunk this lane ran in; only chunked calls carry it. */
	readonly chunk?: number;
	/** What this hand meant to do, as the call gave it; its cursor carried it as its purpose. */
	readonly intent?: string;
	readonly status: "completed" | "failed" | "aborted" | "not_started";
	readonly resources: readonly string[];
	readonly steps: readonly RunStepReport[];
	readonly started_ms: number | null;
	readonly finished_ms: number | null;
	readonly wait_ms: number;
	readonly duration_ms: number;
	readonly error?: string;
}

export interface RunHandsVisionReport {
	readonly captured: boolean;
	readonly width: number;
	readonly height: number;
	readonly bytes: number;
	readonly duration_ms: number;
	/** "hot" frames come from the speculative refresher; age says how stale the pixels are. */
	readonly source?: "hot" | "live";
	readonly frame_age_ms?: number;
	readonly image_index?: number;
	readonly unavailable?: string;
}

export interface RunHandsChunkReport {
	readonly chunk: number;
	/** skipped: an earlier chunk failed or the run was stopped, so none of this chunk's input was sent. */
	readonly status: "completed" | "failed" | "aborted" | "skipped";
	readonly lanes: readonly RunHandsLaneReport["lane"][];
	readonly overlap_ms: number;
	readonly vision?: RunHandsVisionReport;
	/** The chunk's expect checked on the read after its input; a miss fails the chunk and sends no later one. */
	readonly verification?: Verification;
	/** Why the read for the chunk's expect failed, which fails the chunk the same way. */
	readonly error?: string;
}

export interface RunHandsReport {
	readonly policy: "auto" | "never" | "always";
	readonly overlap_ms: number;
	readonly sequential_estimate_ms: number;
	readonly aborted: boolean;
	readonly lanes: readonly RunHandsLaneReport[];
	readonly unstarted?: readonly string[];
	readonly vision?: RunHandsVisionReport;
	/** A chunked call: true when a chunk failed (a lane or its expect), so no later chunk was sent. */
	readonly stoppedEarly?: boolean;
	readonly chunks?: readonly RunHandsChunkReport[];
}

export interface RunStepReport {
	readonly step: number;
	readonly type: string;
	/** Absent only if a driver failed during a post and could not say whether input reached the app. */
	readonly input_dispatched?: boolean;
	readonly failure?: ToolFailureFields;
	/** `satisfied` means the requested state already held; it dispatches no input. */
	readonly status: "dispatched" | "satisfied" | "skipped" | "failed";
	readonly reason?: string;
	/** A check refused the step before anything was sent, saying why (SAVE_NAME_IS_PATH): its code and how to go on. */
	readonly refusal?: { readonly code: string; readonly hint: string };
	readonly route?: ActionRoute;
	readonly delivery?: ActionDelivery;
	readonly fallback?: ActionFallback;
	readonly clipboard?: ActionDispatch["clipboard"];
	readonly stroke?: true;
	/** What the step read back itself that proves it took effect (see ActionDispatch.confirmed). */
	readonly evidence?: NonNullable<ActionDispatch["confirmed"]>;
	/** The app answered the step with this AX error, yet the read after it shows the step took effect. */
	readonly ax_error_overruled?: number;
	/** The element a `target` step resolved to in the fresh read, so the caller can see what was acted on. */
	readonly resolved_element?: { readonly id: number; readonly role: string; readonly label: string | null };
	/** How a step with a `find` field located its target: by which channel, and how far it had to scroll. */
	readonly found?: {
		readonly found_by?: "accessibility" | "vision";
		readonly pages_scrolled: number;
		readonly direction: string;
		/** The target existed but was outside its scroll area, so it was scrolled into view (AXScrollToVisible). */
		readonly scrolled_into_view?: boolean;
		/** not-needed, used, off, or skipped: <why the window could not be read from pixels>. */
		readonly vision: string;
		readonly matched_text?: string;
		/** The last read was cut short, so a miss does not mean the target is absent. */
		readonly partial_read?: PartialRead;
	};
	readonly detail?: unknown;
}

export interface RunStepsReport {
	readonly requested: number;
	readonly completed: number;
	readonly stoppedEarly: boolean;
	/** The refusal reason when the batch was halted by a refusal (`user-stopped`) rather than a step failure. */
	readonly refused?: string;
	readonly uiChanged?: boolean;
	/** Windows of the app the batch closed (a sheet its Return answered): evidence it took effect, as one opening is. */
	readonly closed_windows?: readonly { readonly window_id: number; readonly title: string }[];
	readonly steps: readonly RunStepReport[];
}

export function verificationResult(verification: Verification, state: AppState, observationToken?: string): ToolResult {
	const content: ToolContent[] = [
		{
			type: "text",
			text: JSON.stringify(
				{
					verified: verification.verified,
					checks: verification.checks,
					app: state.app,
					bundleId: state.bundleId,
					pid: state.pid,
					...(observationToken === undefined ? {} : { observation_token: observationToken }),
				},
				null,
				2,
			),
		},
	];
	return { content };
}

export function describeElement(element: AXTreeElement): string {
	const shown = withoutSecret(element);
	return `${shown.role} ${JSON.stringify(shown.label ?? shown.value ?? "")}`;
}

const REFUSAL_ESCALATIONS: Readonly<Record<string, ActionEscalation>> = {
	"window-missing": { target: "session", reason: "no_window_target" },
	"window-changed": { target: "session", reason: "no_window_target" },
	"window-bounds-changed": { target: "session", reason: "no_window_target" },
	"stale-observation-token": { target: "session", reason: "stale_observation" },
	"token-observation-mismatch": { target: "session", reason: "stale_observation" },
	"element-not-observed": { target: "session", reason: "stale_observation" },
	"observation-replaced": { target: "session", reason: "stale_observation" },
	"app-not-frontmost": { target: "foreground", reason: "delivery_failed" },
	"app-not-approved": { target: "human", reason: "needs_user" },
	"url-blocked": { target: "human", reason: "needs_user" },
	"screen-locked": { target: "human", reason: "screen_locked" },
	"user-stopped": { target: "human", reason: "user_stopped" },
	"control-handoff": { target: "session", reason: "stale_observation" },
	"url-unavailable": { target: "session", reason: "route_unavailable" },
	"shell-refused": { target: "session", reason: "route_unavailable" },
	"raw-event-refused": { target: "session", reason: "route_unavailable" },
	"script-loading-refused": { target: "session", reason: "route_unavailable" },
	"jxa-refused": { target: "session", reason: "route_unavailable" },
	"lease-required": { target: "human", reason: "needs_user" },
	"lease-expired": { target: "human", reason: "needs_user" },
	"lease-window-gone": { target: "human", reason: "needs_user" },
	"lease-region-exceeded": { target: "human", reason: "needs_user" },
	"lease-tool-forbidden": { target: "human", reason: "needs_user" },
};

/**
 * A refusal is a result, not a crash: nothing was dispatched, so the answer must say that
 * plainly and point at the next honest step instead of leaving the caller to parse prose.
 */
export function lockRefusalResult(error: unknown): ToolResult | undefined {
	return error instanceof Error && error.message.startsWith("Computer Use is paused because the Mac is locked.")
		? refusalResult("screen-locked", error.message)
		: undefined;
}

const GENERIC_NEXT_STEP = "Nothing was dispatched; observe the app again before retrying.";

/** The detail as full sentences, then the next step, unless the detail already says nothing went out and what to do. */
function refusalMessage(detail: string, nextStep: string): string {
	const sentence = /[.!?]$/.test(detail.trim()) ? detail.trim() : `${detail.trim()}.`;
	const saysItself = /Nothing was (sent|dispatched)/.test(sentence);
	return saysItself && nextStep === GENERIC_NEXT_STEP ? sentence : `${sentence} ${nextStep}`;
}

/** `failure` carries a refusal's own code, retry rule, hint and evidence to the error envelope (see typedFailure). */
export function refusalResult(reason: string, detail?: string, failure?: ToolFailureFields): ToolResult {
	const escalation = REFUSAL_ESCALATIONS[reason] ?? { target: "session", reason: "route_unavailable" };
	const message = detail ?? `input was refused: ${reason}`;
	const nextStep =
		reason === "screen-locked"
			? "Nothing was dispatched; call ask_user to ask the user to unlock the Mac before observing again."
			: reason === "user-stopped"
				? "Nothing was dispatched. Do not retry; tell the user."
				: reason === "control-handoff"
					? "Nothing was dispatched; observe the app again and verify the target window has not changed before acting."
					: reason === "window-leased"
						? "Nothing was dispatched; work in a window of your own, or retry once that session has let this one go."
						: escalation.target === "human"
							? "Nothing was dispatched; call ask_user to request human help. Host policy must still authorize the app or URL before retrying."
							: GENERIC_NEXT_STEP;
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: JSON.stringify(
					{
						actionDispatched: false,
						effect: "refused" satisfies ActionEffect,
						route: "unknown" satisfies ActionRoute,
						delivery: "not_applicable" satisfies ActionDelivery,
						evidence: [],
						reason,
						escalation,
						...(reason === "control-handoff" ? { control_handoff: true } : {}),
						paused: true,
						needsExplicitObservation: true,
						message: refusalMessage(message, nextStep),
						...(failure === undefined ? {} : { failure }),
					},
					null,
					2,
				),
			},
		],
	};
}

export { textResult };

/** `result` with `fields` added to its JSON answer; a result that carries no JSON object is returned as it is. */
export function withAnswerFields(result: ToolResult, fields: Record<string, unknown>): ToolResult {
	let index = result.content.length - 1;
	while (index >= 0 && result.content[index]?.type !== "text") {
		index -= 1;
	}
	const item = result.content[index];
	if (item?.type !== "text") {
		return result;
	}
	let answer: unknown;
	try {
		answer = JSON.parse(item.text);
	} catch {
		return result;
	}
	if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
		return result;
	}
	const content = [...result.content];
	content[index] = { type: "text", text: JSON.stringify({ ...answer, ...fields }) };
	return { ...result, content };
}

export function stateResult(
	state: AppState,
	observationToken?: string,
	elementFormat?: ElementFormat,
	timing?: Readonly<Record<string, number>>,
	/** False when the caller named its own element budget or subtree: then every element read is listed. */
	capOutOfView = true,
	/** What earlier sessions learned about the app, on its first observation in this one; it leads the answer. */
	known?: KnownSection,
): ToolResult {
	const extra = observationToken === undefined ? {} : { observation_token: observationToken };
	return stateToolResult(
		state,
		{ ...extra, ...(timing === undefined || Object.keys(timing).length === 0 ? {} : { timing_ms: timing }) },
		{ elementFormat, capOutOfView, ...(known === undefined ? {} : { lead: { known } }) },
	);
}

/**
 * "table" sends each element as one tab-separated row under element_columns instead of a JSON
 * object: the same facts at roughly a fifth of the size, which is most of an observation's cost.
 */
export type ElementFormat = "json" | "table";

const ELEMENT_TABLE_COLUMNS = "id\trole\tlabel\tvalue\tframe(x,y,w,h)\tactions\tchildren";
/** The columns of a table an agent reads a window from: an element that holds nothing is where a click on it lands. */
const READING_TABLE_COLUMNS = "id\trole\tlabel\tvalue\tframe(x,y,w,h; x,y=centre)\tactions\tchildren";

const TABLE_CELL_BREAK = /[\t\r\n]/;
const TABLE_CELL_BREAKS = /[\t\r\n]+/g;

function tableCell(value: string | null): string {
	if (value === null) return "";
	return TABLE_CELL_BREAK.test(value) ? value.replace(TABLE_CELL_BREAKS, " ") : value;
}

function withoutAxPrefix(name: string): string {
	return name.startsWith("AX") ? name.slice(2) : name;
}

/** Whether `frame` has an area and none of it lies inside a view `width` by `height` whose origin is the frame space's. */
function outsideView(frame: AXTreeElement["frame"], width: number, height: number): boolean {
	return (
		frame.width > 0 &&
		frame.height > 0 &&
		(frame.x >= width || frame.y >= height || frame.x + frame.width <= 0 || frame.y + frame.height <= 0)
	);
}

/**
 * The elements a table lists: every one with any part in the window's view, and of those wholly outside it (rows a
 * list has scrolled out of view, with everything inside them) only the first MAX_OUT_OF_VIEW_ELEMENTS in walk order.
 * A container stays while anything in it is in view, and the ones left out are counted. Their ids stay valid: they
 * are only not listed.
 */
function elementsInView(
	elements: readonly AXTreeElement[],
	state: Pick<AppState, "windowBounds" | "screenshotWidth" | "screenshotHeight">,
): { readonly elements: readonly AXTreeElement[]; readonly omitted: number } {
	const { screenshotWidth: width, screenshotHeight: height } = state;
	// Only a window's own frame space has a view to be outside of.
	if (state.windowBounds === undefined || width <= 0 || height <= 0) {
		return { elements, omitted: 0 };
	}
	// Children follow their parent in walk order, so one pass from the end knows each element's whole subtree.
	const outside = new Set<number>();
	for (let index = elements.length - 1; index >= 0; index -= 1) {
		const element = elements[index];
		if (
			element !== undefined &&
			outsideView(element.frame, width, height) &&
			element.children.every((child) => outside.has(child))
		) {
			outside.add(element.id);
		}
	}
	if (outside.size <= MAX_OUT_OF_VIEW_ELEMENTS) {
		return { elements, omitted: 0 };
	}
	let kept = 0;
	const dropped = new Set<number>();
	for (const element of elements) {
		if (outside.has(element.id)) {
			kept += 1;
			if (kept > MAX_OUT_OF_VIEW_ELEMENTS) {
				dropped.add(element.id);
			}
		}
	}
	return {
		elements: elements
			.filter((element) => !dropped.has(element.id))
			.map((element) =>
				element.children.some((child) => dropped.has(child))
					? { ...element, children: element.children.filter((child) => !dropped.has(child)) }
					: element,
			),
		omitted: dropped.size,
	};
}

/** A menu's items by title; an item that opens a submenu is `{ title: [its items] }`. Separators have no title. */
type MenuItems = (string | { [title: string]: MenuItems })[];

/**
 * The app's menu bar as the paths invoke_menu takes, in place of one row per menu item: a few hundred items are
 * about a fifth of the size this way, and a path is how a menu command is sent. Undefined when the tree has no menu
 * bar; `rest` is the tree without it.
 */
function menuBarPaths(
	elements: readonly AXTreeElement[],
): { readonly menus: { [title: string]: MenuItems }; readonly rest: readonly AXTreeElement[] } | undefined {
	const bars = elements.filter((element) => element.role === "AXMenuBar");
	if (bars.length === 0) {
		return undefined;
	}
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const inBar = new Set<number>();
	const itemsOf = (parent: AXTreeElement): MenuItems => {
		const items: MenuItems = [];
		for (const id of parent.children) {
			const child = byId.get(id);
			if (child === undefined) continue;
			inBar.add(child.id);
			if (child.role === "AXMenu") {
				items.push(...itemsOf(child));
				continue;
			}
			const inside = itemsOf(child);
			const title = child.label ?? child.value;
			if (title === null || title === "") continue;
			items.push(inside.length === 0 ? title : { [title]: inside });
		}
		return items;
	};
	const menus: { [title: string]: MenuItems } = {};
	for (const bar of bars) {
		inBar.add(bar.id);
		for (const entry of itemsOf(bar)) {
			if (typeof entry !== "string") Object.assign(menus, entry);
		}
	}
	return { menus, rest: elements.filter((element) => !inBar.has(element.id)) };
}

/** The app's other windows an agent can name, by id and title: the observed one and untitled helper windows are left out. */
function otherWindowFields(state: AppState): Record<string, unknown> {
	const named = (state.windowCandidates ?? []).filter((window) => window.id !== state.windowId && window.title !== "");
	if (named.length === 0) {
		return {};
	}
	return {
		windowCandidates: named.slice(0, MAX_WINDOW_CANDIDATES).map(({ id, title }) => ({ id, title })),
		...(named.length > MAX_WINDOW_CANDIDATES
			? { windowCandidatesOmitted: named.length - MAX_WINDOW_CANDIDATES }
			: {}),
	};
}

/** What a row says of its element apart from its id, its place and what it holds. */
function rowText(element: AXTreeElement): { readonly before: string; readonly actions: string } {
	// A row carries no value of its own, so the cell says when it is part of the selection.
	const value = tableCell(element.value ?? (element.selected === true ? "selected" : null));
	return {
		before: `${withoutAxPrefix(element.role)}\t${tableCell(element.label)}\t${value}`,
		actions: element.actions.length === 0 ? "" : element.actions.map(withoutAxPrefix).join(","),
	};
}

function elementRow(element: AXTreeElement): string {
	const { frame } = element;
	const bounds = `${Math.round(frame.x)},${Math.round(frame.y)},${Math.round(frame.width)},${Math.round(frame.height)}`;
	const text = rowText(element);
	return `${element.id}\t${text.before}\t${bounds}\t${text.actions}\t${element.children.join(",")}`;
}

/** Containers that can be there only to hold something: with no label, value or action they say nothing themselves. */
const WRAPPER_ROLES: ReadonlySet<string> = new Set([
	"AXGroup",
	"AXSplitGroup",
	"AXScrollArea",
	"AXLayoutArea",
	"AXCell",
]);
/** Roles that are there to be read, so one that only says what the control beside it says adds nothing. */
const READ_ONLY_TEXT_ROLES: ReadonlySet<string> = new Set(["AXStaticText", "AXImage", "AXUnknown"]);

/** Ids in order as an id cell writes them: a run of ids that follow one another is `first-last`. */
export function idList(ids: readonly number[]): string {
	const parts: string[] = [];
	for (let index = 0; index < ids.length; ) {
		let end = index;
		while (ids[end + 1] === (ids[end] ?? Number.NaN) + 1) end += 1;
		parts.push(end === index ? String(ids[index]) : `${ids[index]}-${ids[end]}`);
		index = end + 1;
	}
	return parts.join(",");
}

/**
 * The rows an agent reads a window from: everything it can act on or read, and nothing that only repeats.
 *
 * - A wrapper (an unlabelled group, split group, scroll area, layout area or cell with no value and no action) that
 *   holds one element is left out and that element takes its place. So is one that is its parent's only element and
 *   has no label or the parent's: what it holds is then listed under the parent. Never both of two nested wrappers
 *   where that would spill a group's elements among its parent's others.
 * - A static text, image or unknown element with no action that says only what its parent's label or the label of
 *   a control beside it says is left out.
 * - Of elements that hold nothing and say the same (one role, label, value and actions), the first
 *   {@link REPEATED_ROWS_LISTED} are listed and the rest named by id in one row without a frame; elements with no text
 *   of their own are told apart only by where they are, so each keeps its row.
 * - An element that holds nothing is listed with its centre, where a click on it lands; one that holds others with its
 *   whole frame.
 *
 * An element in `pinned` (an overlay's own) always has its row. Ids left out stay valid: they are only not listed.
 */
function readingRows(
	elements: readonly AXTreeElement[],
	pinned: ReadonlySet<number>,
): { readonly rows: string[]; readonly merged: boolean } {
	const byId = new Map<number, AXTreeElement>();
	for (const element of elements) byId.set(element.id, element);
	const parentOf = new Map<number, AXTreeElement>();
	const childrenById = new Map<number, number[]>();
	for (const element of elements) {
		if (element.children.length === 0) continue;
		const children: number[] = [];
		for (const child of element.children) {
			if (!byId.has(child)) continue;
			children.push(child);
			if (!parentOf.has(child)) parentOf.set(child, element);
		}
		childrenById.set(element.id, children);
	}
	const empty: readonly number[] = [];
	const heldBy = (element: AXTreeElement) => childrenById.get(element.id) ?? empty;

	// Parents come before what they hold, so a wrapper knows whether the one around it stays.
	const leftOut = new Set<number>();
	for (const element of elements) {
		if (
			pinned.has(element.id) ||
			!WRAPPER_ROLES.has(element.role) ||
			element.actions.length > 0 ||
			element.value !== null ||
			element.selected === true
		) {
			continue;
		}
		const label = element.label ?? "";
		const parent = parentOf.get(element.id);
		const onlyOfKeptParent =
			parent !== undefined &&
			!leftOut.has(parent.id) &&
			heldBy(parent).length === 1 &&
			(label === "" || label === parent.label);
		if ((label === "" && heldBy(element).length === 1) || onlyOfKeptParent) leftOut.add(element.id);
	}
	const holds = new Map<number, number[]>();
	const listedUnder = (element: AXTreeElement, seen: Set<number>): number[] =>
		heldBy(element).flatMap((child) => {
			const inside = byId.get(child);
			if (inside === undefined || seen.has(child)) return [];
			seen.add(child);
			return leftOut.has(child) ? listedUnder(inside, seen) : [child];
		});
	const listedParent = new Map<number, AXTreeElement>();
	const kept = elements.filter((element) => !leftOut.has(element.id));
	for (const element of kept) {
		if (element.children.length === 0) continue;
		const held = listedUnder(element, new Set([element.id]));
		holds.set(element.id, held);
		for (const child of held) listedParent.set(child, element);
	}
	const top = kept.filter((element) => !listedParent.has(element.id)).map((element) => element.id);

	// A wide list can have thousands of labels next to the same controls. Index those controls
	// once per visible parent, after wrapper removal, rather than rescanning the list for every label.
	const labelsByParent = new Map<number | undefined, Set<string>>();
	const beside = (parent: AXTreeElement | undefined): Set<string> => {
		const cached = labelsByParent.get(parent?.id);
		if (cached !== undefined) return cached;
		const labels = new Set<string>();
		for (const id of parent === undefined ? top : (holds.get(parent.id) ?? [])) {
			const other = byId.get(id);
			if (other?.label && !READ_ONLY_TEXT_ROLES.has(other.role)) labels.add(other.label);
		}
		labelsByParent.set(parent?.id, labels);
		return labels;
	};
	const repeats = new Set<number>();
	for (const element of kept) {
		if (
			pinned.has(element.id) ||
			!READ_ONLY_TEXT_ROLES.has(element.role) ||
			element.actions.length > 0 ||
			(holds.get(element.id)?.length ?? 0) > 0
		) {
			continue;
		}
		const said = element.label || element.value;
		if (!said || (element.value && element.value !== said)) continue;
		const parent = listedParent.get(element.id);
		if (parent?.label === said || beside(parent).has(said)) repeats.add(element.id);
	}

	const listed = kept.filter((element) => !repeats.has(element.id));
	if (repeats.size > 0) {
		for (const [id, children] of holds) {
			const visible = children.filter((child) => !repeats.has(child));
			holds.set(id, visible);
		}
	}
	const heldOf = (element: AXTreeElement) => holds.get(element.id) ?? empty;
	const alike = new Map<string, AXTreeElement[]>();
	const texts = listed.map(rowText);
	for (const [index, element] of listed.entries()) {
		const says = (element.label ?? "") !== "" || (element.value ?? "") !== "";
		if (!says || pinned.has(element.id) || heldOf(element).length > 0) continue;
		const text = texts[index];
		if (text === undefined) continue;
		const key = `${text.before}\t${text.actions}`;
		const group = alike.get(key);
		if (group === undefined) {
			alike.set(key, [element]);
		} else {
			group.push(element);
		}
	}
	const restOf = new Map<number, readonly number[]>();
	const inRest = new Set<number>();
	for (const group of alike.values()) {
		// One row for a single element more would save nothing.
		if (group.length <= REPEATED_ROWS_LISTED + 1) continue;
		const rest = group.slice(REPEATED_ROWS_LISTED).map((element) => element.id);
		const first = rest[0];
		if (first === undefined) continue;
		restOf.set(first, rest);
		for (const id of rest) inRest.add(id);
	}

	const rows: string[] = [];
	for (const [index, element] of listed.entries()) {
		const text = texts[index];
		if (text === undefined) continue;
		const rest = restOf.get(element.id);
		if (rest !== undefined) {
			rows.push(`${idList(rest)}\t${text.before}\t\t${text.actions}\t`);
			continue;
		}
		if (inRest.has(element.id)) continue;
		const held = heldOf(element);
		const { x, y, width, height } = element.frame;
		const place =
			held.length === 0
				? `${Math.round(x + width / 2)},${Math.round(y + height / 2)}`
				: `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`;
		rows.push(`${element.id}\t${text.before}\t${place}\t${text.actions}\t${held.join(",")}`);
	}
	return { rows, merged: restOf.size > 0 };
}

export function observedActionResult(
	state: OutcomeState,
	contextUnchanged: boolean,
	observationToken?: string,
	windowEvents: readonly WindowEvent[] = [],
	dispatch?: ActionDispatch,
	extra: Record<string, unknown> = {},
	timing?: Readonly<Record<string, number>>,
	/**
	 * The action was a menu command or a drag, read back whole: when that read shows nothing came of it, the effect says
	 * no_change, not a weaker guess. A read that cannot be compared with the observation proves nothing either way.
	 */
	menuCommand = false,
): ToolResult {
	const observationStatus = contextUnchanged ? axObservationStatus(state) : "context-changed";
	const setValue = extra["setValue"];
	const envelope = actionEnvelope({
		dispatch,
		minimized: state.windowOffscreen === "minimized",
		observationStatus,
		menuCommand,
		windowChanged:
			windowChanged(windowEvents, state) ||
			(Array.isArray(extra["closed_windows"]) && extra["closed_windows"].length > 0),
		commitNeeded:
			typeof setValue === "object" &&
			setValue !== null &&
			"commit_needed" in setValue &&
			setValue.commit_needed === true,
		itemsStayed:
			typeof extra["dragged_items"] === "object" &&
			extra["dragged_items"] !== null &&
			"moved" in extra["dragged_items"] &&
			extra["dragged_items"].moved === false,
		readbackConfirmed:
			typeof extra["setValue"] === "object" &&
			extra["setValue"] !== null &&
			"verified" in extra["setValue"] &&
			extra["setValue"].verified === true,
	});
	return stateToolResult(
		state,
		{
			...extra,
			...(timing === undefined ? {} : { timing_ms: timing }),
			actionDispatched: true,
			observationStatus,
			paused: observationToken === undefined,
			needsExplicitObservation: observationToken === undefined,
			...envelopeFields(envelope),
			...(dispatch?.clipboard === undefined ? {} : { clipboard: dispatch.clipboard }),
			...windowEventFields(windowEvents, state),
			...(observationToken === undefined ? {} : { observation_token: observationToken }),
		},
		{ boundDiff: true },
	);
}

function actionEnvelope(input: {
	readonly dispatch: ActionDispatch | undefined;
	readonly minimized?: boolean;
	/** A batch knows its outcome across all steps, not just the last AX observation. */
	readonly batchEffect?: ActionEffect;
	readonly observationStatus: "changed" | "unchanged" | "unavailable" | "context-changed";
	readonly windowChanged: boolean;
	readonly readbackConfirmed?: boolean;
	readonly menuCommand?: boolean;
	/** A Finder drag whose files are all still listed where they were: whatever else changed, nothing moved. */
	readonly itemsStayed?: boolean;
	/**
	 * The value was written into a field whose content takes effect only once confirmed (a name Finder shows, or its
	 * inline editor before Return): the field changing on screen is no change to the file, so it is never called one.
	 */
	readonly commitNeeded?: boolean;
}): ActionEnvelope {
	const confirmedByAction = input.dispatch?.confirmed;
	const observedEffect: ActionEffect =
		input.commitNeeded === true
			? "unverifiable"
			: input.readbackConfirmed === true || confirmedByAction !== undefined
				? "confirmed"
				: input.itemsStayed === true
					? "no_change"
					: input.windowChanged
						? "observed_change"
						: input.menuCommand === true &&
								input.observationStatus === "unchanged" &&
								input.dispatch?.stroke !== true
							? "no_change"
							: input.observationStatus === "unchanged" && input.dispatch?.stroke !== true
								? "suspected_noop"
								: input.observationStatus === "changed"
									? "observed_change"
									: "unverifiable";
	const reported = input.batchEffect ?? observedEffect;
	const effect = input.minimized && reported === "suspected_noop" ? "unverifiable" : reported;
	const evidence: ActionEvidence[] = [];
	if (input.readbackConfirmed === true && effect === "confirmed") {
		evidence.push({ kind: "value_readback" });
	}
	if (confirmedByAction !== undefined && effect === "confirmed") {
		evidence.push({ kind: confirmedByAction });
	}
	if (effect === "observed_change" && input.observationStatus === "changed") {
		evidence.push({ kind: "ax_change" });
	}
	if (input.windowChanged) {
		evidence.push({ kind: "window_change" });
	}
	return {
		effect,
		route: input.dispatch?.route ?? "unknown",
		delivery: input.dispatch?.delivery ?? "unknown",
		evidence,
		...(input.minimized ? {} : escalationFor(effect, input.dispatch)),
		...(input.dispatch?.fallback === undefined ? {} : { fallback: input.dispatch.fallback }),
	};
}

function escalationFor(effect: ActionEffect, dispatch: ActionDispatch | undefined): { escalation?: ActionEscalation } {
	if (effect === "suspected_noop" || effect === "no_change") {
		return {
			escalation:
				dispatch?.route === "accessibility"
					? { target: "pixel", reason: "suspected_noop" }
					: { target: "foreground", reason: "suspected_noop" },
		};
	}
	if (effect === "unverifiable") {
		return { escalation: { target: "page", reason: "effect_unconfirmed" } };
	}
	return {};
}

function envelopeFields(envelope: ActionEnvelope): Record<string, unknown> {
	return {
		effect: envelope.effect,
		route: envelope.route,
		delivery: envelope.delivery,
		evidence: envelope.evidence,
		...(envelope.escalation === undefined ? {} : { escalation: envelope.escalation }),
		...(envelope.fallback === undefined ? {} : { fallback: envelope.fallback }),
	};
}

export function observedSetFieldsResult(
	state: AppState,
	report: SetFieldsReport,
	contextUnchanged: boolean,
	observationToken?: string,
	timing?: Readonly<Record<string, number>>,
): ToolResult {
	const observationStatus = contextUnchanged ? axObservationStatus(state) : "context-changed";
	const { actionDispatched } = setFieldsDelivery(report);
	const effect: ActionEffect =
		actionDispatched === false
			? "refused"
			: report.verified === 0
				? "unverifiable"
				: report.outcomeVerified
					? "confirmed"
					: "partial";
	const envelope = actionEnvelope({
		dispatch: actionDispatched === true ? { route: "accessibility", delivery: "background" } : undefined,
		batchEffect: effect,
		observationStatus,
		windowChanged: false,
		readbackConfirmed: report.outcomeVerified,
	});
	return stateToolResult(
		state,
		{
			...(actionDispatched === undefined ? {} : { actionDispatched }),
			observationStatus,
			paused: observationToken === undefined,
			needsExplicitObservation: observationToken === undefined,
			setFields: report,
			...(timing === undefined ? {} : { timing_ms: timing }),
			...envelopeFields(envelope),
			...(observationToken === undefined ? {} : { observation_token: observationToken }),
		},
		{ boundDiff: true },
	);
}

/**
 * Whether a set_fields call sent input: yes once a write went out; unknown (no `actionDispatched`) while a failed write
 * may have reached the app; no only when every step is known to have sent nothing.
 */
export function setFieldsDelivery(report: SetFieldsReport) {
	if (report.inputDispatched > 0) return { actionDispatched: true };
	const failure = report.steps.find((step) => step.failure !== undefined)?.failure;
	return {
		actionDispatched: report.steps.some((step) => step.input_dispatched === undefined) ? undefined : false,
		...(failure === undefined ? {} : { failure }),
	};
}

export interface DeferredOutcomeSettleReport {
	readonly events: number;
	readonly settleMs: number;
}

const DEFERRED_OUTCOME_NOTE =
	"outcome deferred: the result read was skipped for speed, so no fresh tree or screenshot is attached. observation_token stays valid for the next action: keyboard, x/y pointer and menu input, and elements this action did not change. Its element ids predate this action, so observe again (get_app_state or find_elements) only before targeting an element this action may have added, moved or changed";

/** The answer for a deferred outcome: identity from the observation, effect from the app's own events. */
export function deferredHandsResult(
	observation: InputObservation,
	report: RunHandsReport,
	settle: DeferredOutcomeSettleReport,
	observationToken: string | undefined,
	dispatch: ActionDispatch | undefined,
	timing?: Readonly<Record<string, number>>,
	extraImages: readonly ToolContent[] = [],
): ToolResult {
	const effect: ActionEffect = settle.events > 0 ? "observed_change" : "unverifiable";
	const evidence: ActionEvidence[] = settle.events > 0 ? [{ kind: "ax_events" }] : [];
	const result = textResult(
		JSON.stringify(
			{
				pid: observation.pid,
				bundle_id: observation.bundleId,
				window_id: observation.windowId,
				window_bounds: observation.windowBounds,
				actionDispatched: true,
				observationStatus: "deferred",
				outcome: "deferred",
				paused: observationToken === undefined,
				needsExplicitObservation: false,
				outcome_note: DEFERRED_OUTCOME_NOTE,
				hands: report,
				ax_events: settle.events,
				settle_ms: settle.settleMs,
				...(timing === undefined ? {} : { timing_ms: timing }),
				effect,
				route: dispatch?.route ?? "unknown",
				delivery: dispatch?.delivery ?? "unknown",
				evidence,
				...(observationToken === undefined ? {} : { observation_token: observationToken }),
			},
			null,
			2,
		),
	);
	return extraImages.length === 0 ? result : { content: [...result.content, ...extraImages] };
}

export function observedHandsResult(
	state: OutcomeState,
	report: RunHandsReport,
	verification: Verification | undefined,
	contextUnchanged: boolean,
	observationToken?: string,
	windowEvents: readonly WindowEvent[] = [],
	dispatch?: ActionDispatch,
	timing?: Readonly<Record<string, number>>,
	extraImages: readonly ToolContent[] = [],
): ToolResult {
	const observationStatus = contextUnchanged ? axObservationStatus(state) : "context-changed";
	const anyDispatched = report.lanes.some((lane) => lane.steps.some((step) => step.input_dispatched));
	const unknown =
		!anyDispatched && report.lanes.some((lane) => lane.steps.some((step) => step.failure?.delivery === "unknown"));
	const anyFailed = report.lanes.some((lane) => lane.status === "failed" || lane.status === "aborted");
	const effect: ActionEffect = unknown
		? "unverifiable"
		: verification?.verified === true && !anyFailed
			? "confirmed"
			: !anyDispatched
				? "refused"
				: anyFailed || report.aborted || report.stoppedEarly === true
					? "partial"
					: windowChanged(windowEvents, state)
						? "observed_change"
						: observationStatus === "unchanged" &&
								!report.lanes.some((lane) => lane.steps.some((step) => step.stroke === true))
							? "suspected_noop"
							: observationStatus === "changed"
								? "observed_change"
								: "unverifiable";
	const envelope = actionEnvelope({
		dispatch: dispatch ?? { route: "unknown", delivery: "unknown" },
		batchEffect: effect,
		minimized: state.windowOffscreen === "minimized",
		observationStatus,
		windowChanged: windowChanged(windowEvents, state),
		readbackConfirmed: verification?.verified === true,
	});
	return stateToolResult(
		state,
		{
			...(unknown ? {} : { actionDispatched: anyDispatched }),
			observationStatus,
			paused: observationToken === undefined,
			needsExplicitObservation: observationToken === undefined,
			hands: report,
			...(timing === undefined ? {} : { timing_ms: timing }),
			...(verification === undefined ? {} : { verification }),
			...envelopeFields(envelope),
			...windowEventFields(windowEvents, state),
			...(observationToken === undefined ? {} : { observation_token: observationToken }),
		},
		{ boundDiff: true },
		extraImages,
	);
}

export function observedRunStepsResult(
	state: OutcomeState,
	report: RunStepsReport,
	verification: Verification | undefined,
	contextUnchanged: boolean,
	observationToken?: string,
	windowEvents: readonly WindowEvent[] = [],
	timing?: Readonly<Record<string, number>>,
): ToolResult {
	const observationStatus = contextUnchanged ? axObservationStatus(state) : "context-changed";
	// A wait dispatches no input: a run of waits that were all satisfied confirmed what it waited for.
	const waitedOnly = report.steps.length > 0 && report.steps.every((step) => step.status === "satisfied");
	const dispatched = report.steps.filter((step) => step.input_dispatched).length;
	const unknown = dispatched === 0 && report.steps.some((step) => step.failure?.delivery === "unknown");
	// The final read is compared with the batch's own last read (a wait, a step's read-back), so "unchanged" there only
	// says nothing changed since: a change the batch's reads already saw (the folder its AXOpen opened) is its effect.
	const seen = observationStatus === "unchanged" && report.uiChanged === true ? "changed" : observationStatus;
	// What steps read back themselves (a selection set, the pasteboard changed) shows in no tree: it is evidence too.
	const readBack = [...new Set(report.steps.flatMap((step) => (step.evidence === undefined ? [] : [step.evidence])))];
	// A step confirmed by its own read-back is confirmed here as the same tool call alone is: a batch whose every step
	// that sent input was is confirmed.
	const selfConfirmed =
		dispatched > 0 && report.steps.every((step) => !step.input_dispatched || step.evidence !== undefined);
	const windowsChanged = windowChanged(windowEvents, state) || (report.closed_windows?.length ?? 0) > 0;
	const effect: ActionEffect = unknown
		? "unverifiable"
		: !report.stoppedEarly && (verification?.verified === true || waitedOnly || selfConfirmed)
			? "confirmed"
			: dispatched > 0 && report.stoppedEarly
				? "partial"
				: dispatched === 0
					? "refused"
					: windowsChanged || readBack.length > 0
						? "observed_change"
						: seen === "unchanged" && !report.steps.some((step) => step.stroke === true)
							? "suspected_noop"
							: seen === "changed"
								? "observed_change"
								: "unverifiable";
	const routes = new Set<ActionRoute>(
		report.steps.flatMap((step) => (step.input_dispatched && step.route !== undefined ? [step.route] : [])),
	);
	const deliveries = new Set<ActionDelivery>(
		report.steps.flatMap((step) => (step.input_dispatched && step.delivery !== undefined ? [step.delivery] : [])),
	);
	const envelope = actionEnvelope({
		dispatch: {
			route: routes.size === 1 ? ([...routes][0] ?? "unknown") : "unknown",
			delivery: deliveries.size === 1 ? ([...deliveries][0] ?? "unknown") : "unknown",
		},
		batchEffect: effect,
		minimized: state.windowOffscreen === "minimized",
		observationStatus: seen,
		windowChanged: windowsChanged,
		readbackConfirmed: verification?.verified === true,
	});
	return stateToolResult(
		state,
		{
			...(unknown ? {} : { actionDispatched: dispatched > 0 }),
			observationStatus,
			paused: observationToken === undefined,
			needsExplicitObservation: observationToken === undefined,
			runSteps: report,
			...(timing === undefined ? {} : { timing_ms: timing }),
			...(verification === undefined ? {} : { verification }),
			...envelopeFields({
				...envelope,
				evidence: [...envelope.evidence, ...readBack.map((kind) => ({ kind }))],
			}),
			...windowEventFields(windowEvents, state),
			...(observationToken === undefined ? {} : { observation_token: observationToken }),
		},
		{ boundDiff: true },
	);
}

export function postActionErrorResult(error: unknown, partial?: Record<string, unknown>): ToolResult {
	const message = error instanceof Error ? error.message : String(error);
	return textResult(
		JSON.stringify(
			{
				actionDispatched: true,
				observationStatus: "error",
				paused: true,
				needsExplicitObservation: true,
				...(partial === undefined ? {} : partial),
				error:
					message.trim().length === 0
						? "Post-action observation failed without error details; observe the app before sending more input."
						: message,
			},
			null,
			2,
		),
	);
}

const TRUNCATED_ELEMENTS_NOTE =
	"the accessibility tree is partial because its element or depth budget was reached; use subtree_of with an observed parent to inspect deeper descendants, a higher max_elements for element-budget cuts, or reveal/find for off-screen controls, then inspect and verify";

const READ_TIMED_OUT_NOTE =
	"the app answered accessibility slowly, so the read stopped at its time budget and the tree is partial; the element ids returned are valid. Use find_elements with a query or subtree_of with an observed parent for the rest";

/** How a read was cut short: by the app answering too slowly, or by its element or depth budget. */
export type PartialRead = "timed-out" | "truncated";

export function partialRead(state: Pick<AppState, "readTimedOut" | "elementsTruncated">): PartialRead | undefined {
	if (state.readTimedOut === true) {
		return "timed-out";
	}
	return state.elementsTruncated === true ? "truncated" : undefined;
}

const NARROW_READ_WITH = ["window_id", "subtree_of", "query"] as const;

/**
 * The fields that keep a miss in a partial read from reading as absence: the element may sit in the part that was not
 * read, so the answer names the cut and what narrows the read. Empty for a whole read.
 */
export function partialReadMiss(state: AppState, query: string): Record<string, unknown> {
	const cut = partialRead(state);
	if (cut === undefined) {
		return {};
	}
	return {
		...(cut === "timed-out" ? { readTimedOut: true } : {}),
		elementsTruncated: true,
		narrowWith: NARROW_READ_WITH,
		message: `no element matched ${query} in the part of the tree that was read, but the read was cut short (${cut === "timed-out" ? "the app answered too slowly" : "its element or depth budget was reached"}), so it may still exist. Narrow the read with window_id, subtree_of (an observed parent) or a more specific query, then look again; nothing was clicked or changed.`,
	};
}

const TREE_SKIPPED_NOTE =
	"the accessibility tree was skipped for this capture-only observation (include_accessibility_tree=false), so no element ids were produced and no observation_token was issued; call get_app_state with the tree before any element action";

const OFFSCREEN_WINDOW_NOTES: Readonly<Record<NonNullable<AppState["windowOffscreen"]>, string>> = {
	"other-space":
		"this window is on a Space no display shows. Its controls were read over accessibility where it is, and background input reaches it without switching the person's Space; if its image is missing, see screenshotNote.",
	minimized:
		'Minimized in the Dock. Read in place. A single plain click on an observed native AXButton offering AXPress can work without restoring; verify the result. No coordinates, keys or title-bar buttons. For other input only while the person is away, use windowState("restore") alone and observe the same window_id again.',
	hidden:
		"this window is not on screen because its app is hidden. Its controls were read over accessibility where it is, without unhiding the app; if its image is missing, see screenshotNote.",
	offscreen:
		"this window is not currently drawn on any active display (it may be positioned off-display or ordered out while its app stays unhidden). Its controls were read over accessibility where it is, without moving or raising it; if its image is missing, see screenshotNote.",
};

const SCREEN_LOCKED_SCREENSHOT_NOTE =
	"no image: the Mac is locked, and a capture behind the lock screen is blank. Elements and ids are complete; input waits until it is unlocked.";

const FINDER_WINDOWLESS_NOTE =
	' The desktop and its items above are for reading. To work in a folder without bringing Finder forward, call open_app with name "Finder" and file set to the folder\'s absolute path (the Desktop included), then observe the window it opens.';

/**
 * What an agent can do with an app that has no window, naming the app's own command that opens one (Finder's is
 * File > New Finder Window, not File > New Window) when its menu bar was read.
 */
function windowlessNote(menus: unknown, bundleId: string | undefined): string {
	const opener = newWindowCommand(menus) ?? "A command such as File > New Window";
	return `this app has no window, so this is its menu bar with no image. Menu commands (invoke_menu, a script's menu()) work with this token; other input is refused until a window is open and observed. ${opener} opens one.${bundleId === "com.apple.finder" ? FINDER_WINDOWLESS_NOTE : ""}`;
}

/** The first top-level menu item titled "New ... Window", as a path ("File > New Finder Window"). */
function newWindowCommand(menus: unknown): string | undefined {
	if (typeof menus !== "object" || menus === null) return undefined;
	for (const [menu, items] of Object.entries(menus)) {
		if (!Array.isArray(items)) continue;
		const item = items.find((entry): entry is string => typeof entry === "string" && /^New\b.*\bWindow$/.test(entry));
		if (item !== undefined) return `${menu} > ${item}`;
	}
	return undefined;
}

const APP_ONLY_NOTE =
	"this is an app-level read (app_only): the app's menu bar, bound to none of its windows, with no image; the app does have windows (list_windows names them). Menu commands (invoke_menu, a script's menu()) work with this token; observe a window with window_id for any other input.";

const UNBOUND_WINDOW_NOTE =
	"unboundWindow is the app's focused window, a document no OpenCUA session opened or named (the person's own, most likely): a read that names no window never binds it, so this one is app-level. Pass its window_id only when the task is that document; otherwise open your own (File > New, or open_app with a file).";

const WINDOW_MINIMIZED_SCREENSHOT_NOTE =
	"no image: the window is minimized, so it has no current pixels and no capture was attempted. Elements and ids are complete.";

/** The warning for element text that reads like an instruction, or undefined when none does; the text is never changed. */
function untrustedContentWarning(
	elements: readonly AXTreeElement[],
): { readonly patterns: readonly string[]; readonly elements: readonly number[]; readonly note: string } | undefined {
	const patterns = new Set<string>();
	const flagged = new Set<number>();
	for (const element of elements) {
		const matched = detectUntrustedContent(
			[element.label, element.value].filter((text): text is string => text !== null),
		);
		if (matched.length === 0) continue;
		flagged.add(element.id);
		for (const pattern of matched) patterns.add(pattern);
	}
	if (patterns.size === 0) return undefined;
	return {
		patterns: [...patterns].sort(),
		elements: [...flagged].sort((left, right) => left - right),
		note: UNTRUSTED_CONTENT_NOTE,
	};
}

/** The fields of an observation that say how element frames and image pixels map to the screen. */
const COORDINATE_SPACE_FIELDS = [
	"display",
	"displays",
	"screenshotWidth",
	"screenshotHeight",
	"screenshotMimeType",
	"visual_context",
	"element_columns",
] as const;

function listsNoChange(changes: AppState["axChanges"]): boolean {
	return changes === undefined || changes.added.length + changes.removed.length + changes.changed.length === 0;
}

function stateToolResult(
	observed: AppState,
	extra: Record<string, unknown>,
	options: {
		/** An action's answer: its diff is bounded, and what only an observation needs is left out. */
		readonly boundDiff?: boolean;
		readonly elementFormat?: ElementFormat | undefined;
		readonly capOutOfView?: boolean | undefined;
		/** Fields that go right after the token, ahead of the tree. */
		readonly lead?: Readonly<Record<string, unknown>> | undefined;
	} = {},
	extraImages: readonly ToolContent[] = [],
): ToolResult {
	const state = withoutSecrets(observed);
	// An action's tree is the table an observation's is: one JSON object per element was five times the size.
	const format: ElementFormat = options.elementFormat ?? (options.boundDiff === true ? "table" : "json");
	const imageAvailable = state.screenshotBase64.length > 0;
	const payload: Record<string, unknown> = {
		...state,
		screenshotBase64: undefined,
		focusedDialog: undefined,
		// The walk's own key: it names nothing a caller can use, and a model sent it back as the token.
		observationKey: undefined,
		windowCandidates: undefined,
		// A window on a Space a display shows is the usual case; only the other one changes what can be done with it.
		...(state.space?.current === true ? { space: undefined } : {}),
		// Which display, at what scale, is about pixels: an answer with no image leaves it to list_windows.
		...(imageAvailable
			? {}
			: {
					screenshotMimeType: undefined,
					display: undefined,
					displays: undefined,
					windowDisplayId: undefined,
					windowDisplayIds: undefined,
					windowDisplayAmbiguous: undefined,
				}),
		// A window an action opened or closed is in its own fields (new_windows, followed_window, closed_windows).
		...(options.boundDiff === true ? {} : otherWindowFields(state)),
		...windowIdentity(state),
	};
	const bounds = state.windowBounds;
	// Native window observations already map AX frames into screenshot pixels.
	// OCR frames remain global logical points; never apply the AX mapping twice.
	payload["visual_context"] = {
		image_available: imageAvailable,
		element_frame_space: bounds === undefined ? "screen-logical-points" : "window-screenshot-pixels",
		...(state.ocrText === undefined ? {} : { ocr_frame_space: "screen-logical-points" }),
		tree_coverage:
			state.treeSkipped === true
				? "capture-only"
				: state.treeOmitted === true
					? "diff-only"
					: state.elementsTruncated === true
						? "partial"
						: "full",
		...(imageAvailable && bounds !== undefined
			? {
					image_to_screen: {
						origin: { x: bounds.x, y: bounds.y },
						scale: { x: bounds.width / state.screenshotWidth, y: bounds.height / state.screenshotHeight },
					},
				}
			: {}),
	};
	if (format === "table" && state.treeSkipped !== true && state.treeOmitted !== true) {
		const menuBar = menuBarPaths(state.elements);
		const listed = menuBar?.rest ?? state.elements;
		payload["elements"] = undefined;
		// A caller that named its own element budget or subtree asked for every element: each then has its own whole row.
		const inView = options.capOutOfView === false ? { elements: listed, omitted: 0 } : elementsInView(listed, state);
		if (options.capOutOfView === false) {
			payload["element_columns"] = ELEMENT_TABLE_COLUMNS;
			payload["element_rows"] = inView.elements.map(elementRow);
		} else {
			const reading = readingRows(inView.elements, new Set(state.overlays?.map((overlay) => overlay.elementId)));
			payload["element_columns"] = READING_TABLE_COLUMNS;
			payload["element_rows"] = reading.rows;
			if (reading.merged) {
				payload["repeated_rows_note"] = REPEATED_ROWS_NOTE;
			}
		}
		if (menuBar !== undefined) {
			payload["menu_bar"] = menuBar.menus;
		}
		if (inView.omitted > 0) {
			payload["elements_out_of_view_omitted"] = inView.omitted;
			payload["out_of_view_note"] = OUT_OF_VIEW_NOTE;
		}
	}
	if (state.treeOmitted !== true) {
		// The tree itself is here: what changed since the last read is counted (axChangeSummary), not listed again.
		payload["axChanges"] = undefined;
	}
	if (state.treeSkipped === true) {
		payload["elements"] = undefined;
		payload["note"] = TREE_SKIPPED_NOTE;
	} else if (state.treeOmitted === true) {
		payload["elements"] = undefined;
		payload["note"] = state.axChanges === undefined ? NO_CHANGE_LIST_NOTE : OMITTED_ELEMENTS_NOTE;
		if (listsNoChange(state.axChanges)) {
			// Nothing to list: the summary's zeros say so.
			payload["axChanges"] = undefined;
		} else if (options.boundDiff === true) {
			const bounded = boundAxChanges(state.axChanges);
			if (bounded !== undefined) {
				payload["axChanges"] = bounded.changes;
				if (bounded.omitted !== undefined) {
					payload["axChangesOmitted"] = bounded.omitted;
				}
			}
		} else if (state.axChanges !== undefined) {
			// An observation's diff. An explicit element_format=json asks for everything; otherwise each bucket
			// is capped (counting what was left out) and, for table, written as the same rows a full tree uses.
			const capped = options.elementFormat === "json" ? { changes: state.axChanges } : capAxChanges(state.axChanges);
			if (format === "table") {
				payload["element_columns"] = ELEMENT_TABLE_COLUMNS;
				payload["axChanges"] = {
					added: capped.changes.added.map(elementRow),
					removed: capped.changes.removed.map(elementRow),
					changed: capped.changes.changed.map((entry) => ({
						before: elementRow(entry.before),
						after: elementRow(entry.after),
					})),
				};
			} else {
				payload["axChanges"] = capped.changes;
			}
			if (capped.omitted !== undefined) {
				payload["axChangesOmitted"] = capped.omitted;
			}
		}
	} else if (state.readTimedOut === true) {
		payload["readTimedOut"] = true;
		payload["note"] = READ_TIMED_OUT_NOTE;
	} else if (state.elementsTruncated === true) {
		payload["note"] = TRUNCATED_ELEMENTS_NOTE;
	}
	if (state.windowContentUnavailable === true) {
		payload["windowContentNote"] = WINDOW_CONTENT_UNAVAILABLE_NOTE;
	}
	if (state.windowOffscreen !== undefined) {
		payload["windowOffscreen"] = state.windowOffscreen;
	}
	if (state.windowOffscreen === "other-space") {
		payload["windowSpace"] = "other";
	}
	if (state.windowOffscreen !== undefined) {
		payload["windowOffscreenNote"] = OFFSCREEN_WINDOW_NOTES[state.windowOffscreen];
	}
	if (state.windowless === true) {
		payload["windowlessNote"] = windowlessNote(payload["menu_bar"], state.bundleId);
	}
	if (state.appOnly === true) {
		payload["appOnlyNote"] = APP_ONLY_NOTE;
	}
	if (state.unboundWindow !== undefined) {
		payload["unboundWindowNote"] = UNBOUND_WINDOW_NOTE;
	}
	if (state.axUnavailable !== undefined) {
		payload["axNote"] = axUnavailableNote(state.axUnavailable, process.execPath);
	}
	if (state.masked === true) {
		payload["masked"] = true;
	}
	if (state.screenshotUnavailable !== undefined) {
		payload["screenshotNote"] =
			state.screenshotUnavailable === "window-capture-failed"
				? WINDOW_CAPTURE_FAILED_NOTE
				: state.screenshotUnavailable === "credentials-not-covered"
					? CREDENTIALS_NOT_COVERED_NOTE
					: state.screenshotUnavailable === "capture-masked"
						? CAPTURE_MASKED_NOTE
						: state.screenshotUnavailable === "window-minimized"
							? WINDOW_MINIMIZED_SCREENSHOT_NOTE
							: state.screenshotUnavailable === "screen-locked"
								? SCREEN_LOCKED_SCREENSHOT_NOTE
								: SCREENSHOT_UNAVAILABLE_NOTE;
	}
	// Like the system-prompt note below, the overlay note rides on observations only.
	Object.assign(payload, overlayFields(state, options.boundDiff !== true));
	if (state.systemPrompts !== undefined && state.systemPrompts.length > 0) {
		payload["systemPrompts"] = state.systemPrompts.map(describeSystemPrompt);
		// The instruction rides on observations; an action's answer lists the prompts alone, so a prompt
		// the action raised is still seen without repeating the note on every step.
		if (options.boundDiff !== true) {
			payload["systemPromptNote"] = SYSTEM_PROMPT_NOTE;
		}
	}
	// Diff-only observations carry their text in the changes, not the element list: every emitted element is read.
	const warning = untrustedContentWarning([
		...state.elements,
		...(state.axChanges?.added ?? []),
		...(state.axChanges?.removed ?? []),
		...(state.axChanges?.changed.flatMap((entry) => [entry.before, entry.after]) ?? []),
	]);
	if (warning !== undefined) payload["untrusted_content_warning"] = warning;
	if (
		state.treeOmitted === true &&
		!imageAvailable &&
		(options.boundDiff === true || listsNoChange(state.axChanges))
	) {
		// Nothing in this answer has coordinates (an action's diff names controls without frames), so what only says
		// how coordinates map is left out; the read the changes are measured against said it, and a later change brings
		// it back with the rows it is about.
		for (const field of COORDINATE_SPACE_FIELDS) {
			payload[field] = undefined;
		}
		if (
			options.boundDiff === true ||
			(state.windowDisplayIds?.length === 1 && state.windowDisplayIds[0] === state.windowDisplayId)
		) {
			payload["windowDisplayIds"] = undefined;
		}
		if (options.boundDiff === true) {
			payload["windowDisplayId"] = undefined;
		}
	}
	// The token leads: it is what the next call needs, and at the end of a long tree a model reached for another field.
	const lead = {
		...(extra["observation_token"] === undefined ? {} : { observation_token: extra["observation_token"] }),
		...options.lead,
	};
	// Unindented: an observation is read by a model, and indentation alone was about 45% of its size.
	const text: ToolContent = { type: "text", text: JSON.stringify({ ...lead, ...payload, ...extra }) };
	const images: ToolContent[] = state.screenshotBase64.length === 0 ? [] : [stateImage(state)];
	return { content: [...images, ...extraImages, text] };
}

/** Each bucket cut to the compact-diff cap, with the exact count of entries left out when any were. */
function capAxChanges(changes: AxTreeChanges): {
	readonly changes: AxTreeChanges;
	readonly omitted?: { added: number; removed: number; changed: number };
} {
	const capped: AxTreeChanges = {
		added: changes.added.slice(0, MAX_COMPACT_DIFF_ELEMENTS),
		removed: changes.removed.slice(0, MAX_COMPACT_DIFF_ELEMENTS),
		changed: changes.changed.slice(0, MAX_COMPACT_DIFF_ELEMENTS),
	};
	const omitted = {
		added: changes.added.length - capped.added.length,
		removed: changes.removed.length - capped.removed.length,
		changed: changes.changed.length - capped.changed.length,
	};
	return omitted.added + omitted.removed + omitted.changed > 0 ? { changes: capped, omitted } : { changes: capped };
}

function boundAxChanges(
	changes: AxTreeChanges | undefined,
):
	| { readonly changes: CompactChanges; readonly omitted?: { added: number; removed: number; changed: number } }
	| undefined {
	if (changes === undefined) {
		return undefined;
	}
	const added = changes.added.slice(0, MAX_COMPACT_DIFF_ELEMENTS).map(compactControl);
	const removed = changes.removed.slice(0, MAX_COMPACT_DIFF_ELEMENTS).map((element) => ({
		id: element.id,
		role: element.role,
		label: element.label,
	}));
	const changed = changes.changed.slice(0, MAX_COMPACT_DIFF_ELEMENTS).map((entry) => ({
		id: entry.after.id,
		before: compactControl(entry.before),
		after: compactControl(entry.after),
	}));
	const omitted = {
		added: changes.added.length - added.length,
		removed: changes.removed.length - removed.length,
		changed: changes.changed.length - changed.length,
	};
	const truncated = omitted.added + omitted.removed + omitted.changed > 0;
	return {
		changes: { added, removed, changed },
		...(truncated ? { omitted } : {}),
	};
}

function compactControl(element: AXTreeElement): CompactControl {
	return {
		id: element.id,
		role: element.role,
		label: element.label,
		value: element.value,
		actions: element.actions,
	};
}

function stateImage(state: AppState): ToolContent {
	return {
		type: "image",
		data: state.screenshotBase64,
		mimeType: state.screenshotMimeType ?? "image/png",
	};
}

function axObservationStatus(state: AppState): "changed" | "unchanged" | "unavailable" {
	const summary = state.axChangeSummary;
	if (summary === undefined) {
		return "unavailable";
	}
	return summary.added + summary.removed + summary.changed === 0 ? "unchanged" : "changed";
}

/** A control as a targeting answer names it: an id the caller can act on, and what it is. */
export interface CompactElement {
	readonly element_index: string;
	readonly role: string;
	readonly label: string | null;
	readonly value: string | null;
	readonly frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	readonly actions: readonly string[];
}

export interface CompactElementMatch extends CompactElement {
	/** Which constraints this element satisfied, and the traits that lifted its rank. */
	readonly matched_by: readonly string[];
	readonly score: number;
}

export function compactElement(element: AXTreeElement): CompactElement {
	const shown = withoutSecret(element);
	return {
		element_index: String(element.id),
		role: element.role,
		label: shown.label,
		value: shown.value,
		frame: element.frame,
		actions: element.actions,
	};
}

export function compactElementMatch(match: ElementMatch): CompactElementMatch {
	return { ...compactElement(match.element), matched_by: match.matchedBy, score: match.score };
}

/**
 * The answer to a described-element call: the observation context, the targeting payload, and the
 * one-use token, with pixels only when the caller asked for them and the tree only when it asked
 * for the whole state. A targeting answer stays about a kilobyte.
 */
export function targetStateResult(
	state: AppState,
	extra: Record<string, unknown>,
	options: {
		readonly token?: string | undefined;
		readonly includeScreenshot?: boolean | undefined;
		readonly includeElements?: boolean | undefined;
	} = {},
): ToolResult {
	const pictured = options.includeScreenshot === true && state.screenshotBase64.length > 0;
	const payload: Record<string, unknown> = {
		...observationContext(state, pictured),
		...extra,
		...(options.token === undefined ? {} : { observation_token: options.token }),
		...(options.includeElements === true
			? { element_columns: ELEMENT_TABLE_COLUMNS, element_rows: state.elements.map(withoutSecret).map(elementRow) }
			: {}),
	};
	// Matches, near misses and alternatives quote the observed elements, so the whole observation is checked.
	const warning = untrustedContentWarning(state.elements);
	if (warning !== undefined) payload["untrusted_content_warning"] = warning;
	const content: ToolContent[] = [];
	if (pictured) {
		content.push(stateImage(state));
	}
	const lead = options.token === undefined ? {} : { observation_token: options.token };
	content.push({ type: "text", text: JSON.stringify({ ...lead, ...payload }) });
	return { content };
}

/**
 * A targeting call against an app that is not running: nothing was observed and nothing was
 * dispatched, and the answer names the verb that would have made it possible.
 */
export function appNotRunningResult(app: string, detail: string): ToolResult {
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: JSON.stringify(
					{
						found: false,
						actionDispatched: false,
						effect: "refused" satisfies ActionEffect,
						reason: "app-not-running",
						app,
						message: `${detail} Nothing was dispatched. Call open_app to launch or activate it, then retry.`,
					},
					null,
					2,
				),
			},
		],
	};
}

/**
 * The answer to open_app: either the app is now running and named, or the launch failed and the
 * answer says what was attempted. Opening an app authorizes no observation and no input.
 */
export function openAppResult(payload: Record<string, unknown>, error: string | undefined): ToolResult {
	const content: ToolContent[] = [
		{
			type: "text",
			text: JSON.stringify(
				{
					...payload,
					needsExplicitObservation: true,
					...(error === undefined ? {} : { error, paused: true }),
				},
				null,
				2,
			),
		},
	];
	return error === undefined ? { content } : { isError: true, content };
}

/** The observed window's stable ref, and whether it is a browser's private window. */
function windowIdentity(state: AppState): Record<string, unknown> {
	return {
		...(state.windowId === undefined ? {} : { windowRef: windowRef(state.pid, state.windowId) }),
		...(state.windowTitle !== undefined && isPrivateBrowserTitle(state.windowTitle) ? { privateWindow: true } : {}),
	};
}

/** `pictured`: the answer carries the window's image, so it also says which display and scale the pixels are from. */
function observationContext(state: AppState, pictured: boolean): Record<string, unknown> {
	return {
		app: state.app,
		bundleId: state.bundleId,
		pid: state.pid,
		frontmost: state.frontmost,
		axAvailable: state.axAvailable,
		...(state.windowId === undefined ? {} : { windowId: state.windowId }),
		...(state.windowTitle === undefined ? {} : { windowTitle: state.windowTitle }),
		...windowIdentity(state),
		...(state.unboundWindow === undefined
			? {}
			: { unboundWindow: state.unboundWindow, unboundWindowNote: UNBOUND_WINDOW_NOTE }),
		...(state.windowBounds === undefined ? {} : { windowBounds: state.windowBounds }),
		...(pictured
			? {
					display: state.display,
					...(state.displays === undefined ? {} : { displays: state.displays }),
					...(state.windowDisplayId === undefined ? {} : { windowDisplayId: state.windowDisplayId }),
					...(state.windowDisplayIds === undefined ? {} : { windowDisplayIds: state.windowDisplayIds }),
					...(state.windowDisplayAmbiguous === true ? { windowDisplayAmbiguous: true } : {}),
				}
			: {}),
		...(state.space === undefined || state.space.current ? {} : { space: state.space }),
		...(state.spaceUnknown === true ? { spaceUnknown: true } : {}),
		...(state.contentKind === undefined ? {} : { contentKind: state.contentKind }),
		...(state.appInstructions === undefined ? {} : { appInstructions: state.appInstructions }),
		...(state.mirroring === undefined ? {} : { mirroring: state.mirroring }),
		...overlayFields(state, true),
	};
}

/** The overlays over the observed content by element index, and the note on what they block; empty when none. */
function overlayFields(state: AppState, withNote: boolean): Record<string, unknown> {
	if (state.overlays === undefined || state.overlays.length === 0) {
		return {};
	}
	return { overlays: state.overlays.map(describeOverlay), ...(withNote ? { overlayNote: OVERLAY_NOTE } : {}) };
}

function describeOverlay(overlay: AXOverlay): Record<string, unknown> {
	return {
		element_index: overlay.elementId,
		role: overlay.role,
		...(overlay.title === null ? {} : { title: overlay.title }),
		frame: overlay.frame,
	};
}

/** The compact form a model needs: whose dialog, what it is about, and what kind of answer it wants. */
export function describeSystemPrompt(prompt: SystemPrompt): {
	owner: string;
	title: string;
	kind: string;
	window_id: number;
} {
	return { owner: prompt.owner, title: prompt.title, kind: prompt.kind, window_id: prompt.windowId };
}
