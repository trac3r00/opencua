import type { InputTurnKeeper } from "../platform/app-turn.js";
import type { FrontWindowCovers } from "../platform/window-stacking.js";
import type { Rect } from "../types/index.js";
import type { ComputerInterface } from "./interface.js";
import type { LeaseRefusalCode } from "./window-lease.js";

export interface InputObservation {
	readonly generation: number;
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
	| LeaseRefusalCode;

interface PreflightRefusal {
	readonly ok: false;
	readonly reason: PreflightRefusalReason;
	/** What was refused and how it is lifted, when the reason alone does not say (a window lease names its grant). */
	readonly detail?: string;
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
}

export interface GuardedComputerInterface extends ComputerInterface {
	getInputObservation(targetPid: number): InputObservation | undefined;
	preflightInput(expected: InputObservation, options?: PreflightOptions): Promise<PreflightResult>;
	/**
	 * Input turns on this computer's apps, for a host where agents of several processes share an app's one key window
	 * (the macOS host, see AppTurns): each action, batch or script sends its input to an app inside a turn on it. A
	 * computer without the method takes no turns.
	 */
	keepInputTurns?(): InputTurnKeeper;
	/**
	 * What is drawn over the front window of the person's front app now, read before and after a background action so
	 * that a window of the driven app ending up over the person's work is reported (raised_over_user); given `frontPid`,
	 * over the front window of that app instead (the person's, after the action brought the driven app forward). A
	 * computer without the method reports none.
	 */
	frontWindowCovers?(frontPid?: number): FrontWindowCovers | undefined;
	/**
	 * Whether an action on `pid` took a path that can bring a window of the app over the person's front app since this
	 * was last asked, allowed because the person was away from the Mac (user_away in the reply). Asking clears it. A
	 * computer without the method reports none.
	 */
	takeUserAway?(pid: number): boolean;
}
