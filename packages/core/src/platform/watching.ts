import { basename } from "node:path";

/** One power assertion a process holds, as IOPMCopyAssertionsByProcess lists it. */
export interface PowerAssertion {
	readonly pid: number;
	readonly processName: string;
	/** What it holds: "PreventUserIdleDisplaySleep", "PreventUserIdleSystemSleep", "UserIsActive" and so on. */
	readonly type: string;
	readonly name: string;
	/** 0 once let go, 255 while held. */
	readonly level: number;
	/** The process it was made for: coreaudiod holds one for whoever runs an audio device. */
	readonly onBehalfOfPid?: number;
	/** What it is held for: "audio-out" or "audio-in", then the device. */
	readonly resources: readonly string[];
}

/** Why the person counts as at the Mac while giving no input. */
export type WatchingReason = "media" | "fullscreen" | "meeting";

export interface Watching {
	readonly reason: WatchingReason;
	/** What shows it, for a refusal and the capability report to name. */
	readonly detail: string;
}

/** What is read from the Mac, without touching any app, to tell a person who watches from one who left. */
export interface WatchingFacts {
	readonly assertions: readonly PowerAssertion[];
	/** The name OpenCUA gives its own task hold on the display, in every OpenCUA process. */
	readonly ownHoldName: string;
	/** The file a process runs; undefined when it cannot be read. */
	readonly executableOf: (pid: number) => string | undefined;
	/** The front app's name while one of its windows fills a display (see frontAppFullScreen). */
	readonly fullScreen: string | undefined;
}

/** A video player, a slideshow, a call and a game hold one of these; the legacy name is still accepted by IOKit. */
const DISPLAY_HOLDS: ReadonlySet<string> = new Set(["PreventUserIdleDisplaySleep", "NoDisplaySleepAssertion"]);
/**
 * Tools whose whole job is to hold the display awake with nobody there, by process name. Read live on the Mac this was
 * written on: such a tool had held "keep the display on" for two hours while nothing played.
 */
const KEEP_AWAKE_PROCESSES: ReadonlySet<string> = new Set([
	"caffeinate",
	"amphetamine",
	"keepingyouawake",
	"lungo",
	"caffeine",
	"theine",
	"owly",
]);
/** The same tools by what they call their hold, for one not listed above. */
const KEEP_AWAKE_NAME = /caffeinat|keep(s|ing)?\b.*\b(awake|display on|screen on)|stay(s|ing)? awake/i;
/**
 * Other computer-use agents, which hold the display awake while they drive the Mac (read live: cua-driver, "an agent is
 * working on this Mac"). An agent at work is not the person watching.
 */
const AGENT_PROCESSES: ReadonlySet<string> = new Set(["cua-driver", "agent-desktop", "senpi-desktop-engine"]);
const AGENT_HOLD_NAME = /\bagent is working\b/i;
/** Apps a call runs in: one holding the display awake is a meeting even with its microphone muted. */
const MEETING_PROCESSES: ReadonlySet<string> = new Set([
	"zoom.us",
	"microsoft teams",
	"msteams",
	"webex",
	"meeting center",
	"facetime",
	"google meet",
]);
/**
 * Where system daemons live. One keeps an audio output open with nothing playing (read live: avconferenced, for two
 * hours, for a Continuity link), so an output held for a daemon is not someone listening.
 */
const DAEMON_DIRECTORIES: readonly string[] = ["/usr/libexec/", "/usr/sbin/"];

/**
 * Why the person counts as at the Mac though they give no input, or undefined when nothing shows it: a microphone in
 * use or a meeting app holding the display awake (meeting), a player holding the display awake or an app playing sound
 * (media), else the front app filling a display (fullscreen). OpenCUA's own hold and keep-awake tools show nothing.
 */
export function watchingFrom(facts: WatchingFacts): Watching | undefined {
	const held = facts.assertions.filter((assertion) => assertion.level > 0);
	const microphone = held.find((assertion) => assertion.resources.includes("audio-in"));
	if (microphone !== undefined) {
		const user = audioClient(microphone, facts.executableOf)?.name;
		return { reason: "meeting", detail: `the microphone is in use${user === undefined ? "" : ` (${user})`}` };
	}
	const displayHolds = held.filter(
		(assertion) =>
			DISPLAY_HOLDS.has(assertion.type) &&
			assertion.name !== facts.ownHoldName &&
			!KEEP_AWAKE_PROCESSES.has(assertion.processName.toLowerCase()) &&
			!KEEP_AWAKE_NAME.test(assertion.name) &&
			!AGENT_PROCESSES.has(assertion.processName.toLowerCase()) &&
			!AGENT_HOLD_NAME.test(assertion.name),
	);
	const meeting = displayHolds.find((assertion) => MEETING_PROCESSES.has(assertion.processName.toLowerCase()));
	const shown = meeting ?? displayHolds[0];
	if (shown !== undefined) {
		return {
			reason: meeting === undefined ? "media" : "meeting",
			detail: `${shown.processName} keeps the display awake (${shown.name})`,
		};
	}
	for (const assertion of held) {
		if (!assertion.resources.includes("audio-out")) continue;
		const client = audioClient(assertion, facts.executableOf);
		if (client?.daemon === true) continue;
		return { reason: "media", detail: client === undefined ? "audio is playing" : `${client.name} is playing audio` };
	}
	return facts.fullScreen === undefined
		? undefined
		: { reason: "fullscreen", detail: `${facts.fullScreen} is full screen in front` };
}

/** The process an audio hold was made for: its app's name (or its own), and whether it is a system daemon. */
function audioClient(
	assertion: PowerAssertion,
	executableOf: (pid: number) => string | undefined,
): { readonly name: string; readonly daemon: boolean } | undefined {
	const path = assertion.onBehalfOfPid === undefined ? undefined : executableOf(assertion.onBehalfOfPid);
	if (path === undefined) {
		return undefined;
	}
	const bundle = /\/([^/]+)\.app\//.exec(path)?.[1];
	return {
		name: bundle ?? basename(path),
		daemon: DAEMON_DIRECTORIES.some((directory) => path.startsWith(directory)),
	};
}

interface FullScreenWindow {
	readonly id: number;
	readonly ownerPid: number;
	readonly ownerName: string;
	readonly layer: number;
	readonly alpha?: number;
	readonly bounds: FullScreenBounds;
}

interface FullScreenBounds {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/**
 * The front app's name while one of its on-screen windows fills a display: an ordinary window on a full-screen Space
 * (which sits under the camera housing, so its bounds are not the display's), or a window of any level that covers a
 * whole display (a player's or a game's own full screen). Undefined otherwise, and when no app is known to be in front.
 */
export function frontAppFullScreen(
	drawn: readonly FullScreenWindow[],
	frontPid: number | undefined,
	displays: readonly FullScreenBounds[],
	onFullScreenSpace: (windowId: number) => boolean,
): string | undefined {
	if (frontPid === undefined) {
		return undefined;
	}
	return drawn.find(
		(window) =>
			window.ownerPid === frontPid &&
			window.alpha !== 0 &&
			(displays.some((display) => covers(window.bounds, display)) ||
				(window.layer === 0 && onFullScreenSpace(window.id))),
	)?.ownerName;
}

function covers(outer: FullScreenBounds, inner: FullScreenBounds): boolean {
	return (
		outer.x <= inner.x &&
		outer.y <= inner.y &&
		outer.x + outer.width >= inner.x + inner.width &&
		outer.y + outer.height >= inner.y + inner.height
	);
}
