import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type ActivityFeed, defaultActivityFeed } from "../platform/activity-feed.js";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { resolveStateDir } from "../platform/stop-switch.js";

// Buddy's quick assistant: the person lassoes a part of the screen (`buddy-hud --lasso`), and Buddy gathers what is
// there (pixels, recognized text, the accessibility elements under it) into one bundle an agent can answer about.

/** A rectangle the person dragged, in global screen points with a top-left origin. */
export interface LassoSelection {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	/** The CGDirectDisplayID of the display it was drawn on. */
	readonly displayId?: number;
	/** The person pressed Escape instead of dragging. */
	readonly cancelled?: boolean;
}

export interface BuddyContextBundle {
	readonly selection: LassoSelection;
	/** ISO 8601. */
	readonly capturedAt: string;
	/** The region as a PNG. */
	readonly imageBase64?: string;
	readonly ocrText: string;
	readonly axSummary: string;
	readonly prompt?: string;
	readonly harness?: string;
}

/** The platform reads Buddy makes; each one left out contributes nothing to the bundle. */
export interface BuddyDeps {
	readonly captureRegion?: (selection: LassoSelection) => Promise<Uint8Array>;
	readonly recognizeText?: (png: Uint8Array) => Promise<string>;
	readonly readAxAtRegion?: (selection: LassoSelection) => Promise<string>;
	readonly stateDir?: string;
	readonly feed?: ActivityFeed;
	/** The harness Buddy answers for, recorded in the bundle. */
	readonly harness?: string;
	readonly now?: () => Date;
}

export class LassoCancelledError extends Error {
	constructor() {
		super("the lasso selection was cancelled");
		this.name = "LassoCancelledError";
	}
}

const BUDDY_SOURCE = "buddy-lasso";
const BUDDY_AGENT = "Buddy";
const LAST_LASSO_FILE = "last-lasso.json";
const LASSO_TRIGGER_FILE = "lasso-trigger.json";

export function buddyDir(stateDir: string): string {
	return join(stateDir, "buddy");
}

export function lastLassoPath(stateDir: string): string {
	return join(buddyDir(stateDir), LAST_LASSO_FILE);
}

/** Where the menu bar item and the pill's lasso button record a selection the person made from them. */
export function lassoTriggerPath(stateDir: string): string {
	return join(buddyDir(stateDir), LASSO_TRIGGER_FILE);
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parseSelection(value: unknown): LassoSelection | null {
	if (typeof value !== "object" || value === null) return null;
	const fields = Object.fromEntries(Object.entries(value));
	if (fields["cancelled"] === true) return { x: 0, y: 0, width: 0, height: 0, cancelled: true };
	const { x, y, width, height, displayId } = fields;
	if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) return null;
	return { x, y, width, height, ...(finite(displayId) && Number.isInteger(displayId) ? { displayId } : {}) };
}

/** The selection `buddy-hud --lasso` printed: its last JSON line, or null when it printed none. */
export function parseLassoOutput(stdout: string): LassoSelection | null {
	const lines = stdout.split("\n").map((line) => line.trim());
	for (const line of lines.reverse()) {
		if (!line.startsWith("{")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error: unknown) {
			if (error instanceof SyntaxError) continue;
			throw error;
		}
		const selection = parseSelection(parsed);
		if (selection !== null) return selection;
	}
	return null;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Gathers the lassoed region into a bundle, saves it as `<stateDir>/buddy/last-lasso.json`, and shows Buddy on the
 * status pill while it works.
 */
export async function buildBuddyRequest(
	selection: LassoSelection,
	deps: BuddyDeps,
	prompt?: string,
): Promise<BuddyContextBundle> {
	if (selection.cancelled === true) throw new LassoCancelledError();
	const stateDir = deps.stateDir ?? resolveStateDir();
	const feed = deps.feed ?? defaultActivityFeed(stateDir);
	const size = `${Math.round(selection.width)}×${Math.round(selection.height)}`;
	feed.write({
		source: BUDDY_SOURCE,
		agent: BUDDY_AGENT,
		state: "thinking",
		text: `reading a ${size} region`,
		ttl: 60,
	});
	try {
		const [png, axSummary] = await Promise.all([deps.captureRegion?.(selection), deps.readAxAtRegion?.(selection)]);
		const ocrText = png === undefined || deps.recognizeText === undefined ? "" : await deps.recognizeText(png);
		const bundle: BuddyContextBundle = {
			selection,
			capturedAt: (deps.now?.() ?? new Date()).toISOString(),
			...(png === undefined ? {} : { imageBase64: Buffer.from(png).toString("base64") }),
			ocrText,
			axSummary: axSummary ?? "",
			...(prompt === undefined || prompt.length === 0 ? {} : { prompt }),
			...(deps.harness === undefined ? {} : { harness: deps.harness }),
		};
		mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
		writeFileAtomic(lastLassoPath(stateDir), `${JSON.stringify(bundle)}\n`);
		feed.write({ source: BUDDY_SOURCE, agent: BUDDY_AGENT, state: "done", text: `read a ${size} region`, ttl: 4 });
		return bundle;
	} catch (error: unknown) {
		const text = `could not read the region: ${describeError(error)}`;
		feed.write({ source: BUDDY_SOURCE, agent: BUDDY_AGENT, state: "error", text, ttl: 8 });
		throw error;
	}
}
