import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getBuddyApiKey,
	hashApiKey,
	maskApiKey,
	readBuddyApiProviderStatus,
	removeBuddyApiKey,
	saveBuddyApiKey,
} from "./api-keys.js";
import {
	DEFAULT_BUDDY_HARNESS_CONFIG,
	buildBuddyHarnessInvocation,
	clearPendingBuddyContext,
	parseBuddyCallouts,
	readBuddyHarnessConfig,
	readPendingBuddyContext,
	resetBuddyHarnessConfig,
	resolveBuddyModelId,
	writeBuddyHarnessConfig,
	writePendingBuddyContext,
} from "./harness.js";
import { listenForVoice } from "./voice.js";

let stateDir = "";
afterEach(() => {
	if (stateDir !== "") rmSync(stateDir, { recursive: true, force: true });
	stateDir = "";
});

function freshDir(): string {
	stateDir = mkdtempSync(join(tmpdir(), "buddy-harness-"));
	return stateDir;
}

describe("Buddy Harness wrapper #given model, effort, and custom instructions", () => {
	it("keeps personal instructions while adapting guidance to the request", () => {
		const config = writeBuddyHarnessConfig(freshDir(), { customInstructions: "Use my terms." });
		const build = (prompt: string) =>
			buildBuddyHarnessInvocation(config, { prompt }, { findBinary: () => null }).systemPrompt;
		expect(build("하나씩 알려줘")).toContain("Teach one step");
		expect(build("walk me through this")).toContain("Use my terms.");
		expect(build("What is this?")).not.toContain("Teach one step");
		expect(build("What is this?")).toContain("observing the result");
	});

	it("#when defaults are read and updated #then neon, opus, custom models, effort, and instructions persist", () => {
		const dir = freshDir();
		expect(readBuddyHarnessConfig(dir)).toEqual(DEFAULT_BUDDY_HARNESS_CONFIG);
		expect(resolveBuddyModelId(DEFAULT_BUDDY_HARNESS_CONFIG)).toBe("gemini-4-neon");

		const opus = writeBuddyHarnessConfig(dir, {
			backend: "claude",
			modelPreset: "opus",
			effort: "max",
			customInstructions: "Always answer in Korean.",
		});
		expect(resolveBuddyModelId(opus)).toBe("opus");
		expect(readBuddyHarnessConfig(dir)).toMatchObject({
			backend: "claude",
			modelPreset: "opus",
			effort: "max",
			customInstructions: "Always answer in Korean.",
		});

		const custom = writeBuddyHarnessConfig(dir, {
			backend: "omo",
			modelPreset: "custom",
			customModel: "google/gemini-4-neon",
			effort: "xhigh",
		});
		expect(resolveBuddyModelId(custom)).toBe("google/gemini-4-neon");

		expect(resetBuddyHarnessConfig(dir)).toEqual(DEFAULT_BUDDY_HARNESS_CONFIG);
	});

	it("#when building invocations for omo and claude with attachments #then model, effort, system prompt, and image attachment are passed", () => {
		const dir = freshDir();
		const img = join(dir, "draw-capture.png");
		writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

		const omoCfg = writeBuddyHarnessConfig(dir, {
			backend: "omo",
			modelPreset: "neon",
			effort: "high",
			customInstructions: "Be brief and cite coordinates.",
		});
		const omoInv = buildBuddyHarnessInvocation(
			omoCfg,
			{ prompt: "What did I circle?", attachmentPath: img, attachmentKind: "draw" },
			{ stateDir: dir, findBinary: () => null },
		);
		expect(omoInv.command).toBe("omo");
		expect(omoInv.args).toContain("--no-tools");
		expect(omoInv.args).toContain("--no-skills");
		expect(omoInv.args).toContain("--model");
		expect(omoInv.args).toContain("gemini-4-neon");
		expect(omoInv.args).toContain("--thinking");
		expect(omoInv.args).toContain("high");
		expect(omoInv.args).toContain("--append-system-prompt");
		expect(omoInv.args).toContain(`@${img}`);

		const claudeNeonCfg = writeBuddyHarnessConfig(dir, {
			backend: "claude",
			modelPreset: "neon",
			effort: "low",
		});
		expect(resolveBuddyModelId(claudeNeonCfg)).toBe("sonnet");

		const grokNeonCfg = writeBuddyHarnessConfig(dir, {
			backend: "grok",
			modelPreset: "neon",
			effort: "low",
		});
		expect(resolveBuddyModelId(grokNeonCfg)).toBe("");
		const grokInv = buildBuddyHarnessInvocation(
			grokNeonCfg,
			{ prompt: "Quick check" },
			{ stateDir: dir, findBinary: () => null },
		);
		expect(grokInv.args).not.toContain("--model");

		const claudeCfg = writeBuddyHarnessConfig(dir, {
			backend: "claude",
			modelPreset: "opus",
			effort: "max",
			customInstructions: "Use Opus carefully.",
		});
		const claudeInv = buildBuddyHarnessInvocation(
			claudeCfg,
			{ prompt: "Explain this lasso", attachmentPath: img, attachmentKind: "lasso" },
			{ stateDir: dir, findBinary: () => null },
		);
		expect(claudeInv.command).toBe("claude");
		expect(claudeInv.args).toContain("--model");
		expect(claudeInv.args).toContain("opus");
		expect(claudeInv.args).toContain("--effort");
		expect(claudeInv.args).toContain("max");
		expect(claudeInv.args).toContain("--add-dir");
		expect(claudeInv.args).toContain(dir);
	});

	it("#when pending context and callouts are saved and parsed #then lasso/draw context round-trips and callouts extract cleanly", () => {
		const dir = freshDir();
		const pending = writePendingBuddyContext(dir, {
			kind: "draw",
			imagePath: "/tmp/draw-capture.png",
			capturedAt: "2026-12-10T00:00:00.000Z",
			label: "Annotated screen",
		});
		expect(readPendingBuddyContext(dir)).toEqual(pending);
		expect(clearPendingBuddyContext(dir)).toBe(true);
		expect(readPendingBuddyContext(dir)).toBeNull();

		const callouts = parseBuddyCallouts(
			"Click [POINT 120,240 Save Button] and check [BOX 10,20,300,80 Toolbar] [NOTE 50,60 Check syntax] [BOARD Steps | Open | Save].",
		);
		expect(callouts).toEqual([
			{ kind: "point", x: 120, y: 240, label: "Save Button" },
			{ kind: "box", x: 10, y: 20, width: 300, height: 80, label: "Toolbar" },
			{ kind: "note", x: 50, y: 60, label: "Check syntax" },
			{ kind: "board", label: "Steps | Open | Save" },
		]);
	});

	it("#when saving Gemini and ElevenLabs API keys #then metadata masks and hashes them without leaking raw keys and supports STT", async () => {
		const dir = freshDir();
		const secret = "sk_test_elevenlabs_secret_9876543210";
		expect(maskApiKey(secret)).toBe("sk_t••••••3210");
		expect(hashApiKey(secret)).toMatch(/^sha256:[0-9a-f]{12}$/);

		const saved = saveBuddyApiKey(dir, "elevenlabs", secret, { connected: true });
		expect(saved.connected).toBe(true);
		expect(saved.maskedKey).toBe("sk_t••••••3210");
		expect(getBuddyApiKey(dir, "elevenlabs")).toBe(secret);
		const providersText = readFileSync(join(dir, "buddy", "api-providers.json"), "utf8");
		expect(providersText).not.toContain(secret);

		const wav = join(dir, "clip.wav");
		writeFileSync(wav, Buffer.from("RIFF0000WAVE"));
		const result = await listenForVoice({
			provider: "elevenlabs",
			locale: "ko-KR",
			audioFilePath: wav,
			stateDir: dir,
			fetchImpl: (async (_url, init) => {
				const headers = init?.headers as Record<string, string>;
				expect(headers["xi-api-key"]).toBe(secret);
				return new Response(JSON.stringify({ text: "안녕하세요" }), { status: 200 });
			}) as typeof fetch,
		});
		expect(result.text).toBe("안녕하세요");

		const replaced = saveBuddyApiKey(dir, "elevenlabs", "sk_new_elevenlabs_key_11112222", { connected: true });
		expect(replaced.keyHash).not.toBe(saved.keyHash);
		removeBuddyApiKey(dir, "elevenlabs");
		expect(readBuddyApiProviderStatus(dir, "elevenlabs").connected).toBe(false);
	});

	it("#when frontmost app has OpenCUA learned knowledge and explicit locale #then Buddy system prompt merges both", () => {
		const dir = freshDir();
		mkdirSync(join(dir, "knowledge"), { recursive: true });
		writeFileSync(
			join(dir, "knowledge", "com.apple.reminders.json"),
			JSON.stringify({
				schema: 1,
				bundleId: "com.apple.reminders",
				app: "Reminders",
				updatedAt: 1,
				windows: {},
				controls: {
					k1: {
						role: "AXButton",
						label: "Add Reminder",
						in: "document",
						path: "Toolbar",
						at: [0.8, 0],
						actions: ["AXPress"],
						seen: 1,
						lastSeen: 1,
						uses: 1,
						misses: 0,
						effects: {},
					},
				},
				menus: {},
				routes: [],
			}),
		);
		const cfg = writeBuddyHarnessConfig(dir, { backend: "omo", locale: "ko-KR" });
		const inv = buildBuddyHarnessInvocation(
			cfg,
			{ prompt: "Add a task", frontmostApp: "Reminders", frontmostBundleId: "com.apple.reminders" },
			{ stateDir: dir, findBinary: () => null },
		);
		expect(inv.systemPrompt).toContain("OpenCUA Learned UI for Reminders");
		expect(inv.systemPrompt).toContain("Add Reminder (AXButton)");
		expect(inv.systemPrompt).toContain("ko-KR");
	});
});
