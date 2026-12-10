import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The files the person's controls live in, shared by the CLI, the activity feed, the menu bar item
// (cursor-overlay --status-only) and the bottom pill (buddy-hud), which read and write the same JSON:
//   <stateDir>/config.json        person's HUD settings (other keys in the file are kept)
//   <stateDir>/hud/control.json   who has control: the agents, nobody (paused), or the person (takeover)
// The machine-wide stop switch (<stateDir>/stop.json, stop-switch.ts) is what agents obey; control.json only says
// which kind of stop it is, so a stop made elsewhere (the chord, `opencua stop`) still reads as paused.

export interface HudSettings {
	/** The person hid the bottom pill; it is not drawn or respawned until shown again. */
	readonly hudHidden: boolean;
	/** The menu bar item names the harness in control next to its icon. */
	readonly showHarnessInMenubar: boolean;
	readonly buddyShortcut?: string;
}

export type ControlMode = "agent" | "paused" | "user-takeover";

export interface ControlState {
	readonly mode: ControlMode;
	readonly activeHarness?: string;
	/** ISO 8601. */
	readonly updatedAt: string;
	readonly reason?: string;
}

export type HarnessId = "claude" | "codex" | "omo" | "bop" | "hermes" | "custom";

export interface Harness {
	readonly id: HarnessId;
	readonly displayName: string;
	/** A monogram of at most three characters for tight spots. */
	readonly badge: string;
}

const CONFIG_FILE = "config.json";
const CONTROL_FILE = "control.json";
const DEFAULT_SETTINGS: HudSettings = { hudHidden: false, showHarnessInMenubar: true };
const CONTROL_MODES: readonly ControlMode[] = ["agent", "paused", "user-takeover"];
const MAX_CUSTOM_NAME = 24;

export function activityFeedDir(stateDir: string): string {
	return join(stateDir, "hud");
}

export function writeFileAtomic(path: string, text: string): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, text, { mode: 0o600 });
	renameSync(temporary, path);
}

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object in a file; undefined when it is missing, and an error when it holds something else. */
function readJsonObject(path: string): JsonObject | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const parsed: unknown = JSON.parse(raw);
	if (!isObject(parsed)) throw new Error(`${path} does not hold a JSON object`);
	return parsed;
}

function readOrUndefined(path: string): JsonObject | undefined {
	try {
		return readJsonObject(path);
	} catch {
		return undefined;
	}
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileAtomic(path, `${JSON.stringify(value, null, "\t")}\n`);
}

function parseSettings(raw: JsonObject | undefined): HudSettings {
	if (raw === undefined) return DEFAULT_SETTINGS;
	const hudHidden = raw["hudHidden"];
	const showHarness = raw["showHarnessInMenubar"];
	const shortcut = raw["buddyShortcut"];
	return {
		hudHidden: typeof hudHidden === "boolean" ? hudHidden : DEFAULT_SETTINGS.hudHidden,
		showHarnessInMenubar: typeof showHarness === "boolean" ? showHarness : DEFAULT_SETTINGS.showHarnessInMenubar,
		...(typeof shortcut === "string" && shortcut.length > 0 ? { buddyShortcut: shortcut } : {}),
	};
}

/** The person's HUD settings; a missing or unreadable config.json gives the defaults. */
export function readHudSettings(stateDir: string): HudSettings {
	return parseSettings(readOrUndefined(join(stateDir, CONFIG_FILE)));
}

/**
 * Merges `patch` into config.json and returns the settings it now holds. Keys this module does not know are kept;
 * a config.json that is not a JSON object is refused rather than overwritten.
 */
export function writeHudSettings(stateDir: string, patch: Partial<HudSettings>): HudSettings {
	const path = join(stateDir, CONFIG_FILE);
	const merged = { ...readJsonObject(path), ...patch };
	writeJson(path, merged);
	return parseSettings(merged);
}

function controlPath(stateDir: string): string {
	return join(activityFeedDir(stateDir), CONTROL_FILE);
}

function isControlMode(value: unknown): value is ControlMode {
	return CONTROL_MODES.some((mode) => mode === value);
}

/** The recorded control state; none recorded, or an unreadable file, means the agents have control. */
export function readControlState(stateDir: string): ControlState {
	const raw = readOrUndefined(controlPath(stateDir));
	const mode = raw?.["mode"];
	const updatedAt = raw?.["updatedAt"];
	if (raw === undefined || !isControlMode(mode) || typeof updatedAt !== "string") {
		return { mode: "agent", updatedAt: new Date(0).toISOString() };
	}
	const activeHarness = raw["activeHarness"];
	const reason = raw["reason"];
	return {
		mode,
		updatedAt,
		...(typeof activeHarness === "string" ? { activeHarness } : {}),
		...(typeof reason === "string" ? { reason } : {}),
	};
}

export function writeControlState(stateDir: string, state: ControlState): ControlState {
	writeJson(controlPath(stateDir), state);
	return state;
}

/**
 * Who has control, given the recorded state and whether the stop switch is engaged. The stop switch decides
 * whether agents may act; the recorded mode only tells a takeover apart from a pause.
 */
export function resolveControlMode(state: ControlState, stopped: boolean): ControlMode {
	if (!stopped) return "agent";
	return state.mode === "user-takeover" ? "user-takeover" : "paused";
}

const KNOWN_HARNESSES: readonly { readonly harness: Harness; readonly matches: (words: string) => boolean }[] = [
	{ harness: { id: "claude", displayName: "Claude", badge: "CL" }, matches: (words) => /\bclaude\b/.test(words) },
	{ harness: { id: "codex", displayName: "Codex", badge: "CX" }, matches: (words) => /\bcodex\b/.test(words) },
	{
		harness: { id: "omo", displayName: "OmO", badge: "OmO" },
		matches: (words) => /\bomo\b/.test(words) || /\boh ?my ?open ?code\b/.test(words),
	},
	{ harness: { id: "bop", displayName: "Bop", badge: "BOP" }, matches: (words) => /\bbop\b/.test(words) },
	{ harness: { id: "hermes", displayName: "Hermes", badge: "HM" }, matches: (words) => /\bhermes\b/.test(words) },
];

/**
 * The harness an agent name belongs to: "Claude Code", "claude-code" and "agent-claude" are Claude; "OmO" and
 * "oh-my-opencode" are OmO. Any other name is a custom harness shown under its own (trimmed) name.
 */
export function detectHarnessName(rawAgent: string): Harness {
	const name = rawAgent.replace(/\s+/g, " ").trim();
	const words = name
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
	const known = KNOWN_HARNESSES.find((candidate) => candidate.matches(words));
	if (known !== undefined) return known.harness;
	const displayName = name.length === 0 ? "Agent" : [...name].slice(0, MAX_CUSTOM_NAME).join("");
	const initials = displayName
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word.length > 0)
		.map((word) => [...word][0] ?? "")
		.join("");
	return { id: "custom", displayName, badge: [...(initials || displayName)].slice(0, 3).join("").toUpperCase() };
}
