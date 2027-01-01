import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type BuddyVoiceProvider, readHudSettings } from "../platform/hud-settings.js";
import { getBuddyApiKey } from "./api-keys.js";
import { buddyDir } from "./assistant.js";
import { windowsListenScript, windowsSpeakScript } from "./platform-windows.js";

const runFile = promisify(execFile);

export interface ParsedHotkeyChord {
	readonly normalized: string;
	readonly modifiers: readonly string[];
	readonly key?: string;
	readonly macFlagMask: number;
	readonly winVkCodes: readonly number[];
}

const MAC_FLAG_BITS: Readonly<Record<string, number>> = {
	ctrl: 0x40000,
	control: 0x40000,
	opt: 0x80000,
	option: 0x80000,
	alt: 0x80000,
	cmd: 0x100000,
	command: 0x100000,
	shift: 0x20000,
	fn: 0x800000,
};

const WIN_MODIFIER_VK: Readonly<Record<string, number>> = {
	ctrl: 0x11,
	control: 0x11,
	opt: 0x12,
	option: 0x12,
	alt: 0x12,
	cmd: 0x5b,
	command: 0x5b,
	shift: 0x10,
	fn: 0xff,
};

const WIN_NAMED_VK: Readonly<Record<string, number>> = {
	space: 0x20,
	tab: 0x09,
	enter: 0x0d,
	return: 0x0d,
	escape: 0x1b,
	esc: 0x1b,
};

const CANONICAL_MODIFIER: Readonly<Record<string, string>> = {
	ctrl: "ctrl",
	control: "ctrl",
	opt: "opt",
	option: "opt",
	alt: "opt",
	cmd: "cmd",
	command: "cmd",
	shift: "shift",
	fn: "fn",
};

const HOTKEY_KEY_RE = /^([a-z0-9]|f[1-9]|f1[0-2]|space|tab|enter|return|escape|esc)$/;

function winKeyVk(key: string): number {
	const named = WIN_NAMED_VK[key];
	if (named !== undefined) return named;
	if (/^f([1-9]|1[0-2])$/.test(key)) {
		return 0x6f + Number.parseInt(key.slice(1), 10);
	}
	return key.toUpperCase().charCodeAt(0);
}

export function parseHotkeyChord(raw: string): ParsedHotkeyChord {
	const tokens = raw
		.trim()
		.toLowerCase()
		.split("+")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	if (tokens.length === 0) {
		throw new Error(`invalid hotkey chord "${raw}"; expected e.g. ctrl+opt or ctrl+opt+space`);
	}
	const modifiers: string[] = [];
	const keys: string[] = [];
	let macFlagMask = 0;
	const winVks: number[] = [];
	for (const token of tokens) {
		const canonical = CANONICAL_MODIFIER[token];
		if (canonical !== undefined) {
			if (!modifiers.includes(canonical)) {
				modifiers.push(canonical);
				macFlagMask |= MAC_FLAG_BITS[token] ?? 0;
				winVks.push(WIN_MODIFIER_VK[token] ?? 0);
			}
		} else {
			keys.push(token);
		}
	}
	if (modifiers.length === 0 || keys.length > 1 || keys.some((k) => !HOTKEY_KEY_RE.test(k))) {
		throw new Error(`invalid hotkey chord "${raw}"; expected modifiers (ctrl, opt, cmd, shift) with optional key`);
	}
	const key = keys[0];
	if (key !== undefined) {
		winVks.push(winKeyVk(key));
	}
	const normalized = key === undefined ? modifiers.join("+") : [...modifiers, key].join("+");
	return {
		normalized,
		modifiers,
		...(key === undefined ? {} : { key }),
		macFlagMask,
		winVkCodes: winVks,
	};
}

export interface PushToTalkOptions {
	readonly isChordDown: () => boolean;
	readonly onPress: () => void;
	readonly onRelease: () => void;
	readonly requiredSamples?: number;
}

export class PushToTalkDetector {
	private readonly isChordDown: () => boolean;
	private readonly onPress: () => void;
	private readonly onRelease: () => void;
	private readonly requiredSamples: number;
	private downSamples = 0;
	private active = false;

	constructor(options: PushToTalkOptions) {
		this.isChordDown = options.isChordDown;
		this.onPress = options.onPress;
		this.onRelease = options.onRelease;
		this.requiredSamples = Math.max(1, options.requiredSamples ?? 2);
	}

	sample(): boolean {
		const down = this.isChordDown();
		if (down) {
			this.downSamples += 1;
			if (!this.active && this.downSamples >= this.requiredSamples) {
				this.active = true;
				this.onPress();
			}
		} else {
			this.downSamples = 0;
			if (this.active) {
				this.active = false;
				this.onRelease();
			}
		}
		return this.active;
	}

	isActive(): boolean {
		return this.active;
	}
}

export interface VoiceTranscriptionResult {
	readonly text: string;
	readonly provider: BuddyVoiceProvider;
	readonly locale: string;
	readonly platform: NodeJS.Platform;
}

const moduleDir = dirname(fileURLToPath(import.meta.url));
const VOICE_BINARY_CANDIDATES: readonly string[] = [
	join(moduleDir, "../../native/voice-input"),
	join(moduleDir, "../../../native/voice-input"),
	join(moduleDir, "../native/voice-input"),
];

export function voiceInputBinary(): string | undefined {
	return VOICE_BINARY_CANDIDATES.find((candidate) => existsSync(candidate));
}

export interface ListenVoiceOptions {
	readonly provider: BuddyVoiceProvider;
	readonly locale?: string;
	readonly timeoutSec?: number;
	readonly audioFilePath?: string;
	readonly stateDir?: string;
	readonly platform?: NodeJS.Platform;
	readonly fetchImpl?: typeof fetch;
	readonly runBinary?: (
		command: string,
		args: readonly string[],
	) => Promise<{ readonly stdout: string; readonly stderr: string }>;
}

function elevenLabsLanguageCode(locale: string): string | undefined {
	if (locale.length === 0 || locale.toLowerCase() === "auto") return undefined;
	const low = locale.toLowerCase();
	if (low.startsWith("en")) return "eng";
	if (low.startsWith("ko")) return "kor";
	if (low.startsWith("ja")) return "jpn";
	if (low.startsWith("zh")) return "zho";
	if (low.startsWith("es")) return "spa";
	if (low.startsWith("fr")) return "fra";
	if (low.startsWith("de")) return "deu";
	return undefined;
}

export async function listenForVoice(options: ListenVoiceOptions): Promise<VoiceTranscriptionResult> {
	const platform = options.platform ?? process.platform;
	const locale = options.locale ?? "en-US";
	const timeoutSec = Math.max(1, Math.min(120, options.timeoutSec ?? 10));
	const runner =
		options.runBinary ??
		((cmd, args) => runFile(cmd, [...args], { encoding: "utf8", timeout: (timeoutSec + 10) * 1000 }));

	if (options.provider === "whisper") {
		const apiKey = process.env["OPENAI_API_KEY"];
		if (!apiKey) throw new Error("OPENAI_API_KEY is required for whisper voice provider");
		if (!options.audioFilePath) throw new Error("audioFilePath is required for whisper transcription");
		const audioBytes = readFileSync(options.audioFilePath);
		const form = new FormData();
		form.append("model", "whisper-1");
		form.append("file", new Blob([audioBytes], { type: "audio/wav" }), "speech.wav");
		const res = await (options.fetchImpl ?? fetch)("https://api.openai.com/v1/audio/transcriptions", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}` },
			body: form,
		});
		if (!res.ok) throw new Error(`whisper transcription failed: HTTP ${res.status}`);
		const json = (await res.json()) as { readonly text?: string };
		return { text: (json.text ?? "").trim(), provider: "whisper", locale, platform };
	}

	if (options.provider === "gemini") {
		const apiKey =
			options.stateDir !== undefined ? getBuddyApiKey(options.stateDir, "gemini") : process.env["GEMINI_API_KEY"];
		if (!apiKey) throw new Error("Gemini API key is required (set via Buddy Settings > API Keys or GEMINI_API_KEY)");
		if (!options.audioFilePath) throw new Error("audioFilePath is required for gemini transcription");
		const base64 = readFileSync(options.audioFilePath).toString("base64");
		const langHint = locale !== "auto" && locale.length > 0 ? ` Spoken language hint: ${locale}.` : "";
		const res = await (options.fetchImpl ?? fetch)(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
			{
				method: "POST",
				headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
				body: JSON.stringify({
					contents: [
						{
							parts: [
								{
									text: `Transcribe this speech verbatim with proper punctuation and no extra commentary.${langHint}`,
								},
								{ inline_data: { mime_type: "audio/wav", data: base64 } },
							],
						},
					],
				}),
			},
		);
		if (!res.ok) throw new Error(`gemini transcription failed: HTTP ${res.status}`);
		const json = (await res.json()) as {
			readonly candidates?: readonly {
				readonly content?: { readonly parts?: readonly { readonly text?: string }[] };
			}[];
		};
		const text = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
		return { text: text.trim(), provider: "gemini", locale, platform };
	}

	if (options.provider === "elevenlabs") {
		const apiKey =
			options.stateDir !== undefined
				? getBuddyApiKey(options.stateDir, "elevenlabs")
				: process.env["ELEVENLABS_API_KEY"];
		if (!apiKey) {
			throw new Error("ElevenLabs API key is required (set via Buddy Settings > API Keys or ELEVENLABS_API_KEY)");
		}
		if (!options.audioFilePath) throw new Error("audioFilePath is required for elevenlabs transcription");
		const audioBytes = readFileSync(options.audioFilePath);
		const form = new FormData();
		form.append("model_id", "scribe_v2");
		const langCode = elevenLabsLanguageCode(locale);
		if (langCode !== undefined) form.append("language_code", langCode);
		form.append("file", new Blob([audioBytes], { type: "audio/wav" }), "speech.wav");
		const res = await (options.fetchImpl ?? fetch)("https://api.elevenlabs.io/v1/speech-to-text", {
			method: "POST",
			headers: { "xi-api-key": apiKey },
			body: form,
		});
		if (!res.ok) throw new Error(`elevenlabs transcription failed: HTTP ${res.status}`);
		const json = (await res.json()) as { readonly text?: string };
		return { text: (json.text ?? "").trim(), provider: "elevenlabs", locale, platform };
	}

	if (platform === "win32") {
		const script = windowsListenScript(timeoutSec, locale);
		const { stdout } = await runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
		return { text: stdout.trim(), provider: options.provider, locale, platform };
	}

	const binary = voiceInputBinary();
	if (binary === undefined) {
		throw new Error("voice-input native binary is not built; run packages/core/native/build.sh");
	}
	const { stdout } = await runner(binary, ["--locale", locale, "--timeout", String(timeoutSec)]);
	let text = stdout.trim();
	const lastJsonLine = stdout
		.split("\n")
		.map((l) => l.trim())
		.reverse()
		.find((l) => l.startsWith("{"));
	if (lastJsonLine !== undefined) {
		try {
			const parsed = JSON.parse(lastJsonLine) as { readonly text?: string };
			if (typeof parsed.text === "string") text = parsed.text.trim();
		} catch {}
	}
	return { text, provider: options.provider, locale, platform };
}

export function detectSpeechLanguage(text: string, fallbackLocale?: string): string {
	if (/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/u.test(text)) return "ko-KR";
	if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja-JP";
	if (/\p{Script=Han}/u.test(text)) return "zh-CN";
	return fallbackLocale && /^[a-z]{2}-[A-Z]{2}$/.test(fallbackLocale) ? fallbackLocale : "en-US";
}

type SayVoice = { name: string; locale: string };

export function parseSayVoices(listing: string): readonly SayVoice[] {
	const voices: SayVoice[] = [];
	for (const line of listing.split("\n")) {
		const match = line.trim().match(/^([^#]+?)\s+([a-z]{2}_[A-Z]{2})\s*(?:#|$)/);
		if (match?.[1] && match[2]) voices.push({ name: match[1], locale: match[2].replace("_", "-") });
	}
	return voices;
}

const defaultVoices: Readonly<Record<string, string>> = { "ko-KR": "Yuna", "ja-JP": "Kyoko", "zh-CN": "Tingting" };

export function pickSayVoice(language: string, voices: readonly SayVoice[], preferred?: string): string | undefined {
	if (preferred && preferred !== "auto") {
		const installed = voices.filter(({ name }) => name === preferred || name.startsWith(`${preferred} (`));
		const sameLanguage = (voice: SayVoice) => voice.locale.split("-")[0] === language.split("-")[0];
		const bestMatch = (candidates: readonly SayVoice[]) =>
			candidates.find((voice) => voice.locale === language) ?? candidates.find(sameLanguage);
		const match = bestMatch(installed);
		if (match) return match.name;
		const base = preferred.split(" (")[0];
		if (base !== preferred) {
			const sibling = bestMatch(voices.filter((voice) => voice.name.split(" (")[0] === base));
			if (sibling) return sibling.name;
		}
		if (!installed.length) return preferred;
	}
	if (language === "en-US") return undefined;
	const matches = voices.filter((voice) => voice.locale === language);
	const name = defaultVoices[language];
	return matches.find((voice) => voice.name === name || voice.name.startsWith(`${name} (`))?.name ?? matches[0]?.name;
}

function speechProcessName(pid: number): string {
	const args = ["-p", String(pid), "-o", "comm="];
	return basename(execFileSync("ps", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
}

export function stopBuddySpeech(
	stateDir: string,
	deps: { kill?: (pid: number) => void; processName?: (pid: number) => string | undefined } = {},
): boolean {
	const path = join(buddyDir(stateDir), "speaking.pid");
	try {
		const raw = readFileSync(path, "utf8").trim();
		rmSync(path, { force: true });
		const pid = Number(raw);
		if (!/^\d+$/.test(raw) || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
		const name = (deps.processName ?? speechProcessName)(pid);
		if (name !== "say" && name !== "afplay" && name !== "powershell.exe") return false;
		if (deps.kill) deps.kill(pid);
		else process.kill(pid, "SIGTERM");
		return true;
	} catch {
		return false;
	}
}

const SPEECH_TIMEOUT_MS = 10 * 60_000;

async function spawnSpeech(stateDir: string, command: string, args: readonly string[]): Promise<void> {
	const dir = buddyDir(stateDir);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "speaking.pid");
	stopBuddySpeech(stateDir);
	const result = runFile(command, [...args], { timeout: SPEECH_TIMEOUT_MS });
	const child = result.child;
	try {
		if (child.pid !== undefined) writeFileSync(path, String(child.pid), { mode: 0o600 });
		await result;
	} catch (error) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill();
			await result.catch(() => undefined);
		}
		throw error;
	} finally {
		// A replacement may already own the file when the stopped child exits.
		try {
			if (readFileSync(path, "utf8") === String(child.pid)) rmSync(path, { force: true });
		} catch {}
	}
}

export async function speakBuddyText(
	text: string,
	options: {
		readonly platform?: NodeJS.Platform;
		readonly stateDir?: string;
		readonly voiceId?: string;
		readonly ttsVoice?: string;
		readonly onWarning?: (message: string) => void;
		readonly fetchImpl?: typeof fetch;
		readonly runBinary?: (
			command: string,
			args: readonly string[],
		) => Promise<{ readonly stdout: string; readonly stderr: string }>;
	} = {},
): Promise<void> {
	const trimmed = text.trim();
	if (trimmed.length === 0) return;
	const platform = options.platform ?? process.platform;
	const play = async (command: string, args: readonly string[]) => {
		try {
			if (options.runBinary) await options.runBinary(command, args);
			else if (options.stateDir !== undefined) await spawnSpeech(options.stateDir, command, args);
			else await runFile(command, [...args], { timeout: SPEECH_TIMEOUT_MS });
		} catch (error) {
			if (!(error instanceof Error && "signal" in error && error.signal === "SIGTERM")) throw error;
			// execFile marks its own timeout kill, but not an external stopBuddySpeech signal.
			if ("killed" in error && error.killed === true) options.onWarning?.("Speech stopped after 10 minutes.");
		}
	};
	if (platform === "darwin" && options.stateDir !== undefined) {
		const elevenKey = getBuddyApiKey(options.stateDir, "elevenlabs");
		if (elevenKey !== undefined) {
			const voiceId = options.voiceId ?? "21m00Tcm4TlvDq8ikWAM";
			try {
				const res = await (options.fetchImpl ?? fetch)(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Accept: "audio/mpeg", "xi-api-key": elevenKey },
					body: JSON.stringify({ text: trimmed, model_id: "eleven_flash_v2_5" }),
				});
				if (res.ok) {
					const mp3Path = join(buddyDir(options.stateDir), "reply-tts.mp3");
					mkdirSync(dirname(mp3Path), { recursive: true });
					writeFileSync(mp3Path, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
					await play("/usr/bin/afplay", [mp3Path]);
					return;
				}
			} catch {}
		}
	}
	if (platform === "win32") {
		const script = windowsSpeakScript(trimmed, detectSpeechLanguage(trimmed));
		await play("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
		return;
	}
	if (platform === "darwin") {
		const language = detectSpeechLanguage(trimmed);
		const preferred = options.ttsVoice ?? (options.stateDir && readHudSettings(options.stateDir).buddyTtsVoice);
		let voices: readonly SayVoice[] = [];
		try {
			const list = options.runBinary ?? ((cmd, args) => runFile(cmd, [...args], { timeout: 5_000 }));
			voices = parseSayVoices((await list("/usr/bin/say", ["-v", "?"])).stdout);
		} catch {}
		const voice = pickSayVoice(language, voices, preferred);
		if (!voice && language !== "en-US") {
			options.onWarning?.(`No ${language} voice found; using the system default.`);
		}
		await play("/usr/bin/say", voice ? ["-v", voice, "--", trimmed] : ["--", trimmed]);
	}
}
