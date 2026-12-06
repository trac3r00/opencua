import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "@opencua/test-support";
import { FileOwnInputLedger, type OwnInputLedger } from "./own-input-ledger.js";
import {
	AWAY_SETTLE_SECONDS,
	UserPresenceReader,
	readUserPresence,
	setUserPresenceSourceForTesting,
	userIdleThresholdSeconds,
	userPresentWouldRaise,
} from "./user-presence.js";
import type { Watching } from "./watching.js";

const THRESHOLD_SECONDS = 60;
const THIS_PROCESS = 501;
const OTHER_PROCESS = 502;

let stateDir = "";

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "opencua-presence-"));
});

afterEach(() => {
	rmSync(stateDir, { recursive: true, force: true });
});

/**
 * The HID system's idle counter on a fake wall clock, shared by every OpenCUA process on the Mac. The person's input
 * lands on it, and so do the posts of a process when `ownPostsMoveIt` says so (records that tell an app it is active
 * can move it). Each process keeps its own ledger file in one state directory.
 */
function fakeMac(ownPostsMoveIt: boolean) {
	const mac = {
		now: 1_800_000_000_000,
		lastInputAt: 0,
		locked: false,
		screenSaver: false,
		readable: true,
		/** What the Mac shows of a person watching without input (a player, a call, a full-screen app). */
		watching: undefined as Watching | undefined,
		watchingReads: 0,
	};
	const running = new Map<number, string>();
	const openCua = (pid: number) => {
		running.set(pid, `started-${pid}`);
		const ownInput = new FileOwnInputLedger(
			() => stateDir,
			(candidate) => running.get(candidate),
			{ pid, thread: 0 },
		);
		const reader = new UserPresenceReader(
			{
				secondsSinceHidInput: () => (mac.readable ? (mac.now - mac.lastInputAt) / 1000 : undefined),
				screenLocked: () => mac.locked,
				screenSaverRunning: () => mac.screenSaver,
				watching: () => {
					mac.watchingReads += 1;
					return mac.watching;
				},
				now: () => mac.now,
				ownInput,
			},
			() => THRESHOLD_SECONDS,
		);
		return {
			reader,
			ownEvent(): void {
				reader.beforeOwnInput();
				if (ownPostsMoveIt) {
					mac.lastInputAt = mac.now;
				}
			},
			exit(): void {
				running.delete(pid);
			},
		};
	};
	const thisProcess = openCua(THIS_PROCESS);
	return {
		mac,
		reader: thisProcess.reader,
		ownEvent: thisProcess.ownEvent,
		otherProcess: () => openCua(OTHER_PROCESS),
		personTypes(): void {
			mac.lastInputAt = mac.now;
		},
		wait(milliseconds: number): void {
			mac.now += milliseconds;
		},
	};
}

describe("UserPresenceReader #given the HID idle counter and a 60 s threshold #when presence is read", () => {
	it("#when the person's last input was 5 s ago #then they are present", () => {
		const { reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(5_000);

		expect(reader.read()).toEqual({ present: true, reason: "input", idleSeconds: 5, thresholdSeconds: 60 });
	});

	it("#when it was 2 minutes ago #then they are away, idle", () => {
		const { reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(120_000);

		expect(reader.read()).toEqual({ present: false, idleSeconds: 120, thresholdSeconds: 60, away: "idle" });
	});

	it("#when the screen is locked #then they are away, even right after input", () => {
		const { mac, reader, personTypes } = fakeMac(false);
		personTypes();
		mac.locked = true;

		expect(reader.read()).toEqual({ present: false, thresholdSeconds: 60, away: "locked" });
	});

	it("#when the screen saver runs #then they are away", () => {
		const { mac, reader, personTypes } = fakeMac(false);
		personTypes();
		mac.screenSaver = true;

		expect(reader.read()).toEqual({ present: false, thresholdSeconds: 60, away: "screensaver" });
	});

	it("#when the counter cannot be read #then they count as present: nothing shows they left", () => {
		const { mac, reader } = fakeMac(false);
		mac.readable = false;

		expect(reader.read()).toEqual({ present: true, thresholdSeconds: 60 });
	});

	it("#when the threshold is 0 #then they count as away at once and nothing is read or written", () => {
		const unreadable = (): never => {
			throw new Error("read with presence detection off");
		};
		const ownInput: OwnInputLedger = { posting: unreadable, note: unreadable, read: unreadable };
		const reader = new UserPresenceReader(
			{
				secondsSinceHidInput: unreadable,
				screenLocked: unreadable,
				screenSaverRunning: unreadable,
				watching: unreadable,
				now: unreadable,
				ownInput,
			},
			() => 0,
		);

		reader.beforeOwnInput();
		expect(reader.read()).toEqual({ present: false, thresholdSeconds: 0, away: "idle" });
	});
});

const MOVIE: Watching = { reason: "media", detail: "IINA keeps the display awake (IINA is playing video)" };

describe("UserPresenceReader #given no input for 5 minutes #when the Mac shows the person is still watching", () => {
	it("#when a video plays full screen #then they are present, for the media, with the idle time still told", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);
		mac.watching = MOVIE;

		expect(reader.read()).toEqual({
			present: true,
			reason: "media",
			watching: MOVIE.detail,
			idleSeconds: 300,
			thresholdSeconds: 60,
		});
	});

	it("#when a call runs, or the front app is full screen #then they are present for that reason", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);

		mac.watching = { reason: "meeting", detail: "the microphone is in use (zoom.us)" };
		expect(reader.read()).toMatchObject({ present: true, reason: "meeting" });
		wait(2_000);
		mac.watching = { reason: "fullscreen", detail: "Keynote is full screen in front" };
		expect(reader.read()).toMatchObject({ present: true, reason: "fullscreen" });
	});

	it("#when nothing shows them watching #then they are away, idle", () => {
		const { reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);

		expect(reader.read()).toEqual({ present: false, idleSeconds: 300, thresholdSeconds: 60, away: "idle" });
	});

	it("#when the screen is locked or the screen saver runs while the video goes on #then they are away: nobody sees the screen", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);
		mac.watching = MOVIE;

		mac.locked = true;
		expect(reader.read()).toEqual({ present: false, thresholdSeconds: 60, away: "locked" });
		mac.locked = false;
		mac.screenSaver = true;
		expect(reader.read()).toEqual({ present: false, thresholdSeconds: 60, away: "screensaver" });
	});
});

describe("UserPresenceReader #given the read of what shows a person watching costs a system call #when presence is read often", () => {
	it("#when the person gave input within the threshold #then that read is not made at all", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(5_000);
		mac.watching = MOVIE;

		expect(reader.read()).toMatchObject({ present: true, reason: "input" });
		expect(mac.watchingReads).toBe(0);
	});

	it("#when it is read four times in a second (the watch on a kept app) #then the system is asked once, and again a second later", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);
		mac.watching = MOVIE;

		for (let read = 0; read < 4; read += 1) {
			expect(reader.read()).toMatchObject({ present: true, reason: "media" });
			wait(250);
		}
		expect(mac.watchingReads).toBe(1);

		mac.watching = undefined;
		wait(250);
		expect(reader.read()).toMatchObject({ present: true, reason: "settling" });
		expect(mac.watchingReads).toBe(2);
	});
});

describe("UserPresenceReader #given the person's input has just gone older than the 60 s threshold #when presence is read", () => {
	it("#when a read at 59 s idle is followed by one 2 s later #then they still count as present: away has not held yet", () => {
		const { reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(59_000);
		expect(reader.read()).toMatchObject({ present: true, reason: "input" });
		wait(2_000);

		expect(reader.read()).toEqual({
			present: true,
			reason: "settling",
			idleSeconds: 61,
			thresholdSeconds: 60,
			settlesInSeconds: AWAY_SETTLE_SECONDS - 1,
		});
	});

	it("#when away has held for the whole settle time #then they are away, and not a millisecond sooner", () => {
		const { reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait((THRESHOLD_SECONDS + AWAY_SETTLE_SECONDS) * 1000 - 1);
		expect(reader.read()).toMatchObject({ present: true, reason: "settling" });
		wait(1);

		expect(reader.read()).toEqual({
			present: false,
			idleSeconds: THRESHOLD_SECONDS + AWAY_SETTLE_SECONDS,
			thresholdSeconds: 60,
			away: "idle",
		});
	});

	it("#when they give input while away settles #then they are present for that input again", () => {
		const { reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(70_000);
		expect(reader.read()).toMatchObject({ present: true, reason: "settling" });
		personTypes();
		wait(1_000);

		expect(reader.read()).toEqual({ present: true, reason: "input", idleSeconds: 1, thresholdSeconds: 60 });
	});
});

describe("UserPresenceReader #given a video showed the person watching, 5 minutes after their last input #when it ends", () => {
	it("#when presence is read 2 s after it was last seen playing #then they still count as present", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);
		mac.watching = MOVIE;
		expect(reader.read()).toMatchObject({ present: true, reason: "media" });
		mac.watching = undefined;
		wait(2_000);

		expect(reader.read()).toEqual({
			present: true,
			reason: "settling",
			idleSeconds: 302,
			thresholdSeconds: 60,
			settlesInSeconds: AWAY_SETTLE_SECONDS - 2,
		});
	});

	it("#when nothing has shown them there for the settle time #then they are away", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);
		mac.watching = MOVIE;
		reader.read();
		mac.watching = undefined;
		wait(AWAY_SETTLE_SECONDS * 1000);

		expect(reader.read()).toMatchObject({ present: false, away: "idle" });
	});

	it("#when the counter could not be read and then reads 5 minutes #then away settles from that read too", () => {
		const { mac, reader, personTypes, wait } = fakeMac(false);
		personTypes();
		wait(300_000);
		mac.readable = false;
		expect(reader.read()).toMatchObject({ present: true });
		mac.readable = true;
		wait(1_000);

		expect(reader.read()).toMatchObject({ present: true, reason: "settling" });
	});
});

describe("userPresentWouldRaise #given why the person counts as at the Mac", () => {
	it("#when they are watching without input #then the refusal names what shows it and waits for it to end", () => {
		const refusal = userPresentWouldRaise(
			"Opening the menu",
			{ present: true, reason: "media", watching: MOVIE.detail, idleSeconds: 300, thresholdSeconds: 60 },
			"menu",
		);

		expect(refusal).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			delivery: "not_sent",
			retry: "safe",
			evidence: { reason: "media", watching: MOVIE.detail, idle_s: 300, away_after_s: 60, shows: "menu" },
		});
	});

	it("#when they gave input a moment ago #then the evidence says input", () => {
		const refusal = userPresentWouldRaise(
			"The window command",
			{ present: true, reason: "input", idleSeconds: 4.2, thresholdSeconds: 60 },
			"editor",
		);

		expect(refusal).toMatchObject({ evidence: { reason: "input", idle_s: 4, away_after_s: 60, shows: "editor" } });
	});

	it("#when away is still settling #then the evidence says so, and how long it has left", () => {
		const refusal = userPresentWouldRaise(
			"The window command",
			{ present: true, reason: "settling", idleSeconds: 61.2, thresholdSeconds: 60, settlesInSeconds: 13.8 },
			"window",
		);

		expect(refusal).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			delivery: "not_sent",
			retry: "safe",
			evidence: { reason: "settling", idle_s: 61, away_after_s: 60, settles_in_s: 14, shows: "window" },
		});
	});
});

describe("UserPresenceReader #given OpenCUA's own events around a read #when the person has been away 2 minutes", () => {
	it("#when those events reset the HID idle counter #then they are not taken for the person's input: still away", () => {
		const { reader, personTypes, wait, ownEvent } = fakeMac(true);
		personTypes();
		wait(120_000);
		for (let event = 0; event < 20; event += 1) {
			ownEvent();
			wait(4);
		}
		wait(30);

		const presence = reader.read();
		expect(presence).toMatchObject({ present: false, away: "idle" });
		expect(presence.idleSeconds).toBeGreaterThanOrEqual(120);
	});

	it("#when those events leave the counter alone #then the person's own idle time is read", () => {
		const { reader, personTypes, wait, ownEvent } = fakeMac(false);
		personTypes();
		wait(120_000);
		ownEvent();
		wait(30);

		expect(reader.read()).toMatchObject({ present: false, idleSeconds: 120.03 });
	});

	it("#when the person types between two of those events #then that input counts: they are present", () => {
		const { reader, personTypes, wait, ownEvent } = fakeMac(true);
		personTypes();
		wait(120_000);
		ownEvent();
		wait(60);
		personTypes();
		wait(60);
		ownEvent();
		wait(10);

		expect(reader.read()).toMatchObject({ present: true });
	});

	it("#when the person types after the last of those events #then they are present", () => {
		const { reader, personTypes, wait, ownEvent } = fakeMac(true);
		personTypes();
		wait(120_000);
		ownEvent();
		wait(500);
		personTypes();
		wait(1_000);

		expect(reader.read()).toMatchObject({ present: true, idleSeconds: 1 });
	});

	it("#when this process's own posts come 3 s apart (a rename's steps) #then each read in between still finds the person away", () => {
		const { reader, personTypes, wait, ownEvent } = fakeMac(true);
		personTypes();
		wait(120_000);
		for (let step = 0; step < 3; step += 1) {
			ownEvent();
			wait(1_000);
			expect(reader.read()).toMatchObject({ present: false, away: "idle" });
			wait(2_000);
		}
	});
});

describe("UserPresenceReader #given another OpenCUA process on the same Mac #when the person has been away 2 minutes", () => {
	it("#when that process's post (an activation claim) moves the HID idle counter #then this process still finds the person away, and so does that one", () => {
		const { reader, personTypes, wait, otherProcess } = fakeMac(true);
		const other = otherProcess();
		personTypes();
		wait(120_000);
		other.ownEvent();
		wait(1_000);

		const here = reader.read();
		const there = other.reader.read();
		expect(here).toMatchObject({ present: false, away: "idle" });
		expect(here.idleSeconds).toBeGreaterThanOrEqual(120);
		expect(there).toEqual(here);
	});

	it("#when that process posts every 30 s for 10 minutes #then the person still counts as away all along", () => {
		const { reader, personTypes, wait, otherProcess } = fakeMac(true);
		const other = otherProcess();
		personTypes();
		wait(120_000);
		for (let post = 0; post < 20; post += 1) {
			other.ownEvent();
			wait(30_000);
			expect(reader.read()).toMatchObject({ present: false, away: "idle" });
		}
	});

	it("#when the person typed just before that process's post and the counter now shows only the post #then their input still counts: present", () => {
		const { reader, personTypes, wait, otherProcess } = fakeMac(true);
		const other = otherProcess();
		personTypes();
		wait(120_000);
		personTypes();
		wait(2_000);
		other.ownEvent();
		wait(1_000);

		expect(reader.read()).toMatchObject({ present: true, idleSeconds: 3 });
	});

	it("#when the person types after that process's post #then they are present", () => {
		const { reader, personTypes, wait, otherProcess } = fakeMac(true);
		const other = otherProcess();
		personTypes();
		wait(120_000);
		other.ownEvent();
		wait(1_500);
		personTypes();
		wait(1_000);

		expect(reader.read()).toMatchObject({ present: true, idleSeconds: 1 });
	});

	it("#when that process has exited #then its ledger file is removed by the next read", () => {
		const { reader, personTypes, wait, otherProcess } = fakeMac(false);
		const other = otherProcess();
		personTypes();
		other.ownEvent();
		const ledger = join(stateDir, "own-input");
		expect(readdirSync(ledger)).toEqual([`${OTHER_PROCESS}-0.json`]);
		other.exit();
		wait(1_000);

		reader.read();

		expect(existsSync(join(ledger, `${OTHER_PROCESS}-0.json`))).toBe(false);
	});
});

describe("userIdleThresholdSeconds #given OPENCUA_USER_IDLE_SECONDS", () => {
	it("#when it is unset #then the person counts as away after 5 minutes", () => {
		expect(userIdleThresholdSeconds({})).toBe(300);
	});

	it("#when it is a number of seconds, 0 included #then that number", () => {
		expect(userIdleThresholdSeconds({ OPENCUA_USER_IDLE_SECONDS: "30" })).toBe(30);
		expect(userIdleThresholdSeconds({ OPENCUA_USER_IDLE_SECONDS: " 2.5 " })).toBe(2.5);
		expect(userIdleThresholdSeconds({ OPENCUA_USER_IDLE_SECONDS: "0" })).toBe(0);
	});

	it("#when it is no number of seconds #then the default", () => {
		expect(userIdleThresholdSeconds({ OPENCUA_USER_IDLE_SECONDS: "soon" })).toBe(300);
		expect(userIdleThresholdSeconds({ OPENCUA_USER_IDLE_SECONDS: "-5" })).toBe(300);
		expect(userIdleThresholdSeconds({ OPENCUA_USER_IDLE_SECONDS: "" })).toBe(300);
	});
});

describe("readUserPresence #given the process's own reader", () => {
	afterEach(() => {
		setUserPresenceSourceForTesting(undefined);
		vi.unstubAllEnvs();
	});

	it("#when OPENCUA_USER_IDLE_SECONDS is 0 #then the person counts as away", () => {
		vi.stubEnv("OPENCUA_USER_IDLE_SECONDS", "0");

		expect(readUserPresence()).toEqual({ present: false, thresholdSeconds: 0, away: "idle" });
	});

	it("#when a test source stands in for it #then that source answers", () => {
		setUserPresenceSourceForTesting(() => ({ present: true, idleSeconds: 3, thresholdSeconds: 60 }));

		expect(readUserPresence()).toEqual({ present: true, idleSeconds: 3, thresholdSeconds: 60 });
	});
});
