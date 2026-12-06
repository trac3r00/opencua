import { describe, expect, it } from "bun:test";
import { type PowerAssertion, type WatchingFacts, frontAppFullScreen, watchingFrom } from "./watching.js";

const OWN_HOLD = "opencua Computer Use";
const DISPLAY = { x: 0, y: 0, width: 1728, height: 1117 };

function hold(type: string, processName: string, name: string, extra: Partial<PowerAssertion> = {}): PowerAssertion {
	return { pid: 700, processName, type, name, level: 255, resources: [], ...extra };
}

function facts(assertions: readonly PowerAssertion[], extra: Partial<WatchingFacts> = {}): WatchingFacts {
	return { assertions, ownHoldName: OWN_HOLD, executableOf: () => undefined, fullScreen: undefined, ...extra };
}

const videoWakeLock = hold("PreventUserIdleDisplaySleep", "Google Chrome", "Video Wake Lock");
/** What coreaudiod holds while a process runs an audio device, as IOPMCopyAssertionsByProcess lists it. */
function audio(direction: "audio-out" | "audio-in", client: number): PowerAssertion {
	return hold(
		"PreventUserIdleSystemSleep",
		"coreaudiod",
		`com.apple.audio.BuiltIn:${direction === "audio-out" ? "output" : "input"}.context.preventuseridlesleep`,
		{ pid: 679, onBehalfOfPid: client, resources: [direction, "BuiltIn"] },
	);
}

describe("watchingFrom #given the power assertions other processes hold and the front app's windows", () => {
	it("#when a player holds the display awake (a video playing) #then the person is watching: media, naming the player", () => {
		expect(watchingFrom(facts([videoWakeLock]))).toEqual({
			reason: "media",
			detail: "Google Chrome keeps the display awake (Video Wake Lock)",
		});
	});

	it("#when the legacy display-sleep assertion type is held #then it counts the same", () => {
		expect(watchingFrom(facts([hold("NoDisplaySleepAssertion", "VLC", "VLC media playback")]))?.reason).toBe("media");
	});

	it("#when the only display hold is OpenCUA's own task hold, from this or another OpenCUA process #then nobody is watching", () => {
		expect(watchingFrom(facts([hold("PreventUserIdleDisplaySleep", "node", OWN_HOLD)]))).toBeUndefined();
	});

	it("#when the display hold is a keep-awake tool's (caffeinate, a menu bar utility) #then nobody is watching: it is held with no one there", () => {
		for (const kept of [
			hold("PreventUserIdleDisplaySleep", "caffeinate", "caffeinate command-line tool"),
			hold("PreventUserIdleDisplaySleep", "Vorssaint", "Vorssaint: keep the display on"),
			hold("PreventUserIdleDisplaySleep", "Amphetamine", "Amphetamine session"),
		]) {
			expect(watchingFrom(facts([kept]))).toBeUndefined();
		}
	});

	it("#when the display hold is another computer-use agent's (read live: cua-driver while it worked) #then nobody is watching: an agent is not the person", () => {
		for (const kept of [
			hold("PreventUserIdleDisplaySleep", "cua-driver", "Cua Driver: an agent is working on this Mac"),
			hold("PreventUserIdleDisplaySleep", "agent-desktop", "agent-desktop session"),
			hold("PreventUserIdleDisplaySleep", "SomeTool", "An agent is working on this Mac"),
		]) {
			expect(watchingFrom(facts([kept]))).toBeUndefined();
		}
	});

	it("#when a display hold was released (level 0) #then it shows nothing", () => {
		expect(watchingFrom(facts([{ ...videoWakeLock, level: 0 }]))).toBeUndefined();
	});

	it("#when only the system is kept from sleeping (a backup, Handoff, powerd) #then nobody is watching", () => {
		expect(
			watchingFrom(
				facts([
					hold("PreventUserIdleSystemSleep", "sharingd", "Handoff"),
					hold("PreventUserIdleSystemSleep", "powerd", "Powerd - Prevent sleep while display is on"),
					hold("UserIsActive", "WindowServer", "com.apple.iohideventsystem.queue.tickle"),
				]),
			),
		).toBeUndefined();
	});
});

describe("watchingFrom #given an audio device some process keeps running", () => {
	it("#when an app plays sound #then the person is there: media, naming the app's process", () => {
		const playing = facts([audio("audio-out", 4100)], {
			executableOf: (pid) => (pid === 4100 ? "/Applications/Spotify.app/Contents/MacOS/Spotify" : undefined),
		});

		expect(watchingFrom(playing)).toEqual({ reason: "media", detail: "Spotify is playing audio" });
	});

	it("#when a system daemon keeps an output open with nothing playing (avconferenced for a Continuity link) #then nobody is listening", () => {
		const linked = facts([audio("audio-out", 53036)], {
			executableOf: (pid) => (pid === 53036 ? "/usr/libexec/avconferenced" : undefined),
		});

		expect(watchingFrom(linked)).toBeUndefined();
	});

	it("#when the process the output runs for cannot be named #then it counts: nothing shows it is a daemon's idle link", () => {
		expect(watchingFrom(facts([audio("audio-out", 4100)]))).toEqual({ reason: "media", detail: "audio is playing" });
	});

	it("#when a microphone is in use #then the person is in a meeting or speaking to the Mac, whoever captures it", () => {
		const call = facts([audio("audio-in", 53036), audio("audio-out", 53036)], {
			executableOf: () => "/usr/libexec/avconferenced",
		});

		expect(watchingFrom(call)).toEqual({ reason: "meeting", detail: "the microphone is in use (avconferenced)" });
	});

	it("#when a meeting app holds the display awake with its microphone muted #then it is a meeting, not media", () => {
		const muted = facts([hold("PreventUserIdleDisplaySleep", "zoom.us", "Zoom video wake lock")]);

		expect(watchingFrom(muted)).toEqual({
			reason: "meeting",
			detail: "zoom.us keeps the display awake (Zoom video wake lock)",
		});
	});
});

describe("watchingFrom #given the front app's window fills a display", () => {
	it("#when nothing is played or captured #then the person counts as watching: fullscreen, naming the app", () => {
		expect(watchingFrom(facts([], { fullScreen: "Keynote" }))).toEqual({
			reason: "fullscreen",
			detail: "Keynote is full screen in front",
		});
	});

	it("#when a video also plays #then media is the reason given: it says more than the window's size", () => {
		expect(watchingFrom(facts([videoWakeLock], { fullScreen: "Google Chrome" }))?.reason).toBe("media");
	});

	it("#when a meeting runs while a video plays full screen #then meeting comes first", () => {
		expect(watchingFrom(facts([videoWakeLock, audio("audio-in", 9)], { fullScreen: "Google Chrome" }))?.reason).toBe(
			"meeting",
		);
	});

	it("#when nothing holds and nothing is full screen #then nobody is watching", () => {
		expect(watchingFrom(facts([]))).toBeUndefined();
	});
});

describe("frontAppFullScreen #given the on-screen windows front to back, the front app and the displays", () => {
	const window = (ownerPid: number, bounds: typeof DISPLAY, id = ownerPid) => ({
		id,
		ownerPid,
		ownerName: ownerPid === 10 ? "IINA" : "Notes",
		layer: 0,
		bounds,
	});

	it("#when the front app's window is on a full-screen Space #then that app is full screen, even under the camera housing", () => {
		const belowNotch = window(10, { x: 0, y: 38, width: 1728, height: 1079 });

		expect(frontAppFullScreen([belowNotch], 10, [DISPLAY], (id) => id === belowNotch.id)).toBe("IINA");
	});

	it("#when the front app's window covers a whole display without a Space of its own (a player's own full screen) #then it is full screen too", () => {
		expect(frontAppFullScreen([window(10, DISPLAY)], 10, [DISPLAY], () => false)).toBe("IINA");
	});

	it("#when the front app's window is only large (zoomed under the menu bar) #then it is not full screen", () => {
		const zoomed = window(10, { x: 0, y: 25, width: 1728, height: 1000 });

		expect(frontAppFullScreen([zoomed], 10, [DISPLAY], () => false)).toBeUndefined();
	});

	it("#when another app's window is full screen behind the front app #then the front app is not", () => {
		const front = window(20, { x: 100, y: 100, width: 600, height: 400 });

		expect(frontAppFullScreen([front, window(10, DISPLAY)], 20, [DISPLAY], (id) => id === 10)).toBeUndefined();
	});

	it("#when no app is known to be in front #then nothing is full screen", () => {
		expect(frontAppFullScreen([window(10, DISPLAY)], undefined, [DISPLAY], () => true)).toBeUndefined();
	});
});
