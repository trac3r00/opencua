import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { BUDDY_AGENTS, type BinaryFinder, findBinaryInPath, resolveBuddyAgent } from "./agents.js";
import { buddyDir } from "./assistant.js";
import { composeBuddySystemContext } from "./knowledge.js";

export type BuddyModelPreset = "neon" | "opus" | "custom";
export type BuddyEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type BuddyHarnessBackend = "omo" | "claude" | "codex" | "hermes" | "openclaw" | "grok" | "bop";

export interface BuddyHarnessConfig {
	readonly backend: BuddyHarnessBackend;
	readonly autoRoute?: boolean;
	readonly modelPreset: BuddyModelPreset;
	readonly customModel?: string;
	readonly effort: BuddyEffort;
	readonly customInstructions: string;
	readonly autoAttachScreen: boolean;
	readonly locale: string;
}

export interface BuddyPendingContext {
	readonly kind: "lasso" | "draw" | "screen";
	readonly imagePath: string;
	readonly capturedAt: string;
	readonly label?: string;
	readonly selection?: {
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	};
}

export interface BuddyCallout {
	readonly kind: "point" | "box" | "note" | "board";
	readonly x?: number;
	readonly y?: number;
	readonly width?: number;
	readonly height?: number;
	readonly label: string;
}

export interface BuddyHarnessRequest {
	readonly prompt: string;
	readonly attachmentPath?: string;
	readonly attachmentKind?: "lasso" | "draw" | "screen";
	readonly frontmostApp?: string;
	readonly frontmostBundleId?: string;
	readonly cursor?: { readonly x: number; readonly y: number };
	readonly contextFilePath?: string;
}

export interface BuddyHarnessInvocation {
	readonly backend: BuddyHarnessBackend;
	readonly command: string;
	readonly args: readonly string[];
	readonly resolvedModel: string;
	readonly effort: BuddyEffort;
	readonly systemPrompt: string;
	readonly prompt: string;
	readonly attachments: readonly string[];
}

const PREVIOUS_INSTRUCTIONS = [
	"You are OpenCUA Buddy — a calm, sharp desktop assistant right beside the user's cursor.",
	"Look at the user's screen or lassoed area first, then give a direct, practical answer in 1–3 short sentences.",
	"Skip filler and jargon. When a task takes steps, keep them short and easy to follow.",
].join("\n");

export const DEFAULT_BUDDY_INSTRUCTIONS = [
	"You are Buddy, my desktop companion. Understand my goal and what I’m looking at.",
	"Show me where to look, teach me when I ask, and act only when I ask you to.",
	"Keep simple answers short. Go deeper when needed. Never interrupt my work.",
].join("\n");

export const DEFAULT_BUDDY_HARNESS_CONFIG: BuddyHarnessConfig = {
	backend: "omo",
	modelPreset: "neon",
	effort: "low",
	customInstructions: DEFAULT_BUDDY_INSTRUCTIONS,
	autoAttachScreen: true,
	locale: "auto",
};

const HARNESS_FILE = "harness.json";
const PENDING_CONTEXT_FILE = "pending-context.json";
const VALID_PRESETS = new Set<BuddyModelPreset>(["neon", "opus", "custom"]);
const VALID_EFFORTS = new Set<BuddyEffort>(["low", "medium", "high", "xhigh", "max"]);
const VALID_BACKENDS = new Set<BuddyHarnessBackend>(["omo", "claude", "codex", "hermes", "openclaw", "grok", "bop"]);

export function buddyHarnessConfigPath(stateDir: string): string {
	return join(buddyDir(stateDir), HARNESS_FILE);
}

export function buddyPendingContextPath(stateDir: string): string {
	return join(buddyDir(stateDir), PENDING_CONTEXT_FILE);
}

export function readBuddyHarnessConfig(stateDir: string): BuddyHarnessConfig {
	let raw: Record<string, unknown> | undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddyHarnessConfigPath(stateDir), "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			raw = parsed as Record<string, unknown>;
		}
	} catch {
		return DEFAULT_BUDDY_HARNESS_CONFIG;
	}
	if (raw === undefined) return DEFAULT_BUDDY_HARNESS_CONFIG;
	const backend =
		typeof raw["backend"] === "string" && VALID_BACKENDS.has(raw["backend"] as BuddyHarnessBackend)
			? (raw["backend"] as BuddyHarnessBackend)
			: DEFAULT_BUDDY_HARNESS_CONFIG.backend;
	const modelPreset =
		typeof raw["modelPreset"] === "string" && VALID_PRESETS.has(raw["modelPreset"] as BuddyModelPreset)
			? (raw["modelPreset"] as BuddyModelPreset)
			: DEFAULT_BUDDY_HARNESS_CONFIG.modelPreset;
	const effort =
		typeof raw["effort"] === "string" && VALID_EFFORTS.has(raw["effort"] as BuddyEffort)
			? (raw["effort"] as BuddyEffort)
			: DEFAULT_BUDDY_HARNESS_CONFIG.effort;
	const customModel =
		typeof raw["customModel"] === "string" && raw["customModel"].trim().length > 0
			? raw["customModel"].trim()
			: undefined;
	const customInstructions =
		typeof raw["customInstructions"] === "string" &&
		raw["customInstructions"] !== PREVIOUS_INSTRUCTIONS &&
		raw["customInstructions"].trim().length > 0
			? raw["customInstructions"].trim()
			: DEFAULT_BUDDY_HARNESS_CONFIG.customInstructions;
	const autoAttachScreen =
		typeof raw["autoAttachScreen"] === "boolean"
			? raw["autoAttachScreen"]
			: DEFAULT_BUDDY_HARNESS_CONFIG.autoAttachScreen;
	const locale =
		typeof raw["locale"] === "string" && raw["locale"].trim().length > 0
			? raw["locale"].trim()
			: DEFAULT_BUDDY_HARNESS_CONFIG.locale;
	return {
		backend,
		...(raw["autoRoute"] === true ? { autoRoute: true } : {}),
		modelPreset,
		...(customModel === undefined ? {} : { customModel }),
		effort,
		customInstructions,
		autoAttachScreen,
		locale,
	};
}

export function writeBuddyHarnessConfig(stateDir: string, patch: Partial<BuddyHarnessConfig>): BuddyHarnessConfig {
	const current = readBuddyHarnessConfig(stateDir);
	if (patch.backend !== undefined && !VALID_BACKENDS.has(patch.backend)) {
		throw new Error(`unknown Buddy harness backend "${String(patch.backend)}"`);
	}
	if (patch.modelPreset !== undefined && !VALID_PRESETS.has(patch.modelPreset)) {
		throw new Error(`unknown Buddy model preset "${String(patch.modelPreset)}"; expected neon, opus, or custom`);
	}
	if (patch.effort !== undefined && !VALID_EFFORTS.has(patch.effort)) {
		throw new Error(`unknown Buddy effort "${String(patch.effort)}"; expected low, medium, high, xhigh, or max`);
	}
	const nextCustomModel =
		patch.customModel !== undefined
			? patch.customModel.trim().length > 0
				? patch.customModel.trim()
				: undefined
			: current.customModel;
	const merged: BuddyHarnessConfig = {
		backend: patch.backend ?? current.backend,
		...((patch.autoRoute ?? (patch.backend === undefined && current.autoRoute)) ? { autoRoute: true } : {}),
		modelPreset: patch.modelPreset ?? current.modelPreset,
		...(nextCustomModel === undefined ? {} : { customModel: nextCustomModel }),
		effort: patch.effort ?? current.effort,
		customInstructions:
			patch.customInstructions !== undefined && patch.customInstructions.trim().length > 0
				? patch.customInstructions.trim()
				: current.customInstructions,
		autoAttachScreen: patch.autoAttachScreen ?? current.autoAttachScreen,
		locale: patch.locale !== undefined && patch.locale.trim().length > 0 ? patch.locale.trim() : current.locale,
	};
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddyHarnessConfigPath(stateDir), `${JSON.stringify(merged, null, "\t")}\n`);
	return merged;
}

export function resetBuddyHarnessConfig(stateDir: string): BuddyHarnessConfig {
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddyHarnessConfigPath(stateDir), `${JSON.stringify(DEFAULT_BUDDY_HARNESS_CONFIG, null, "\t")}\n`);
	return DEFAULT_BUDDY_HARNESS_CONFIG;
}

export function readPendingBuddyContext(stateDir: string): BuddyPendingContext | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddyPendingContextPath(stateDir), "utf8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const rec = parsed as Record<string, unknown>;
		if (typeof rec["imagePath"] !== "string" || rec["imagePath"].length === 0) return null;
		const kind = rec["kind"];
		if (kind !== "lasso" && kind !== "draw" && kind !== "screen") return null;
		return parsed as BuddyPendingContext;
	} catch {
		return null;
	}
}

export function writePendingBuddyContext(stateDir: string, context: BuddyPendingContext): BuddyPendingContext {
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddyPendingContextPath(stateDir), `${JSON.stringify(context, null, "\t")}\n`);
	return context;
}

export function clearPendingBuddyContext(stateDir: string): boolean {
	try {
		unlinkSync(buddyPendingContextPath(stateDir));
		return true;
	} catch {
		return false;
	}
}

export function resolveBuddyModelId(config: BuddyHarnessConfig): string {
	if (config.modelPreset === "custom" && config.customModel !== undefined && config.customModel.length > 0) {
		return config.customModel;
	}
	if (config.backend === "claude") {
		return config.modelPreset === "opus" ? "opus" : "sonnet";
	}
	if (config.backend === "omo") {
		return config.modelPreset === "opus" ? "claude-opus-4-6" : "gemini-4-neon";
	}
	return "";
}

export function parseBuddyCallouts(text: string): readonly BuddyCallout[] {
	const results: BuddyCallout[] = [];
	const pointRe = /\[POINT\s+([0-9.]+)\s*,\s*([0-9.]+)(?:\s+([^\]]+))?\]/gi;
	for (const match of text.matchAll(pointRe)) {
		const x = Number(match[1]);
		const y = Number(match[2]);
		if (Number.isFinite(x) && Number.isFinite(y)) {
			results.push({ kind: "point", x, y, label: (match[3] ?? "").trim() });
		}
	}
	const boxRe = /\[BOX\s+([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s+([^\]]+))?\]/gi;
	for (const match of text.matchAll(boxRe)) {
		const x = Number(match[1]);
		const y = Number(match[2]);
		const width = Number(match[3]);
		const height = Number(match[4]);
		if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height)) {
			results.push({ kind: "box", x, y, width, height, label: (match[5] ?? "").trim() });
		}
	}
	const noteRe = /\[NOTE\s+([0-9.]+)\s*,\s*([0-9.]+)\s+([^\]]+)\]/gi;
	for (const match of text.matchAll(noteRe)) {
		const x = Number(match[1]);
		const y = Number(match[2]);
		const label = (match[3] ?? "").trim();
		if (Number.isFinite(x) && Number.isFinite(y) && label.length > 0) {
			results.push({ kind: "note", x, y, label });
		}
	}
	const boardRe = /\[BOARD\s+([^\]]+)\]/i;
	const boardMatch = text.match(boardRe);
	if (boardMatch?.[1] !== undefined && boardMatch[1].trim().length > 0) {
		results.push({ kind: "board", label: boardMatch[1].trim() });
	}
	return results;
}

export function buildBuddyHarnessInvocation(
	config: BuddyHarnessConfig,
	request: BuddyHarnessRequest,
	options: {
		readonly stateDir?: string;
		readonly findBinary?: BinaryFinder;
		readonly binaryOverride?: string;
	} = {},
): BuddyHarnessInvocation {
	const trimmedPrompt = request.prompt.trim();
	if (trimmedPrompt.length === 0) {
		throw new Error("prompt must not be empty");
	}
	const spec = resolveBuddyAgent(config.backend) ?? BUDDY_AGENTS[0];
	if (spec === undefined) {
		throw new Error(`unknown Buddy harness backend "${config.backend}"`);
	}
	const finder = options.findBinary ?? findBinaryInPath;
	let resolvedBinary: string | undefined;
	for (const bin of spec.binaries) {
		const found = finder(bin);
		if (found !== null) {
			resolvedBinary = found;
			break;
		}
	}
	const command = options.binaryOverride ?? resolvedBinary ?? spec.binaries[0] ?? config.backend;
	const resolvedModel = resolveBuddyModelId(config);

	const extraContext =
		options.stateDir !== undefined ? composeBuddySystemContext(options.stateDir, request.frontmostBundleId) : "";
	const langGuidance =
		config.locale.length > 0 && config.locale.toLowerCase() !== "auto"
			? `Always reply in language/locale ${config.locale} unless the user explicitly asks for another language.`
			: "";
	const guidance = /walk me through|step by step|단계별|하나씩 알려/i.test(trimmedPrompt)
		? "Teach one step at a time. Check the current state before advancing."
		: "Answer directly. Never claim an action succeeded without observing the result.";
	const systemParts = [config.customInstructions, guidance, langGuidance, extraContext].filter((p) => p.length > 0);
	const systemPrompt = systemParts.join("\n\n");

	const attachments: string[] = [];
	if (request.attachmentPath !== undefined && request.attachmentPath.trim().length > 0) {
		attachments.push(request.attachmentPath.trim());
	}
	if (request.contextFilePath !== undefined && request.contextFilePath.trim().length > 0) {
		attachments.push(request.contextFilePath.trim());
	}

	const contextLines: string[] = [];
	if (request.frontmostApp !== undefined && request.frontmostApp.length > 0) {
		contextLines.push(`frontmost_app=${request.frontmostApp}`);
	}
	if (request.cursor !== undefined) {
		contextLines.push(`cursor=(${Math.round(request.cursor.x)},${Math.round(request.cursor.y)})`);
	}
	if (request.attachmentPath !== undefined && request.attachmentPath.length > 0) {
		contextLines.push(`${request.attachmentKind ?? "screen"}_image=${request.attachmentPath}`);
	}
	if (request.contextFilePath !== undefined && request.contextFilePath.length > 0) {
		contextLines.push(`context_file=${request.contextFilePath}`);
	}
	const fullPrompt =
		contextLines.length > 0
			? `${trimmedPrompt}\n\n[OpenCUA Buddy Context: ${contextLines.join(", ")}]`
			: trimmedPrompt;

	let args: string[];
	switch (config.backend) {
		case "omo": {
			const atRefs = attachments.filter((p) => existsSync(p)).map((p) => `@${p}`);
			args = [
				"--no-tools",
				"--no-skills",
				"--no-extensions",
				"--no-context-files",
				"--no-prompt-templates",
				"--no-themes",
				"--no-session",
				...(resolvedModel.length > 0 ? ["--model", resolvedModel] : []),
				"--thinking",
				config.effort,
				"--append-system-prompt",
				systemPrompt,
				"-p",
				"--",
				...atRefs,
				fullPrompt,
			];
			break;
		}
		case "claude": {
			const claudeEffort = config.effort === "xhigh" ? "high" : config.effort;
			const addDirs = [...new Set(attachments.map((p) => dirname(p)))];
			args = [
				...(resolvedModel.length > 0 ? ["--model", resolvedModel] : []),
				"--effort",
				claudeEffort,
				"--append-system-prompt",
				systemPrompt,
				...addDirs.flatMap((d) => ["--add-dir", d]),
				"-p",
				fullPrompt,
			];
			break;
		}
		case "grok": {
			const grokEffort = config.effort === "xhigh" ? "high" : config.effort;
			args = [
				...(resolvedModel.length > 0 ? ["--model", resolvedModel] : []),
				"--effort",
				grokEffort,
				"--system-prompt",
				systemPrompt,
				"-p",
				fullPrompt,
			];
			break;
		}
		case "codex":
			args = ["exec", `${systemPrompt}\n\n${fullPrompt}`];
			break;
		case "hermes":
			args = ["-z", `${systemPrompt}\n\n${fullPrompt}`];
			break;
		case "openclaw":
			args = ["agent", "--message", `${systemPrompt}\n\n${fullPrompt}`];
			break;
		case "bop":
			args = ["enqueue", `${systemPrompt}\n\n${fullPrompt}`];
			break;
	}

	return {
		backend: config.backend,
		command,
		args,
		resolvedModel,
		effort: config.effort,
		systemPrompt,
		prompt: fullPrompt,
		attachments,
	};
}
