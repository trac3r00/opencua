import { ToolFailure } from "../computer/tool-failure.js";
import { secondsSincePersonInput } from "./macos-ffi/event-flags.js";
import { isScreenLocked } from "./macos-ffi/lock-screen.js";
import { processStartTime } from "./macos-ffi/process-info.js";
import { applicationRunning } from "./macos-ffi/workspace.js";
import { readWatching } from "./macos-watching.js";
import {
	type CounterReading,
	FileOwnInputLedger,
	type OwnInputLedger,
	type OwnInputRecord,
	postAccountsFor,
} from "./own-input-ledger.js";
import { onOwnInput } from "./own-input.js";
import { resolveStateDir } from "./stop-switch.js";
import type { Watching, WatchingReason } from "./watching.js";

/**
 * Why the person counts as at the Mac: their own input within the threshold, what shows them watching without any, or
 * `settling`: both have ended, too recently for away to count (see AWAY_SETTLE_SECONDS).
 */
export type PresenceReason = "input" | WatchingReason | "settling";

/**
 * Whether the person is at the Mac now. While they are, background delivery keeps everything it does behind their
 * front app; while they are away, an action whose only way is to bring a window of the driven app over the screen may
 * do so (see MacOSInputController.withWindowCommand).
 */
export interface UserPresence {
	readonly present: boolean;
	/** Why they count as present; absent when they are away, and when the idle counters could not be read. */
	readonly reason?: PresenceReason;
	/** What shows a person who gives no input is still there (the player, the call, the full-screen app). */
	readonly watching?: string;
	/** Seconds since the person's own last keyboard, mouse or trackpad input; absent when it was not read. */
	readonly idleSeconds?: number;
	/** Idle seconds after which the person counts as away (OPENCUA_USER_IDLE_SECONDS). */
	readonly thresholdSeconds: number;
	/** Why they count as away: idle past the threshold, the screen locked, or the screen saver running. */
	readonly away?: "idle" | "locked" | "screensaver";
	/** With reason `settling`: seconds away still has to hold before it counts, if nothing shows them there meanwhile. */
	readonly settlesInSeconds?: number;
}

/** What a window command shows over the person's front app while its app is told it is active. */
export type RaisedSurface = "window" | "menu" | "editor";

/**
 * Everything an action can put in front of the person: what a window command raises, system UI it opens or works on
 * their screen (a menu bar menu, a panel, the Dock), the real pointer it moves, or another Space it switches them to.
 */
export type ShownToPerson = RaisedSurface | "system-ui" | "pointer" | "space";

/**
 * Five minutes. Idle time alone cannot tell a person who left from one who reads: someone following a terminal or a
 * page gives no input for a minute or more with their app in front, and at 60 s a window was raised over exactly that
 * (bench now4-opencua-t7-r2). The two mistakes do not cost the same: counting a reader as away puts a window over their
 * work, counting an absent person as present only refuses an action that has a background route or can wait. So the
 * default is the usual "away" of a status indicator, and the 300 s the bench itself counts a person away from.
 */
export const USER_IDLE_SECONDS_DEFAULT = 300;

/**
 * How long away has to have held before it counts. The moment the person stops counting as present is the moment they
 * are most likely still there (their input has only just reached the threshold, the video has only just ended), and a
 * call refused a second before would otherwise go through on its retry. So an away reading counts only once nothing
 * has shown them at the Mac for this long past it; until then they count as present, with reason `settling`.
 */
export const AWAY_SETTLE_SECONDS = 15;

/**
 * Idle seconds after which the person counts as away: OPENCUA_USER_IDLE_SECONDS, a number of seconds not below 0, else
 * 300. 0 counts them as away at once, which turns the presence check off.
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
	/**
	 * What shows the person watching while they give no input (see watchingFrom); undefined when nothing does. Asked only
	 * once their input is older than the threshold, and then at most once per WATCHING_READ_MILLISECONDS.
	 */
	readonly watching: () => Watching | undefined;
	/** The wall clock in ms since the epoch: every OpenCUA process dates its posts on it (see OwnInputLedger). */
	readonly now: () => number;
	/** What every OpenCUA process on this Mac posted, and the counter readings they took. */
	readonly ownInput: OwnInputLedger;
}

/** How long one read of what shows the person watching is reused: the watch on a kept app reads presence every 250 ms. */
export const WATCHING_READ_MILLISECONDS = 1_000;

/**
 * The person's presence, read from the HID system's idle counters for the kinds of input a person gives (keys, mouse,
 * trackpad: see PERSON_INPUT_EVENT_TYPES), the lock screen and the screen saver; and, once their input is older than
 * the threshold, from what shows them still watching (a video or a call, sound playing, a full-screen app in front).
 * A locked screen or a running screen saver means away whatever plays behind it. The counter for any input moves on
 * activity no device made (a key OpenCUA posts to a Save panel's service process, from any OpenCUA process), so it is not
 * read. Global input OpenCUA posts in attended delivery does move these counters, as may the records that tell an app
 * behind the person's it is active: every OpenCUA process on the Mac records when it posts those and reads the counters
 * right before (see OwnInputLedger), so the person's last input is the latest reading no process's post accounts for,
 * whichever process posted. When the counters cannot be read the person counts as present: nothing shows that they
 * left.
 *
 * Away counts only once it has held AWAY_SETTLE_SECONDS: their input is that much older than the threshold, and this
 * reader last saw what else showed them there (them watching, counters it could not read) that long ago. Their input
 * dates itself in the counters, so a process's first read tells how long away has held; what showed them watching
 * leaves no date, so the reader keeps when it last saw it. Every read works this out anew, so a caller that reads
 * right before it sends cannot act on an away that has only just begun.
 */
export class UserPresenceReader {
	private watched: { readonly at: number; readonly watching: Watching | undefined } | undefined;
	/** When this reader last counted the person present for something the idle counters do not date. */
	private seenWithoutInputAt: number | undefined;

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
			this.seenWithoutInputAt = now;
			return { present: true, thresholdSeconds };
		}
		this.signals.ownInput.note(current);
		const idleSeconds = Math.round(now - personInputAt(this.signals.ownInput.read(now), current)) / 1000;
		if (idleSeconds < thresholdSeconds) {
			return { present: true, reason: "input", idleSeconds, thresholdSeconds };
		}
		const watching = this.watching(now);
		if (watching !== undefined) {
			this.seenWithoutInputAt = now;
			return { present: true, reason: watching.reason, watching: watching.detail, idleSeconds, thresholdSeconds };
		}
		const heldSeconds = Math.min(
			idleSeconds - thresholdSeconds,
			this.seenWithoutInputAt === undefined ? Number.POSITIVE_INFINITY : (now - this.seenWithoutInputAt) / 1000,
		);
		return heldSeconds < AWAY_SETTLE_SECONDS
			? {
					present: true,
					reason: "settling",
					idleSeconds,
					thresholdSeconds,
					settlesInSeconds: Math.round((AWAY_SETTLE_SECONDS - heldSeconds) * 1000) / 1000,
				}
			: { present: false, idleSeconds, thresholdSeconds, away: "idle" };
	}

	private watching(now: number): Watching | undefined {
		if (this.watched === undefined || Math.abs(now - this.watched.at) >= WATCHING_READ_MILLISECONDS) {
			this.watched = { at: now, watching: this.signals.watching() };
		}
		return this.watched.watching;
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
	watching: readWatching,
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

const SHOWN: Readonly<Record<ShownToPerson, string>> = {
	window: "It runs only with the app told it is active, and then the window it opens comes up over their front app",
	menu: "It runs only with the app told it is active, and then the menu shows over their front app",
	editor:
		"It runs only with the app told it is active, and then its inline name editor brings the app's window over their front app",
	"system-ui": "It opens or works system UI (a menu bar menu, a panel, the Dock) on the screen they are looking at",
	pointer: "It moves the real pointer and clicks with it",
	space: "It switches the display they are looking at to another Space",
};

/**
 * `action` refused, with nothing sent: the person is at the Mac, and it would put `shows` in front of them (a window
 * command runs only with its app told it is active, which brings what it shows over their front app).
 */
export function userPresentWouldRaise(action: string, presence: UserPresence, shows: ShownToPerson): ToolFailure {
	const idle = presence.idleSeconds === undefined ? undefined : Math.round(presence.idleSeconds);
	const watching = presence.watching;
	const lastInput = idle === undefined ? "" : ` (last input ${idle} s ago)`;
	const settlesIn = presence.settlesInSeconds === undefined ? undefined : Math.ceil(presence.settlesInSeconds);
	const there =
		watching !== undefined
			? `the person is at the Mac without giving input: ${watching}`
			: presence.reason === "settling"
				? `the person may still be at the Mac: what showed them there (their input, or them watching) ended only a moment ago${lastInput}`
				: `the person is using the Mac${lastInput}`;
	const ends =
		watching !== undefined
			? `once that has ended and the person has given no input for ${presence.thresholdSeconds} s (OPENCUA_USER_IDLE_SECONDS)`
			: settlesIn !== undefined
				? `in about ${settlesIn} s if nothing shows the person there meanwhile`
				: `once the person has given no input for ${presence.thresholdSeconds} s (OPENCUA_USER_IDLE_SECONDS) and ${AWAY_SETTLE_SECONDS} s more`;
	return new ToolFailure(`${action} refused: ${there}. ${SHOWN[shows]}. Nothing was sent.`, {
		code: "USER_PRESENT_WOULD_RAISE",
		delivery: "not_sent",
		retry: "safe",
		hint: `Nothing was sent. It runs ${ends}, or in attended delivery; to have it done now, call ask_user.`,
		evidence: {
			...(presence.reason === undefined ? {} : { reason: presence.reason }),
			...(watching === undefined ? {} : { watching }),
			...(idle === undefined ? {} : { idle_s: idle }),
			away_after_s: presence.thresholdSeconds,
			...(settlesIn === undefined ? {} : { settles_in_s: settlesIn }),
			shows,
		},
	});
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
