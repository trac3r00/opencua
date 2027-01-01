import { statSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clipboardUseOfMenuPath, invokeMenu, readClipboard, setWindowFrame, writeClipboard } from "@opencua/core";
import type {
	GuardedComputerInterface,
	InputObservation,
	InvokeMenuOptions,
	InvokeMenuResult,
	MacOSHostComputer,
	Rect,
} from "@opencua/core";
import { z } from "zod/v4";
import { cleanupLedger, frameWriteGuard } from "./cleanup-ledger.js";
import { appOpenedWithMenu, opensFinderNameEditor, selectionCommandOfMenu } from "./finder-items.js";
import type { GuardedSession } from "./guarded-session.js";
import { clipboardNote } from "./mutation-actions.js";
import { type StepDispatch, type ToolResult, textResult } from "./tool-result.js";
import type { RunStep } from "./tool-schemas.js";

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false } as const;
const MUTATION_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true } as const;

const mutationBase = {
	app: z.string().min(1),
	observation_token: z.string().min(1),
	full_state: z.boolean().optional(),
};

const invokeMenuSchema = z.object({
	...mutationBase,
	path: z.array(z.string()).min(1).max(16),
	index: z.number().int().min(0).optional(),
});

const setWindowFrameSchema = z.object({
	...mutationBase,
	x: z.number().finite(),
	y: z.number().finite(),
	width: z.number().positive().finite(),
	height: z.number().positive().finite(),
});

const clipboardReadSchema = z.object({ include_image: z.boolean().optional() });
const clipboardWriteSchema = z
	.object({
		...mutationBase,
		text: z.string().optional(),
		image_path: z.string().optional(),
		file_path: z.string().optional(),
	})
	.refine(
		(input) => [input.text, input.image_path, input.file_path].filter((value) => value !== undefined).length === 1,
		{
			message: "provide exactly one of text, image_path, or file_path",
		},
	);

interface PowerComputerExtensions {
	changeWindowState?: MacOSHostComputer["changeWindowState"];
	invokeMenu?(pid: number, path: readonly string[], options?: InvokeMenuOptions): Promise<InvokeMenuResult>;
	setWindowFrame?(
		pid: number,
		windowId: number,
		frame: Rect,
	): Promise<{
		readonly requested: Rect;
		readonly applied: Rect | null;
		readonly verified: boolean;
		readonly attempts: number;
	}>;
	openUrl?(pid: number, url: string): Promise<{ readonly bundleId: string; readonly url: string }>;
	readClipboard?(options?: { readonly includeImage?: boolean }): ReturnType<typeof readClipboard>;
	writeClipboard?(input: Parameters<typeof writeClipboard>[0]): ReturnType<typeof writeClipboard>;
	/** The pasteboard's change count, which moves on every write to the clipboard. */
	clipboardChangeCount?(): number;
	/** The file a document window shows (its AXDocument), as a path; undefined for a window with no file. */
	documentFile?(pid: number, windowId: number): string | undefined;
}

/**
 * How often, and how far apart, the evidence of a command that lands after its press returns is looked at: the write a
 * save makes to its file, the pasteboard write of Finder's Copy (read live: after the press had answered).
 */
const SETTLE_POLLS = 10;
const SETTLE_POLL_MILLISECONDS = 30;

/** When a file was last written, in ms; undefined when it cannot be read (gone, or no file at all). */
function modifiedAt(file: string): number | undefined {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return undefined;
	}
}

/** Whether `landed` holds, waiting a little for a command the app finishes after it answered. */
async function settles(landed: () => boolean): Promise<boolean> {
	for (let poll = 0; poll < SETTLE_POLLS; poll += 1) {
		if (landed()) return true;
		await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MILLISECONDS));
	}
	return false;
}

/** Whether `file` was written after `before`. */
function writtenSince(file: string, before: number): boolean {
	const now = modifiedAt(file);
	return now !== undefined && now !== before;
}

type PowerComputer = GuardedComputerInterface & PowerComputerExtensions;

/**
 * Invoke a menu path; `index` picks one of several items sharing the last segment's title. `windowId` is the window
 * the command is for, whose document a Save writes.
 */
async function runMenu(
	computer: PowerComputer,
	pid: number,
	path: readonly string[],
	index: number | undefined,
	windowId: number,
): Promise<Awaited<ReturnType<typeof invokeMenu>> & Pick<StepDispatch, "clipboard" | "confirmed">> {
	const options = index === undefined ? undefined : { index };
	const use = clipboardUseOfMenuPath(path);
	// Copy and Cut change nothing a window's tree shows: the pasteboard's change count moving is their evidence.
	const before = use === "write" ? computer.clipboardChangeCount?.() : undefined;
	// Saving a document that has a file changes nothing a window shows either: its file being written is the evidence.
	const document = path.at(-1) === "Save" ? computer.documentFile?.(pid, windowId) : undefined;
	const savedBefore = document === undefined ? undefined : modifiedAt(document);
	const report = await (computer.invokeMenu?.(pid, path, options) ?? invokeMenu(pid, path, undefined, options));
	const changed =
		before !== undefined &&
		report.copied !== "other_window" &&
		(await settles(() => computer.clipboardChangeCount?.() !== before));
	const saved =
		document !== undefined && savedBefore !== undefined && (await settles(() => writtenSince(document, savedBefore)));
	// A copy is confirmed only by the clipboard holding what the bound window had selected: AppKit sends Copy to the
	// app's key window, which can be another agent's.
	const copied =
		report.copied === "other_window"
			? { clipboard: "not_from_bound_window" as const }
			: changed
				? { confirmed: "clipboard_change" as const }
				: {};
	return {
		...report,
		...clipboardNote(computer, use),
		...copied,
		...(saved ? { confirmed: "file_saved" as const } : {}),
	};
}

/** Dispatch the power-tool step types inside a run_steps batch; returns undefined for other types. */
export async function dispatchPowerStep(
	computer: GuardedComputerInterface,
	step: RunStep,
	targetPid: number,
	observation: InputObservation,
): Promise<StepDispatch | undefined> {
	const powerComputer: PowerComputer = computer;
	switch (step.type) {
		case "invoke_menu": {
			const report = await runMenu(powerComputer, targetPid, step.path, step.target_index, observation.windowId);
			return {
				route: "accessibility",
				delivery: "background",
				detail: report,
				...(report.clipboard === undefined ? {} : { clipboard: report.clipboard }),
				...(report.confirmed === undefined ? {} : { confirmed: report.confirmed }),
				...(report.shortcut === undefined ? {} : { shortcut: report.shortcut }),
			};
		}
		case "window_state": {
			if (!powerComputer.changeWindowState) throw new Error("window_state unavailable on this computer");
			const report = await powerComputer.changeWindowState(observation, step.action);
			return {
				route: "accessibility",
				delivery: "background",
				detail: report,
				...(report.verified
					? { confirmed: "window_state" as const, alreadySatisfied: !report.dispatched }
					: { unconfirmed: report.reason ?? "window state not confirmed; observe again before retrying" }),
			};
		}
		case "set_window_frame": {
			const requested = { x: step.x, y: step.y, width: step.width, height: step.height };
			const report = await setFrame(powerComputer, targetPid, observation, requested);
			return { route: "synthetic_events", delivery: "background", detail: report };
		}
		case "clipboard_write": {
			const writeInput = clipboardInput(step);
			const report = powerComputer.writeClipboard?.(writeInput) ?? writeClipboard(writeInput);
			return { route: "synthetic_events", delivery: "not_applicable", detail: report };
		}
		case "open_url": {
			if (powerComputer.openUrl === undefined) {
				throw new Error("this computer cannot open URLs in an app");
			}
			const report = await powerComputer.openUrl(targetPid, step.url);
			// Launch Services delivers the URL (neither an accessibility action nor synthetic input). It opens in the
			// background, but the app may still activate itself, so the desktop is not known to be untouched.
			return { route: "unknown", delivery: "unknown", detail: report };
		}
		default:
			return undefined;
	}
}

export function registerPowerTools(
	server: McpServer,
	session: GuardedSession,
	computer: GuardedComputerInterface,
): void {
	const powerComputer: PowerComputer = computer;

	server.registerTool(
		"invoke_menu",
		{
			description:
				"Invoke an exact menu path on the observed window, made main (app_only token: app commands). Missing, ambiguous (index picks), disabled or submenu hops fail closed.",
			inputSchema: invokeMenuSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			let report: Awaited<ReturnType<typeof runMenu>> | undefined;
			const selectionCommand = selectionCommandOfMenu(input.path);
			const opensIn = appOpenedWithMenu(input.path);
			const result = await session.mutate(
				input.observation_token,
				input.app,
				() => undefined,
				async (targetPid, observation) => {
					const ran = await runMenu(powerComputer, targetPid, input.path, input.index, observation.windowId);
					report = ran;
					return {
						route: "accessibility",
						delivery: "background",
						...(ran.clipboard === undefined ? {} : { clipboard: ran.clipboard }),
						...(ran.confirmed === undefined ? {} : { confirmed: ran.confirmed }),
						...(ran.shortcut === undefined ? {} : { shortcut: ran.shortcut }),
					} as const;
				},
				{
					fullState: input.full_state === true,
					appLevel: true,
					learn: { type: "invoke_menu", path: input.path },
					...(selectionCommand === undefined ? {} : { selectionCommand }),
					...(opensFinderNameEditor(input.path) ? { opensNameEditor: true } : {}),
					...(opensIn === undefined ? {} : { opensIn }),
				},
			);
			return menuResult(result, report, input.full_state === true);
		},
	);

	server.registerTool(
		"set_window_frame",
		{
			description:
				"While the person is away, move/resize the observed window without raising it. Verify within 2 points. Needs a one-use observation_token.",
			inputSchema: setWindowFrameSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			let report: Awaited<ReturnType<typeof setWindowFrame>> | undefined;
			const requested = { x: input.x, y: input.y, width: input.width, height: input.height };
			const result = await session.mutate(
				input.observation_token,
				input.app,
				() => undefined,
				async (targetPid, observation) => {
					report = await setFrame(powerComputer, targetPid, observation, requested);
					return { route: "synthetic_events", delivery: "background" } as const;
				},
				{ fullState: input.full_state === true },
			);
			return appendReport(result, "setWindowFrame", report);
		},
	);

	server.registerTool(
		"clipboard_read",
		{
			description:
				"Read clipboard types, plain text and file URLs; image bytes only with include_image. Clipboard data is sensitive.",
			inputSchema: clipboardReadSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) => {
			const options = { includeImage: input.include_image === true };
			return textResult(
				JSON.stringify(powerComputer.readClipboard?.(options) ?? readClipboard(undefined, options), null, 2),
			);
		},
	);

	server.registerTool(
		"clipboard_clear",
		{
			description:
				"Clear clipboard content with empty text; the text type remains. Needs the latest app token; returns fresh state. Does not paste.",
			inputSchema: z.object(mutationBase),
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			let report: ReturnType<typeof writeClipboard> | undefined;
			const result = await session.mutate(
				input.observation_token,
				input.app,
				() => undefined,
				async () => {
					const writeInput = { type: "text", text: "" } as const;
					report = powerComputer.writeClipboard?.(writeInput) ?? writeClipboard(writeInput);
					return { route: "synthetic_events", delivery: "not_applicable" } as const;
				},
				{ fullState: input.full_state === true },
			);
			return appendReport(result, "clipboardClear", report);
		},
	);

	server.registerTool(
		"clipboard_write",
		{
			description:
				"Replace clipboard with one plain-text value, image at an absolute existing path, or file URL at an absolute existing path. Requires a one-use observation_token; returns fresh app state.",
			inputSchema: clipboardWriteSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			let report: ReturnType<typeof writeClipboard> | undefined;
			const result = await session.mutate(
				input.observation_token,
				input.app,
				() => undefined,
				async () => {
					const writeInput = clipboardInput(input);
					report = powerComputer.writeClipboard?.(writeInput) ?? writeClipboard(writeInput);
					return { route: "synthetic_events", delivery: "not_applicable" } as const;
				},
				{
					fullState: input.full_state === true,
					learn: {
						type: "clipboard_write",
						text: input.text,
						image_path: input.image_path,
						file_path: input.file_path,
					},
				},
			);
			return appendReport(result, "clipboardWrite", report);
		},
	);
}

async function setFrame(
	computer: PowerComputer,
	pid: number,
	observation: InputObservation,
	requested: Rect,
): Promise<Awaited<ReturnType<typeof setWindowFrame>>> {
	const guard = frameWriteGuard(() =>
		cleanupLedger.noteFrameChange({ pid, windowId: observation.windowId, original: observation.windowBounds }),
	);
	if (computer.setWindowFrame) {
		guard();
		return computer.setWindowFrame(pid, observation.windowId, requested);
	}
	return setWindowFrame(pid, observation.windowId, requested, undefined, guard);
}

function clipboardInput(input: {
	readonly text?: string | undefined;
	readonly image_path?: string | undefined;
	readonly file_path?: string | undefined;
}): Parameters<typeof writeClipboard>[0] {
	if (input.text !== undefined) {
		return { type: "text", text: input.text };
	}
	if (input.image_path !== undefined) {
		return { type: "image", path: input.image_path };
	}
	if (input.file_path !== undefined) {
		return { type: "file-url", paths: [input.file_path] };
	}
	throw new Error("clipboard_write: provide exactly one clipboard value");
}

/** What an invoke_menu answer keeps when the command changed nothing: the action, the window news and the next token. */
const MENU_ACTION_KEYS: ReadonlySet<string> = new Set([
	"app",
	"clipboard",
	"pid",
	"windowId",
	"windowTitle",
	"windowless",
	"appOnly",
	"actionDispatched",
	"observationStatus",
	"paused",
	"needsExplicitObservation",
	"effect",
	"route",
	"delivery",
	"evidence",
	"escalation",
	"fallback",
	"windowEvents",
	"new_windows",
	"followed_window",
	"bound_window_closed",
	"raised_over_user",
	"user_away",
	"systemPrompts",
	"answeredLate",
	"axErrorOverruled",
	"timing_ms",
	"observation_token",
]);

/**
 * invoke_menu's answer as one object, the menu report inside it. A menu press usually matters only as done, so the
 * post-action state rides along only when it changed (or a window opened, closed or was followed) or full_state asked
 * for it. A refusal, which carries no report, is answered as is.
 */
function menuResult(result: ToolResult, report: unknown, fullState: boolean): ToolResult {
	const [first, ...rest] = result.content;
	if (report === undefined || first?.type !== "text") {
		return result;
	}
	const payload: Record<string, unknown> = JSON.parse(first.text);
	// A command confirmed by its own read-back (the pasteboard changed) left the window as it was: no state to show.
	const selfConfirmed = typeof report === "object" && report !== null && "confirmed" in report;
	const changed = payload["effect"] === "observed_change" || (payload["effect"] === "confirmed" && !selfConfirmed);
	const body =
		fullState || changed
			? payload
			: Object.fromEntries(Object.entries(payload).filter(([key]) => MENU_ACTION_KEYS.has(key)));
	return { ...result, content: [{ type: "text", text: JSON.stringify({ ...body, invokeMenu: report }) }, ...rest] };
}

function appendReport(result: ToolResult, key: string, report: unknown): ToolResult {
	if (report === undefined) {
		return result;
	}
	return {
		...result,
		content: [...result.content, { type: "text", text: JSON.stringify({ [key]: report }, null, 2) }],
	};
}
