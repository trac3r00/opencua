import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type BuddyContextBundle,
	type BuddyDeps,
	type LassoSelection,
	buildBuddyRequest,
	lassoTriggerPath,
	lastLassoPath,
	parseLassoOutput,
} from "@opencua/core/buddy";
import { type ActivityFeed, buddyHudBinary, defaultActivityFeed, resolveStateDir } from "@opencua/core/light";
import type { Command } from "commander";

const run = promisify(execFile);
/** The person may take a while to drag; past this the lasso overlay is closed. */
const LASSO_TIMEOUT_MS = 5 * 60_000;
const CAPTURE_TIMEOUT_MS = 15_000;

export type BuddyReads = Pick<BuddyDeps, "captureRegion" | "recognizeText" | "readAxAtRegion">;

export interface BuddyCommandDeps {
	readonly isJsonOutput: () => boolean;
	readonly stateDir?: () => string;
	readonly feed?: () => ActivityFeed;
	/** Shows the lasso overlay and returns what it printed. */
	readonly runLasso?: () => Promise<string>;
	readonly reads?: () => Promise<BuddyReads>;
}

async function runLassoOverlay(): Promise<string> {
	const binary = buddyHudBinary();
	if (binary === undefined) throw new Error("buddy-hud is not built; run packages/core/native/build.sh");
	const { stdout } = await run(binary, ["--lasso"], { timeout: LASSO_TIMEOUT_MS, encoding: "utf8" });
	return stdout;
}

async function captureRegion(selection: LassoSelection): Promise<Uint8Array> {
	const scratch = mkdtempSync(join(tmpdir(), "opencua-lasso-"));
	try {
		const file = join(scratch, "region.png");
		const rect = [selection.x, selection.y, selection.width, selection.height].map(Math.round).join(",");
		await run("/usr/sbin/screencapture", ["-x", "-R", rect, "-t", "png", file], { timeout: CAPTURE_TIMEOUT_MS });
		return readFileSync(file);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

async function recognizeText(png: Uint8Array): Promise<string> {
	const { isVisionOcrAvailable, recognizeTextInImage } = await import("@opencua/core");
	if (!isVisionOcrAvailable()) return "";
	return recognizeTextInImage(Buffer.from(png))
		.map((observation) => observation.text)
		.join("\n");
}

async function readAxAtRegion(selection: LassoSelection): Promise<string> {
	const { readAxSummaryAtRegion } = await import("@opencua/core");
	return readAxSummaryAtRegion(selection);
}

async function platformReads(): Promise<BuddyReads> {
	return { captureRegion, recognizeText, readAxAtRegion };
}

function withoutImage(bundle: BuddyContextBundle): Omit<BuddyContextBundle, "imageBase64"> {
	const { imageBase64: _image, ...rest } = bundle;
	return rest;
}

function readJsonFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** `opencua buddy`: lasso a part of the screen and gather what is there for an agent to answer about. */
export function registerBuddyCommands(program: Command, deps: BuddyCommandDeps): void {
	const stateDir = deps.stateDir ?? (() => resolveStateDir());
	const emit = (value: unknown, text: string): void => {
		process.stdout.write(deps.isJsonOutput() ? `${JSON.stringify(value)}\n` : `${text}\n`);
	};
	const buddy = program.command("buddy").description("Buddy, the quick assistant for a part of the screen");

	buddy
		.command("lasso")
		.description("Drag a rectangle on screen; Buddy reads it (pixels, text) and saves the bundle")
		.option("--prompt <text>", "what to ask about the region")
		.action(async (options: { readonly prompt?: string }) => {
			const stdout = await (deps.runLasso ?? runLassoOverlay)();
			const selection = parseLassoOutput(stdout);
			if (selection === null) throw new Error(`the lasso overlay printed no selection: ${stdout.trim()}`);
			if (selection.cancelled === true) {
				emit({ cancelled: true }, "lasso cancelled");
				return;
			}
			const dir = stateDir();
			const reads = await (deps.reads ?? platformReads)();
			const feed = deps.feed?.() ?? defaultActivityFeed(dir);
			const bundle = await buildBuddyRequest(selection, { ...reads, stateDir: dir, feed }, options.prompt);
			const savedTo = lastLassoPath(dir);
			const { x, y, width, height } = selection;
			emit(
				{ ...withoutImage(bundle), savedTo },
				`lassoed ${width}×${height} at ${x},${y}; ${bundle.ocrText.length} characters of text; saved to ${savedTo}`,
			);
		});

	buddy
		.command("status")
		.description("Print the last lasso bundle and any selection made from the menu bar or pill")
		.action(() => {
			const dir = stateDir();
			const last = readJsonFile(lastLassoPath(dir));
			const { imageBase64: _image, ...lastLasso } =
				typeof last === "object" && last !== null ? Object.fromEntries(Object.entries(last)) : {};
			const trigger = readJsonFile(lassoTriggerPath(dir));
			const saved = Object.keys(lastLasso).length > 0;
			emit(
				{ lastLasso: saved ? lastLasso : null, trigger },
				saved ? `last lasso at ${String(lastLasso["capturedAt"])}` : "no lasso yet",
			);
		});
}
