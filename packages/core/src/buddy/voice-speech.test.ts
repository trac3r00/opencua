import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as speech from "./voice.js";

const listing = `Flo (Korean (South Korea)) ko_KR    # 안녕
Yuna                ko_KR    # 안녕하세요
Samantha            en_US    # Hello`;
const dirs: string[] = [];
function freshDir() {
	const dir = mkdtempSync(join(tmpdir(), "buddy-speech-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Buddy speech #given multilingual text", () => {
	it("#when scripts overlap #then Hangul precedes kana and Han before locale fallback", () => {
		for (const text of ["안녕하세요", "ᄀ", "ㄱ", "Click the 저장 button", "保存する 저장"]) {
			expect(speech.detectSpeechLanguage(text)).toBe("ko-KR");
		}
		expect(speech.detectSpeechLanguage("保存する")).toBe("ja-JP");
		expect(speech.detectSpeechLanguage("カナ")).toBe("ja-JP");
		expect(speech.detectSpeechLanguage("你好")).toBe("zh-CN");
		expect(speech.detectSpeechLanguage("Hello")).toBe("en-US");
		expect(speech.detectSpeechLanguage("", "fr-FR")).toBe("fr-FR");
		expect(speech.detectSpeechLanguage("", "")).toBe("en-US");
	});

	it("#when parsing installed voices #then names survive and configured voices win", () => {
		const voices = speech.parseSayVoices(listing);
		expect(voices).toEqual([
			{ name: "Flo (Korean (South Korea))", locale: "ko-KR" },
			{ name: "Yuna", locale: "ko-KR" },
			{ name: "Samantha", locale: "en-US" },
		]);
		expect(speech.pickSayVoice("ko-KR", voices, "auto")).toBe("Yuna");
		expect(speech.pickSayVoice("ko-KR", voices.slice(0, 1))).toBe("Flo (Korean (South Korea))");
		expect(speech.pickSayVoice("en-US", voices, "Flo")).toBeUndefined();
		expect(speech.pickSayVoice("en-US", voices)).toBeUndefined();
		expect(speech.pickSayVoice("ja-JP", voices)).toBeUndefined();
	});

	it("#when choosing a preference #then reject only known language mismatches", () => {
		const voices = speech.parseSayVoices(`${listing}\nDaniel en_GB # Hello`);
		expect(speech.pickSayVoice("en-US", voices, "Samantha")).toBe("Samantha");
		expect(speech.pickSayVoice("en-US", voices, "Daniel")).toBe("Daniel");
		expect(speech.pickSayVoice("ko-KR", voices, "Unknown")).toBe("Unknown");
		expect(speech.pickSayVoice("ko-KR", voices, "Samantha")).toBe("Yuna");
		expect(speech.pickSayVoice("en-US", voices, "Yuna")).toBeUndefined();
	});

	const variants = speech.parseSayVoices(`Flo (Japanese (Japan)) ja_JP
Flo (English (UK)) en_GB
Flo (English (US)) en_US
Flo (Korean (South Korea)) ko_KR
Yuna (Korean (South Korea)) ko_KR
Samantha en_US`);
	for (const [language, preferred, expected] of [
		["ko-KR", "Flo", "Flo (Korean (South Korea))"],
		["en-US", "Flo", "Flo (English (US))"],
		["en-GB", "Flo", "Flo (English (UK))"],
		["en-US", "Flo (Japanese (Japan))", "Flo (English (US))"],
		["ko-KR", "Flo (English (US))", "Flo (Korean (South Korea))"],
		["ko-KR", "Samantha", "Yuna (Korean (South Korea))"],
		["zh-CN", "Flo", undefined],
	] as const) {
		it(`#when choosing ${preferred} for ${language} #then resolve the installed variant or fallback`, () => {
			expect(speech.pickSayVoice(language, variants, preferred)).toBe(expected);
		});
	}

	for (const killed of [true, false]) {
		it(`#when SIGTERM has killed=${killed} #then warn only for a timeout`, async () => {
			const warnings: string[] = [];
			await speech.speakBuddyText("Hello", {
				platform: "win32",
				onWarning: (message) => warnings.push(message),
				runBinary: async () => {
					throw Object.assign(new Error("terminated"), { killed, signal: "SIGTERM" });
				},
			});
			expect(warnings).toEqual(killed ? ["Speech stopped after 10 minutes."] : []);
		});
	}

	async function speak(text: string, stdout = listing, stateDir?: string) {
		const calls: string[][] = [];
		const warnings: string[] = [];
		await speech.speakBuddyText(text, {
			platform: "darwin",
			...(stateDir ? { stateDir } : {}),
			fetchImpl: (async () => new Response(null, { status: 503 })) as unknown as typeof fetch,
			onWarning: (message) => warnings.push(message),
			runBinary: async (cmd, args) => {
				calls.push([cmd, ...args]);
				return { stdout, stderr: "" };
			},
		});
		return { calls, warnings };
	}

	it("#when replies start with a dash #then say receives literal text with or without a voice", async () => {
		expect((await speak("- 첫째")).calls.at(-1)).toEqual(["/usr/bin/say", "-v", "Yuna", "--", "- 첫째"]);
		expect((await speak("--help")).calls.at(-1)).toEqual(["/usr/bin/say", "--", "--help"]);
	});

	it("#when speaking Korean #then say uses Yuna", async () => {
		expect((await speak("안녕하세요")).calls).toEqual([
			["/usr/bin/say", "-v", "?"],
			["/usr/bin/say", "-v", "Yuna", "--", "안녕하세요"],
		]);
	});

	it("#when speaking English #then say keeps its default", async () => {
		expect((await speak("Hello")).calls.at(-1)).toEqual(["/usr/bin/say", "--", "Hello"]);
	});

	it("#when Korean is unavailable #then warn once and still speak", async () => {
		const { calls, warnings } = await speak("안녕", "Samantha en_US # Hello");
		expect(calls.at(-1)).toEqual(["/usr/bin/say", "--", "안녕"]);
		expect(warnings).toEqual([expect.stringContaining("ko-KR")]);
	});

	it("#when configured #then use the saved voice", async () => {
		const dir = freshDir();
		writeFileSync(join(dir, "config.json"), JSON.stringify({ buddyTtsVoice: "Flo" }));
		expect((await speak("Hello", listing, dir)).calls.at(-1)).toEqual(["/usr/bin/say", "--", "Hello"]);
		expect((await speak("안녕", listing, dir)).calls.at(-1)).toEqual([
			"/usr/bin/say",
			"-v",
			"Flo (Korean (South Korea))",
			"--",
			"안녕",
		]);
	});

	it("#when Samantha is saved #then a Korean reply still uses Yuna", async () => {
		const dir = freshDir();
		writeFileSync(join(dir, "config.json"), JSON.stringify({ buddyTtsVoice: "Samantha" }));
		expect((await speak("안녕하세요", listing, dir)).calls.at(-1)).toEqual([
			"/usr/bin/say",
			"-v",
			"Yuna",
			"--",
			"안녕하세요",
		]);
	});

	it("#when speaking on Windows #then select the detected culture before speaking", async () => {
		let script = "";
		await speech.speakBuddyText("안녕", {
			platform: "win32",
			runBinary: async (_, args) => {
				script = args.join(" ");
				return { stdout: "", stderr: "" };
			},
		});
		expect(script).toMatch(/GetInstalledVoices.*Culture.Name -eq 'ko-KR'.*SelectVoice.*\.Speak\(/);
	});
});

describe("Buddy stop #given a state folder", () => {
	for (const name of ["say", "afplay", "powershell.exe", "node"]) {
		it(`#when stopping ${name} #then signal only speech and clear the pid`, () => {
			const dir = freshDir();
			mkdirSync(join(dir, "buddy"));
			const path = join(dir, "buddy", "speaking.pid");
			const killed: number[] = [];
			const deps = { kill: (pid: number) => killed.push(pid), processName: () => name };
			expect(speech.stopBuddySpeech(dir, deps)).toBe(false);
			writeFileSync(path, "123");
			expect(speech.stopBuddySpeech(dir, deps)).toBe(name !== "node");
			expect(killed).toEqual(name === "node" ? [] : [123]);
			expect(existsSync(path)).toBe(false);
		});
	}
});
