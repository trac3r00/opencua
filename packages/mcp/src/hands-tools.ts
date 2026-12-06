import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { GuardedComputerInterface } from "@opencua/core";
import type {
	GuardedSession,
	RunControl,
	RunHandsChunk,
	RunHandsVisionOptions,
	VerifyRequest,
} from "./guarded-session.js";
import { createRunStepDriver, expectFromInput } from "./step-actions.js";
import {
	type HandsSpecInput,
	type RunStep,
	parseRunSteps,
	runHandsSchema,
	verifyExpectSchema,
} from "./tool-schemas.js";

const KEYBOARD_STEP_TYPES = new Set<RunStep["type"]>(["type_text", "press_keys"]);
const POINTER_STEP_TYPES = new Set<RunStep["type"]>(["click", "drag", "scroll"]);

function visionOptions(vision: NonNullable<HandsSpecInput["vision"]>): RunHandsVisionOptions {
	return {
		...(vision.include_screenshot === undefined ? {} : { includeScreenshot: vision.include_screenshot }),
		...(vision.settle_ms === undefined ? {} : { settleMs: vision.settle_ms }),
		...(vision.max_elements === undefined ? {} : { maxElements: vision.max_elements }),
	};
}

function laneSteps(
	input: readonly unknown[] | undefined,
	tool: string,
	lane: string,
	allowed: ReadonlySet<RunStep["type"]>,
): RunStep[] {
	if (input === undefined) {
		return [];
	}
	const steps = parseRunSteps(input, tool, lane);
	for (const [index, step] of steps.entries()) {
		if (!allowed.has(step.type)) {
			throw new McpError(
				ErrorCode.InvalidParams,
				`Input validation error: ${lane}[${index}] (${step.type}) is not allowed in the ${lane} lane; allowed: ${[...allowed].join(", ")}`,
			);
		}
		if (
			("target" in step && step.target !== undefined) ||
			("control" in step && step.control !== undefined) ||
			("find" in step && step.find !== undefined) ||
			(step.type === "click" && step.element_index === undefined && (step.x === undefined || step.y === undefined))
		) {
			throw new McpError(
				ErrorCode.InvalidParams,
				`Input validation error: ${lane}[${index}] (${step.type}) needs an explicit element_index or x/y from the current observation; run_hands does not resolve described targets`,
			);
		}
	}
	return steps;
}

function invalidHands(message: string): McpError {
	return new McpError(ErrorCode.InvalidParams, `Input validation error: ${message}`);
}

function chunkExpect(input: unknown, where: string): VerifyRequest | undefined {
	if (input === undefined) {
		return undefined;
	}
	const parsed = verifyExpectSchema.safeParse(input);
	if (!parsed.success) {
		const issues = parsed.error.issues.map((issue) => `${[where, ...issue.path].join(".")}: ${issue.message}`);
		throw invalidHands(issues.join("; "));
	}
	return expectFromInput(parsed.data);
}

/**
 * The chunks a hands call runs: its `chunks`, or its top-level lanes as one chunk, each lane checked before any input.
 * A chunk's expect re-reads the window, which renumbers element ids, so a later chunk must aim by x/y.
 */
export function handsChunksFrom(
	input: Pick<HandsSpecInput, "keyboard" | "pointer" | "vision" | "intent" | "chunks">,
	tool: string,
): RunHandsChunk[] {
	const chunkInputs: NonNullable<HandsSpecInput["chunks"]> = input.chunks ?? [
		{ keyboard: input.keyboard, pointer: input.pointer, vision: input.vision, intent: input.intent },
	];
	let checkedChunk: number | undefined;
	return chunkInputs.map((chunk, index): RunHandsChunk => {
		const where = input.chunks === undefined ? "" : `chunks[${index}].`;
		for (const lane of ["keyboard", "pointer", "vision"] as const) {
			if (chunk.intent?.[lane] !== undefined && chunk[lane] === undefined) {
				throw invalidHands(
					`${where}intent.${lane} names a lane this ${where === "" ? "call" : "chunk"} does not run`,
				);
			}
		}
		const keyboard = laneSteps(chunk.keyboard, tool, `${where}keyboard`, KEYBOARD_STEP_TYPES);
		const pointer = laneSteps(chunk.pointer, tool, `${where}pointer`, POINTER_STEP_TYPES);
		if (checkedChunk !== undefined) {
			for (const [lane, steps] of [
				["keyboard", keyboard],
				["pointer", pointer],
			] as const) {
				const step = steps.findIndex(
					(candidate) => "element_index" in candidate && candidate.element_index !== undefined,
				);
				if (step !== -1) {
					throw invalidHands(
						`${where}${lane}[${step}] names an element id, but chunks[${checkedChunk}].expect re-reads the window and renumbers ids; aim it by x/y`,
					);
				}
			}
		}
		const expect = chunkExpect(chunk.expect, `${where}expect`);
		if (expect !== undefined) {
			checkedChunk ??= index;
		}
		return {
			keyboard,
			pointer,
			...(chunk.vision === undefined ? {} : { vision: visionOptions(chunk.vision) }),
			...(chunk.intent === undefined ? {} : { intent: chunk.intent }),
			...(expect === undefined ? {} : { expect }),
		};
	});
}

/** Cancellation and progress for the long two-lane call, taken from the MCP request. */
function runControlFrom(extra: RequestHandlerExtra<ServerRequest, ServerNotification>): RunControl {
	const progressToken = extra._meta?.progressToken;
	if (progressToken === undefined) {
		return { signal: extra.signal };
	}
	return {
		signal: extra.signal,
		onProgress: (progress, total, message) => {
			extra
				.sendNotification({ method: "notifications/progress", params: { progressToken, progress, total, message } })
				.catch((error: unknown) => {
					const details = error instanceof Error ? error.message : String(error);
					process.stderr.write(`Failed to send run_hands progress: ${details}\n`);
				});
		},
	};
}

/**
 * One call for a person-like two-handed action: keyboard and pointer lanes share the current
 * observation, an optional vision capture watches while they run, and only the final state is
 * read back. Conflicting lanes serialize; disjoint lanes may overlap in background delivery.
 */
export function registerHandsTools(
	server: McpServer,
	session: GuardedSession,
	computer: GuardedComputerInterface,
): void {
	server.registerTool(
		"run_hands",
		{
			description:
				"Run keyboard and pointer lanes plus optional vision capture on one observation in one guarded call; not for a worker's app (workers use run_worker), so intent: {keyboard, pointer, vision} labels each hand's cursor and lane report of non-worker calls only. chunks: [{keyboard, pointer, vision, intent, expect}, ...] runs a longer flow: each chunk's lanes overlap, chunks run in order; a failed lane or missed chunk expect skips the rest (hands.stoppedEarly), and later chunks aim by x/y. keyboard: type_text/press_keys; pointer: click/drag/scroll by element_index or x/y; vision captures the window while input runs. overlap=auto (default) overlaps lanes that share no resource and refuses, not serializes, ones that do. outcome=deferred (default for input-only calls) skips the result read; the next token's element ids predate the action. outcome=live reads the fresh state. Background delivery can type and point at once; attended serializes focus-sensitive lanes. Returns per-lane steps, timing, and the next observation_token.",
			inputSchema: runHandsSchema,
			annotations: { readOnlyHint: false, destructiveHint: true },
		},
		async (input, extra) => {
			return await session.runHands(
				{
					app: input.app,
					token: input.observation_token,
					chunks: handsChunksFrom(input, "run_hands"),
					overlap: input.overlap ?? "auto",
					...(input.expect === undefined ? {} : { expect: expectFromInput(input.expect) }),
					...(input.outcome === undefined ? {} : { outcomeMode: input.outcome }),
					fullState: input.full_state === true,
					includeScreenshot: input.include_screenshot === true,
				},
				createRunStepDriver(computer),
				runControlFrom(extra),
			);
		},
	);
}
