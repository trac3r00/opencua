import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addBuddyDrawing,
	clearBuddyDrawings,
	listBuddyDrawings,
	removeBuddyDrawing,
	renderBuddyDrawingsSvg,
} from "./drawing.js";
import {
	buddyPlatformCapabilities,
	parseWindowsCursorOutput,
	windowsCursorPositionScript,
	windowsHotkeyStateScript,
	windowsHudScript,
	windowsListenScript,
	windowsSpeakScript,
} from "./platform-windows.js";
import { PushToTalkDetector, listenForVoice, parseHotkeyChord, speakBuddyText } from "./voice.js";

let stateDir = "";
afterEach(() => {
	if (stateDir !== "") rmSync(stateDir, { recursive: true, force: true });
	stateDir = "";
});

function freshDir(): string {
	stateDir = mkdtempSync(join(tmpdir(), "buddy-xplat-"));
	return stateDir;
}

describe("Buddy screen drawing #given a state folder", () => {
	it("#when adding strokes, shapes, and sticky notes #then they persist, validate, and render to SVG", () => {
		const dir = freshDir();
		const stroke = addBuddyDrawing(dir, {
			kind: "stroke",
			points: [
				{ x: 10, y: 10 },
				{ x: 120, y: 40 },
			],
			color: "#ff3b30",
		});
		const box = addBuddyDrawing(dir, {
			kind: "box",
			points: [
				{ x: 20, y: 20 },
				{ x: 200, y: 120 },
			],
		});
		const sticky = addBuddyDrawing(dir, {
			kind: "sticky",
			points: [{ x: 300, y: 80 }],
			text: "Review <PR> & ship",
		});
		expect(listBuddyDrawings(dir)).toHaveLength(3);
		expect(() => addBuddyDrawing(dir, { kind: "sticky", points: [{ x: 1, y: 1 }], text: "   " })).toThrow(/text/);
		expect(() => addBuddyDrawing(dir, { kind: "box", points: [{ x: 1, y: 1 }] })).toThrow(/at least 2/);
		expect(() =>
			addBuddyDrawing(dir, {
				kind: "stroke",
				points: [
					{ x: 0, y: 0 },
					{ x: 5, y: 5 },
				],
				color: "red",
			}),
		).toThrow(/hex/);

		const svg = renderBuddyDrawingsSvg(listBuddyDrawings(dir), 800, 600);
		expect(svg).toContain("<polyline");
		expect(svg).toContain("<rect");
		expect(svg).toContain("Review &lt;PR&gt; &amp; ship");

		expect(removeBuddyDrawing(dir, box.id)).toBe(true);
		expect(listBuddyDrawings(dir).map((d) => d.id)).toEqual([stroke.id, sticky.id]);
		expect(clearBuddyDrawings(dir)).toBe(2);
		expect(listBuddyDrawings(dir)).toEqual([]);
	});
});

describe("Buddy voice & push-to-talk hotkey #given macOS and Windows targets", () => {
	it("#when parsing chords #then both macOS flag masks and Windows VK codes are derived", () => {
		const chord = parseHotkeyChord("Ctrl + Option + Space");
		expect(chord.normalized).toBe("ctrl+opt+space");
		expect(chord.macFlagMask).toBe(0x40000 | 0x80000);
		expect(chord.winVkCodes).toEqual([0x11, 0x12, 0x20]);
		expect(() => parseHotkeyChord("not a chord !!")).toThrow(/invalid hotkey chord/);
	});

	it("#when sampling PushToTalkDetector #then press and release fire deterministically after debounce", () => {
		let down = false;
		const events: string[] = [];
		const ptt = new PushToTalkDetector({
			isChordDown: () => down,
			onPress: () => events.push("press"),
			onRelease: () => events.push("release"),
			requiredSamples: 2,
		});
		down = true;
		expect(ptt.sample()).toBe(false);
		expect(ptt.sample()).toBe(true);
		expect(events).toEqual(["press"]);
		down = false;
		expect(ptt.sample()).toBe(false);
		expect(events).toEqual(["press", "release"]);
	});

	it("#when listening and speaking on Windows and macOS #then platform-appropriate backends are invoked", async () => {
		const winCalls: string[] = [];
		const winResult = await listenForVoice({
			provider: "apple-speech",
			platform: "win32",
			locale: "ko-KR",
			timeoutSec: 5,
			runBinary: async (cmd, args) => {
				winCalls.push(`${cmd} ${args.join(" ")}`);
				return { stdout: "안녕하세요 버디\n", stderr: "" };
			},
		});
		expect(winResult).toEqual({
			text: "안녕하세요 버디",
			provider: "apple-speech",
			locale: "ko-KR",
			platform: "win32",
		});
		expect(winCalls[0]).toContain("powershell.exe");

		const speakCalls: string[] = [];
		await speakBuddyText("Hello Buddy", {
			platform: "win32",
			runBinary: async (cmd, args) => {
				speakCalls.push(`${cmd} ${args.join(" ")}`);
				return { stdout: "", stderr: "" };
			},
		});
		expect(speakCalls[0]).toContain("SpeechSynthesizer");

		const dir = freshDir();
		const wav = join(dir, "sample.wav");
		writeFileSync(wav, Buffer.from("RIFF0000WAVE"));
		const prevKey = process.env["OPENAI_API_KEY"];
		process.env["OPENAI_API_KEY"] = "test-key";
		try {
			const whisper = await listenForVoice({
				provider: "whisper",
				audioFilePath: wav,
				fetchImpl: (async () =>
					new Response(JSON.stringify({ text: "hello whisper" }), { status: 200 })) as unknown as typeof fetch,
			});
			expect(whisper.text).toBe("hello whisper");
		} finally {
			if (prevKey === undefined) process.env["OPENAI_API_KEY"] = undefined;
			else process.env["OPENAI_API_KEY"] = prevKey;
		}
	});
});

describe("Windows Buddy parity backend #given win32 scripts and capabilities", () => {
	it("#when generating PowerShell scripts and inspecting capabilities #then notch/bottom HUD, cursor, hotkey, and speech are supported", () => {
		expect(parseWindowsCursorOutput("640,360\r\n")).toEqual({ x: 640, y: 360 });
		expect(parseWindowsCursorOutput("bad")).toBeNull();
		expect(windowsCursorPositionScript()).toContain("GetCursorPos");
		expect(windowsHotkeyStateScript([0x11, 0x12, 0x20])).toContain("GetAsyncKeyState");
		expect(windowsSpeakScript("It's ready")).toContain("It''s ready");
		expect(windowsListenScript(8, "en-US")).toContain("DictationGrammar");
		expect(windowsHudScript({ feedDir: "C:\\hud", placement: "notch", text: "OpenClaw" })).toContain("$w.Top = 8");
		expect(windowsHudScript({ feedDir: "C:\\hud", placement: "bottom", text: "OpenClaw" })).toContain(
			"WorkArea.Height",
		);
		expect(buddyPlatformCapabilities("win32")).toMatchObject({
			platform: "win32",
			notchStyle: "top-center-bar",
			ttsBackend: "windows-system-speech",
			sttBackend: "windows-system-speech",
			cursorFollowBackend: "windows-user32-wpf",
			drawingBackend: "windows-wpf-overlay",
		});
		expect(buddyPlatformCapabilities("darwin").notchStyle).toBe("hardware-notch");
	});
});
