import { ToolFailure } from "../computer/tool-failure.js";
import { secondsSincePersonInput } from "./macos-ffi/event-flags.js";
import { isScreenLocked } from "./macos-ffi/lock-screen.js";
import { processStartTime } from "./macos-ffi/process-info.js";
import { applicationRunning } from "./macos-ffi/workspace.js";
import {
	type CounterReading,
	FileOwnInputLedger,
	type OwnInputLedger,
	type OwnInputRecord,
	postAccountsFor,
} from "./own-input-ledger.js";
import { onOwnInput } from "./own-input.js";
import { resolveStateDir } from "./stop-switch.js";

/**
 * Whether the person is at the Mac now. While they are, background delivery keeps everything it does behind their
 * front app; while they are away, an action whose only way is to bring a window of the driven app over the screen may
 * do so (see MacOSInputController.withWindowCommand).
 */
export interface UserPresence {
	readonly present: boolean;
	/** Seconds since the person's own last keyboard, mouse or trackpad input; absent when it was not read. */
	readonly idleSeconds?: number;
	/** Idle seconds after which the person counts as away (OPENCUA_USER_IDLE_SECONDS). */
	readonly thresholdSeconds: number;
	/** Why they count as away: idle past the threshold, the screen locked, or the screen saver running. */
	readonly away?: "idle" | "locked" | "screensaver";
}

/** What a window command shows over the person's front app while its app is told it is active. */
export type RaisedSurface = "window" | "menu" | "editor";

export const USER_IDLE_SECONDS_DEFAULT = 60;

/**
 * Idle seconds after which the person counts as away: OPENCUA_USER_IDLE_SECONDS, a number of seconds not below 0, else
 * 60. 0 counts them as away at once, which turns the presence check off.
 */
export function userIdleThresholdSeconds(environment: NodeJS.ProcessEnv = process.env): number {
	const raw = environment["OPENCUA_USER_IDLE_SECONDS"]?.trim();
	if (raw === undefined || raw.length === 0) {
		return USER_IDLE_SECONDS_DEFAULT;
	}
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : USER_IDLE_SECONDS_DEFAULT;
}

export interface PresenceSignals {
	/**
	 * Seconds since the HID system last saw the person's own input (see PERSON_INPUT_EVENT_TYPES); undefined when that
	 * cannot be read.
	 */
	readonly secondsSinceHidInput: () => number | undefined;
	readonly screenLocked: () => boolean;
	readonly screenSaverRunning: () => boolean;
	/** The wall clock in ms since the epoch: every OpenCUA process dates its posts on it (see OwnInputLedger). */
	readonly now: () => number;
	/** What every OpenCUA process on this Mac posted, and the counter readings they took. */
	readonly ownInput: OwnInputLedger;
}

/**
 * The person's presence, read from the HID system's idle counters for the kinds of input a person gives (keys, mouse,
 * trackpad: see PERSON_INPUT_EVENT_TYPES), the lock screen and the screen saver. The counter for any input moves on
 * activity no device made (a key OpenCUA posts to a Save panel's service process, from any OpenCUA process), so it is not
 * read. Global input OpenCUA posts in attended delivery does move these counters, as may the records that tell an app
 * behind the person's it is active: every OpenCUA process on the Mac records when it posts those and reads the counters
 * right before (see OwnInputLedger), so the person's last input is the latest reading no process's post accounts for,
 * whichever process posted. When the counters cannot be read the person counts as present: nothing shows that they
 * left.
 */
export class UserPresenceReader {
	constructor(
		private readonly signals: PresenceSignals,
		private readonly thresholdSeconds: () => number = userIdleThresholdSeconds,
	) {}

	beforeOwnInput(): void {
		if (this.thresholdSeconds() === 0) {
			return;
		}
		const now = this.signals.now();
		this.signals.ownInput.posting(now, this.reading(now));
	}

	read(): UserPresence {
		const thresholdSeconds = this.thresholdSeconds();
		if (thresholdSeconds === 0) {
			return { present: false, thresholdSeconds, away: "idle" };
		}
		if (this.signals.screenLocked()) {
			return { present: false, thresholdSeconds, away: "locked" };
		}
		if (this.signals.screenSaverRunning()) {
			return { present: false, thresholdSeconds, away: "screensaver" };
		}
		const now = this.signals.now();
		const current = this.reading(now);
		if (current === undefined) {
			return { present: true, thresholdSeconds };
		}
		this.signals.ownInput.note(current);
		const idleSeconds = Math.round(now - personInputAt(this.signals.ownInput.read(now), current)) / 1000;
		return idleSeconds < thresholdSeconds
			? { present: true, idleSeconds, thresholdSeconds }
			: { present: false, idleSeconds, thresholdSeconds, away: "idle" };
	}

	private reading(now: number): CounterReading | undefined {
		const seconds = this.signals.secondsSinceHidInput();
		if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
			return undefined;
		}
		return { at: now - seconds * 1000, readAt: now };
	}
}

/**
 * When the person last gave input: the latest reading no OpenCUA post accounts for (see postAccountsFor). When every
 * reading is of OpenCUA's posts, the person's input came before the current one, as far as anything shows: that bound
 * counts them as present the soonest.
 */
function personInputAt(record: OwnInputRecord, current: CounterReading): number {
	const person = [current, ...record.readings]
		.filter((reading) => !record.posts.some((post) => postAccountsFor(post, reading)))
		.map((reading) => reading.at);
	return person.length === 0 ? current.at : Math.max(...person);
}

/** The screen saver's host app, which runs only while the screen saver is shown. */
const SCREEN_SAVER_BUNDLE_ID = "com.apple.ScreenSaver.Engine";

const processReader = new UserPresenceReader({
	secondsSinceHidInput: () => secondsSincePersonInput(),
	screenLocked: isScreenLocked,
	screenSaverRunning: () => applicationRunning(SCREEN_SAVER_BUNDLE_ID),
	now: () => Date.now(),
	ownInput: new FileOwnInputLedger(() => resolveStateDir(), processStartTime),
});
onOwnInput(() => processReader.beforeOwnInput());

let presenceSource: () => UserPresence = () => processReader.read();

/** Whether the person is at the Mac now (see UserPresenceReader). Read anew each time, right before it decides. */
export function readUserPresence(): UserPresence {
	return presenceSource();
}

/** Test seam for the person's presence; undefined restores this process's own reader. */
export function setUserPresenceSourceForTesting(source: (() => UserPresence) | undefined): void {
	presenceSource = source ?? (() => processReader.read());
}

const SHOWN: Readonly<Record<RaisedSurface, string>> = {
	window: "the window it opens comes up over their front app",
	menu: "the menu shows over their front app",
	editor: "its inline name editor brings the app's window over their front app",
};

/**
 * `action` refused, with nothing sent: the person is at the Mac, and it runs only with its app told it is active,
 * which brings what it shows (`shows`) over their front app.
 */
export function userPresentWouldRaise(action: string, presence: UserPresence, shows: RaisedSurface): ToolFailure {
	const idle = presence.idleSeconds === undefined ? undefined : Math.round(presence.idleSeconds);
	return new ToolFailure(
		`${action} refused: the person is using the Mac${idle === undefined ? "" : ` (last input ${idle} s ago)`}. It runs only with the app told it is active, and then ${SHOWN[shows]}. Nothing was sent.`,
		{
			code: "USER_PRESENT_WOULD_RAISE",
			delivery: "not_sent",
			retry: "safe",
			hint: `Nothing was sent. It runs once the person has been away ${presence.thresholdSeconds} s (OPENCUA_USER_IDLE_SECONDS), or in attended delivery; to have it done now, call ask_user.`,
			evidence: { ...(idle === undefined ? {} : { idle_s: idle }), away_after_s: presence.thresholdSeconds, shows },
		},
	);
}

/**
 * Keys refused, with nothing sent, because the inline editor they were for closed when the person came back. Finder
 * commits the name an editor holds when it closes, so the item's name as read back afterwards (`committedName`, the
 * selected item of the window the editor was over) is what the refusal reports; undefined when it could not be read.
 */
export function editorClosedForPerson(committedName: string | undefined): ToolFailure {
	const committed =
		committedName === undefined
			? "The app commits the name an editor holds when it closes; observe the window to see the item's name now."
			: `The app committed the name the editor held: the item is now named "${committedName}".`;
	return new ToolFailure(
		`keyboard input refused: the person came back to the Mac, so the app was told it is not active and the inline name editor this session opened there closed. ${committed} Nothing was sent: these keys would have gone to the app's window instead.`,
		{
			code: "USER_PRESENT_WOULD_RAISE",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent. Check the item's name; if it is not the one wanted, rename it again (File > Rename) once the person is away, or call ask_user.",
			evidence: {
				shows: "editor",
				closed: true,
				...(committedName === undefined ? {} : { committed_name: committedName }),
			},
		},
	);
}
