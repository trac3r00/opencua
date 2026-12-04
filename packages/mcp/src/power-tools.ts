import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clipboardUseOfMenuPath, invokeMenu, readClipboard, setWindowFrame, writeClipboard } from "@opencua/core";
import type { GuardedComputerInterface, InputObservation, InvokeMenuOptions, Rect } from "@opencua/core";
import { z } from "zod/v4";
import { cleanupLedger } from "./cleanup-ledger.js";
import { selectionCommandOfMenu } from "./finder-items.js";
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

const clipboardReadSchema = z.object({});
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
	invokeMenu?(
		pid: number,
		path: readonly string[],
		options?: InvokeMenuOptions,
	): Promise<{ readonly resolvedPath: readonly string[]; readonly action: string }>;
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
	readClipboard?(): ReturnType<typeof readClipboard>;
	writeClipboard?(input: Parameters<typeof writeClipboard>[0]): ReturnType<typeof writeClipboard>;
}

type PowerComputer = GuardedComputerInterface & PowerComputerExtensions;

/** Invoke a menu path; `index` picks one of several items sharing the last segment's title. */
async function runMenu(
	computer: PowerComputer,
	pid: number,
	path: readonly string[],
	index: number | undefined,
): Promise<Awaited<ReturnType<typeof invokeMenu>> & Pick<StepDispatch, "clipboard">> {
	const options = index === undefined ? undefined : { index };
	const report = await (computer.invokeMenu?.(pid, path, options) ?? invokeMenu(pid, path, undefined, options));
	return { ...report, ...clipboardNote(computer, clipboardUseOfMenuPath(path)) };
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
			const report = await runMenu(powerComputer, targetPid, step.path, step.target_index);
			return {
				route: "accessibility",
				delivery: "background",
				detail: report,
				...(report.clipboard === undefined ? {} : { clipboard: report.clipboard }),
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
			const result = await session.mutate(
				input.observation_token,
				input.app,
				() => undefined,
				async (targetPid) => {
					const ran = await runMenu(powerComputer, targetPid, input.path, input.index);
					report = ran;
					return {
						route: "accessibility",
						delivery: "background",
						...(ran.clipboard === undefined ? {} : { clipboard: ran.clipboard }),
					} as const;
				},
				{
					fullState: input.full_state === true,
					appLevel: true,
					...(selectionCommand === undefined ? {} : { selectionCommand }),
				},
			);
			return menuResult(result, report, input.full_state === true);
		},
	);

	server.registerTool(
		"set_window_frame",
		{
			description:
				"Set an observed top-level window's desktop geometry and verify through WindowServer within 2 points. Requires a one-use observation_token. The window moves without being raised or activated.",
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
				"Read available clipboard types and plain text, image, or file URL content. Clipboard data is sensitive.",
			inputSchema: clipboardReadSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async () => textResult(JSON.stringify(powerComputer.readClipboard?.() ?? readClipboard(), null, 2)),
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
				{ fullState: input.full_state === true },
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
	cleanupLedger.noteFrameChange({ pid, windowId: observation.windowId, original: observation.windowBounds });
	return await (computer.setWindowFrame?.(pid, observation.windowId, requested) ??
		setWindowFrame(pid, observation.windowId, requested));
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
	"pid",
	"windowId",
	"windowTitle",
	"windowless",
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
	const changed = payload["effect"] === "observed_change" || payload["effect"] === "confirmed";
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
