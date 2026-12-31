import type { InputTurnKeeper } from "../platform/app-turn.js";
import type { WindowClaims } from "../platform/window-claims.js";
import type { ScreenStack } from "../platform/window-stacking.js";
import type { Rect } from "../types/index.js";
import type { ComputerInterface } from "./interface.js";
import type { ToolFailureFields } from "./tool-failure.js";
import type { LeaseRefusalCode } from "./window-lease.js";

export interface InputObservation {
	readonly generation: number;
	readonly processStart?: string;
	readonly pid: number;
	readonly bundleId: string;
	readonly windowId: number;
	readonly windowBounds: Rect;
	readonly screenshotViewport: {
		readonly width: number;
		readonly height: number;
		readonly bounds: Rect;
	};
	readonly observedElementIds: ReadonlySet<number>;
	/**
	 * The app showed no window, so this observes the app itself (its menu bar): windowId is 0 (kCGNullWindowID) and the
	 * bounds are empty. Only app-level input (see {@link PreflightOptions.appLevel}) may use it.
	 */
	readonly windowless?: true;
	/** The window shows the text of a secret field, or was not read whole to tell: only a covered image may leave. */
	readonly mayShowSecrets?: true;
	/** Only an explicit restore of this observed minimized window can bypass the normal visibility gate. */
	readonly minimized?: true;
}

type PreflightRefusalReason =
	| "app-not-frontmost"
	| "app-not-approved"
	| "url-blocked"
	| "url-unavailable"
	| "window-missing"
	| "window-changed"
	| "window-bounds-changed"
	| "observation-replaced"
	| "window-leased"
	| LeaseRefusalCode;

interface PreflightRefusal {
	readonly ok: false;
	readonly reason: PreflightRefusalReason;
	/** What was refused and how it is lifted, when the reason alone does not say (a window lease names its grant). */
	readonly detail?: string;
	/** The refusal's own code, retry rule, hint and evidence, when the reason alone would lose them (WINDOW_LEASED). */
	readonly failure?: ToolFailureFields;
}

export type PreflightResult = { readonly ok: true } | PreflightRefusal;

export interface PreflightOptions {
	/**
	 * Refuse when the window moved or resized since the observation. Only input that maps observed
	 * screenshot coordinates onto the screen depends on the bounds; element, keyboard and menu input
	 * does not, and would otherwise be refused while a window is still animating into place.
	 * Defaults to true.
	 */
	readonly requireSameBounds?: boolean;
	/** The input acts on the app, not a window (a menu command), so a windowless observation may authorize it. */
	readonly appLevel?: boolean;
	readonly restoreMinimized?: boolean;
	readonly minimizedPress?: number;
}

export interface GuardedComputerInterface extends ComputerInterface {
	/** Optional wake-up hint only. A notification never verifies the action. */
	watchVerificationChanges?(pid: number): { drain(milliseconds: number): number; release(): void } | null;
	getInputObservation(targetPid: number): InputObservation | undefined;
	preflightInput(expected: InputObservation, options?: PreflightOptions): Promise<PreflightResult>;
	/**
	 * The window claims this computer's input is checked against, shared with every other opencua process (see
	 * WindowClaims): what observes for it claims and releases through the same ones. A computer without them shares its
	 * windows with whoever else drives them.
	 */
	readonly windowClaims?: WindowClaims;
	/**
	 * Input turns on this computer's apps, for a host where agents of several processes share an app's one key window
	 * (the macOS host, see AppTurns): each action, batch or script sends its input to an app inside a turn on it. A
	 * computer without the method takes no turns.
	 */
	keepInputTurns?(): InputTurnKeeper;
	/**
	 * Every window drawn now, front to back, with the app in front: read before a background action and, once the
	 * windows it opened or closed have settled, after it, so that a window left over what the person could see of their
	 * own windows is reported (raised_over_user, see raisedOverPerson). A computer without the method reports none.
	 */
	screenStack?(): ScreenStack | undefined;
	/**
	 * Whether an action on `pid` took a path that can bring a window of the app over the person's front app since this
	 * was last asked, allowed because the person was away from the Mac (user_away in the reply). Asking clears it. A
	 * computer without the method reports none.
	 */
	takeUserAway?(pid: number): boolean;
	/**
	 * The element of app `pid` that the latest value write made the field being edited, since this was last asked: the
	 * field holds the written text as an edit its app has yet to take (pending_edit in the reply). Asking clears it. A
	 * computer without the method reports none.
	 */
	takeBegunEdit?(pid: number): number | undefined;
}
