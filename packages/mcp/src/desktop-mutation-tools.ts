import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { ToolFailure, parseElementIndex, systemUiTargetOf } from "@opencua/core";
import type { ElementQuery, GuardedComputerInterface } from "@opencua/core";
import type { z } from "zod/v4";
import { cancelsDialog, hasCommandChord, selectionCommandOfKeys } from "./finder-items.js";
import type { GuardedSession, RunControl } from "./guarded-session.js";
import { assertEditableElement, validateElement, validateKeyboardTarget } from "./guarded-session.js";
import {
	click,
	clickResolvedTarget,
	drag,
	performSecondaryAction,
	pinch,
	pressKeys,
	requirePinch,
	scroll,
	selectText,
	setValue,
	typeText,
	validateClick,
	validateDrag,
	validatePinch,
} from "./mutation-actions.js";
import {
	type ScreenHandoff,
	type ScreenSession,
	type ScreenTarget,
	handOffToWindow,
	screenTargetOf,
} from "./screen-session.js";
import { createRunStepDriver, expectFromInput } from "./step-actions.js";
import type { SystemUiSession } from "./system-ui-session.js";
import type { ToolResult } from "./tool-result.js";
import {
	clickSchema,
	clickTargetSchema,
	dragSchema,
	keySequenceEntries,
	macosPinchSchema,
	parseRunSteps,
	performSecondaryActionSchema,
	pressKeysSchema,
	runStepsSchema,
	scrollSchema,
	selectTextSchema,
	setFieldsSchema,
	setValueSchema,
	typeTextSchema,
} from "./tool-schemas.js";

/** The fuller contract (full_state, include_screenshot, the no-token case) is stated once in the server instructions. */
export const MUTATION_CONTRACT = "Takes the latest observation_token; answers what changed and the next token.";

export function elementQueryFromInput(input: {
	readonly role?: string | undefined;
	readonly label?: string | undefined;
	readonly label_contains?: string | undefined;
	readonly value_contains?: string | undefined;
	readonly text?: string | undefined;
}): ElementQuery {
	return {
		...(input.role === undefined ? {} : { role: input.role }),
		...(input.label === undefined ? {} : { label: input.label }),
		...(input.label_contains === undefined ? {} : { labelContains: input.label_contains }),
		...(input.value_contains === undefined ? {} : { valueContains: input.value_contains }),
		...(input.text === undefined ? {} : { text: input.text }),
	};
}

function outcomeOptions(input: {
	readonly full_state?: boolean | undefined;
	readonly include_screenshot?: boolean | undefined;
}): { readonly fullState: boolean; readonly includeScreenshot: boolean } {
	return { fullState: input.full_state === true, includeScreenshot: input.include_screenshot === true };
}

/** Cancellation and progress for a long batch, taken from the MCP request that started it. */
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
					process.stderr.write(`Failed to send run_steps progress: ${details}\n`);
				});
		},
	};
}

/** The element a click names, for what the outcome should look for; a malformed id names none (validation refuses it). */
function targetElementOf(elementIndex: string | undefined): { readonly targetElement?: number } {
	if (elementIndex === undefined) return {};
	try {
		return { targetElement: parseElementIndex(elementIndex) };
	} catch {
		return {};
	}
}

function mutationDescription(specific: string): string {
	return `${specific} ${MUTATION_CONTRACT}`;
}

const MUTATION_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true } as const;

/** The element-action tools: everything that dispatches input after an observation. Absent from the lean toolset. */
export function registerDesktopMutationTools(
	server: McpServer,
	session: GuardedSession,
	resolvedComputer: GuardedComputerInterface,
	systemUi: SystemUiSession,
	screen: ScreenSession,
): void {
	/**
	 * A point action on a screen target: the app window frontmost under the point, observed as that app, with the point
	 * in that observation's pixels. A refused observation comes back as the answer.
	 */
	const screenHandoff = async (
		target: ScreenTarget,
		token: string,
		x: number | undefined,
		y: number | undefined,
	): Promise<ScreenHandoff | ToolResult> => {
		if (x === undefined || y === undefined) {
			throw new ToolFailure("A screen target takes x and y in global screen points, not element_index.", {
				code: "INVALID_ARGUMENT",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Give x and y inside an app window listed by get_app_state with app screen.",
			});
		}
		const point = { x, y };
		return await handOffToWindow(session, resolvedComputer, screen.hit(target, token, point), point);
	};

	const appClick = async (input: z.infer<typeof clickSchema>): Promise<ToolResult> =>
		await session.mutate(
			input.observation_token,
			input.app,
			(observation) => validateClick(input, observation),
			async (targetPid, observation, elements) =>
				await click(
					resolvedComputer,
					targetPid,
					observation,
					input,
					input.element_index === undefined
						? undefined
						: elements?.get(parseElementIndex(input.element_index))?.actions,
				),
			{
				...outcomeOptions(input),
				screenPoints: input.element_index === undefined,
				...targetElementOf(input.element_index),
				learn: {
					type: "click",
					element_index: input.element_index,
					mouse_button: input.mouse_button,
					click_count: input.click_count,
					modifiers: input.modifiers,
				},
			},
		);

	server.registerTool(
		"click",
		{
			description: mutationDescription(
				"Click an observed element id or screenshot coordinates x,y. A single unmodified right click uses advertised AXShowMenu or pointer input, never AXPress. modifiers are held during the click; modified element clicks use the pointer at the element centre, not AXPress.",
			),
			inputSchema: clickSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const systemUiTarget = systemUiTargetOf(input.app);
			if (systemUiTarget !== undefined) {
				return await systemUi.click(systemUiTarget, input.observation_token, {
					...(input.element_index === undefined ? {} : { elementId: parseElementIndex(input.element_index) }),
					...(input.x === undefined || input.y === undefined ? {} : { point: { x: input.x, y: input.y } }),
					...(input.mouse_button === undefined ? {} : { button: input.mouse_button }),
				});
			}
			const screenTarget = screenTargetOf(input.app);
			if (screenTarget === undefined) return await appClick(input);
			const handoff = await screenHandoff(
				screenTarget,
				input.observation_token,
				input.element_index === undefined ? input.x : undefined,
				input.element_index === undefined ? input.y : undefined,
			);
			if (!("token" in handoff)) return handoff;
			return await appClick({
				...input,
				app: handoff.app,
				observation_token: handoff.token,
				x: handoff.point.x,
				y: handoff.point.y,
			});
		},
	);

	server.registerTool(
		"click_target",
		{
			description: mutationDescription(
				"Observe and resolve a described element, optionally wait up to timeout_ms and hover first, then use AXPress when advertised or click its centre. A single right click uses AXShowMenu unless press=pointer, never AXPress. found=false means no input; near misses and the token are returned.",
			),
			inputSchema: clickTargetSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const expect = expectFromInput(input.expect);
			return await session.clickTarget(
				{
					app: input.app,
					query: elementQueryFromInput(input.query),
					...(input.index === undefined ? {} : { index: input.index }),
					...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }),
					...(input.press === undefined ? {} : { press: input.press }),
					...(input.hover_first === undefined ? {} : { hoverFirst: input.hover_first }),
					...(input.click_count === undefined ? {} : { clickCount: input.click_count }),
					...(input.mouse_button === undefined ? {} : { mouseButton: input.mouse_button }),
					...(input.window_id === undefined ? {} : { windowId: input.window_id }),
					...(expect === undefined ? {} : { expect }),
					fullState: input.full_state === true,
					includeScreenshot: input.include_screenshot === true,
				},
				async (targetPid, observation, target) =>
					await clickResolvedTarget(resolvedComputer, targetPid, observation, target),
			);
		},
	);

	server.registerTool(
		"perform_secondary_action",
		{
			description: mutationDescription(
				"Invoke an advertised secondary action (e.g. AXShowMenu) of an observed element; on a table/outline row, select or select_add (multi-select) sets the selection.",
			),
			inputSchema: performSecondaryActionSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const index = () => parseElementIndex(input.element_index);
			const systemUiTarget = systemUiTargetOf(input.app);
			if (systemUiTarget !== undefined) {
				return await systemUi.act(systemUiTarget, input.observation_token, index(), input.action);
			}
			return await session.mutate(
				input.observation_token,
				input.app,
				(observation) => validateElement(observation, index()),
				async (targetPid) => await performSecondaryAction(resolvedComputer, targetPid, index(), input.action),
				{
					...outcomeOptions(input),
					learn: { type: "perform_secondary_action", element_index: input.element_index, action: input.action },
				},
			);
		},
	);

	server.registerTool(
		"set_value",
		{
			description: mutationDescription(
				"Set an observed editable element's value. Answers setValue (requested_value, observed_value, verified) from a fresh read. Use set_fields to change several fields in one verified call.",
			),
			inputSchema: setValueSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const index = () => parseElementIndex(input.element_index);
			return await session.mutate(
				input.observation_token,
				input.app,
				(observation, elements) => {
					validateElement(observation, index());
					assertEditableElement(index(), elements?.get(index()));
				},
				async (targetPid) => await setValue(resolvedComputer, targetPid, index(), input.value),
				{
					...outcomeOptions(input),
					valueCheck: { elementIndex: index(), value: input.value },
					learn: { type: "set_value", element_index: input.element_index, value: input.value },
				},
			);
		},
	);

	server.registerTool(
		"set_fields",
		{
			description: mutationDescription(
				"Set up to 10 observed fields in order. Each is checked before dispatch and read back; returns per-field status and counts. Stops at the first unverifiable field.",
			),
			inputSchema: setFieldsSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) =>
			await session.setFields(input.observation_token, input.app, input.updates, outcomeOptions(input)),
	);

	server.registerTool(
		"run_steps",
		{
			description: mutationDescription(
				"Run up to 20 ordered steps in one call. Name an element by element_index (rechecked) or target (resolved right before the step); wait_for pauses until a target or window_title shows. All steps validate before dispatch; stops at the first failure, no match or timeout with that step's status and reason. Cancellable between steps; progress needs progressToken. Hover and pinch dispatch does not prove the app responded; use expect to verify the outcome. pace=fast uses cheap guards between actions.",
			),
			inputSchema: runStepsSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input, extra) =>
			await session.runSteps(
				input.observation_token,
				input.app,
				parseRunSteps(input.steps, "run_steps"),
				expectFromInput(input.expect),
				createRunStepDriver(resolvedComputer),
				outcomeOptions(input),
				{ ...runControlFrom(extra), ...(input.pace === undefined ? {} : { pace: input.pace }) },
			),
	);

	server.registerTool(
		"select_text",
		{
			description: mutationDescription(
				"Select text (or place the caret with selection=before/after) in an observed text element.",
			),
			inputSchema: selectTextSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const index = () => parseElementIndex(input.element_index);
			return await session.mutate(
				input.observation_token,
				input.app,
				(observation) => validateElement(observation, index()),
				async (targetPid) => await selectText(resolvedComputer, targetPid, index(), input),
				{
					...outcomeOptions(input),
					learn: { type: "select_text", text: input.text, prefix: input.prefix, suffix: input.suffix },
				},
			);
		},
	);

	server.registerTool(
		"drag",
		{
			description: mutationDescription(
				"Drag between screenshot coordinates, optionally through screenshot-local waypoints; modifiers are held throughout.",
			),
			inputSchema: dragSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) =>
			await session.mutate(
				input.observation_token,
				input.app,
				(observation) => validateDrag(input, observation),
				async (targetPid, observation) => await drag(resolvedComputer, targetPid, observation, input),
				{ ...outcomeOptions(input), screenPoints: true, definiteNoChange: true, finderDrag: input },
			),
	);

	server.registerTool(
		"scroll",
		{
			description: mutationDescription(
				"Page-scroll an observed scrollable element over accessibility; on app screen, the one at x,y. Modifiers are refused, nothing sent. To scroll until something shows, use run_steps target and find.",
			),
			inputSchema: scrollSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const screenTarget = screenTargetOf(input.app);
			const handoff =
				screenTarget === undefined
					? undefined
					: await screenHandoff(screenTarget, input.observation_token, input.x, input.y);
			if (handoff !== undefined && !("token" in handoff)) return handoff;
			const elementIndex =
				handoff === undefined ? input.element_index : scrollableAt(handoff.elements, handoff.point);
			if (elementIndex === undefined) {
				throw new ToolFailure(
					handoff === undefined
						? "scroll needs element_index: the id of an observed scrollable element."
						: `Nothing scrollable is under (${input.x}, ${input.y}) in ${handoff.app}'s window.`,
					{ code: "INVALID_ARGUMENT", delivery: "not_sent", retry: "safe", hint: "Nothing was sent." },
				);
			}
			const index = () => parseElementIndex(elementIndex);
			return await session.mutate(
				handoff?.token ?? input.observation_token,
				handoff?.app ?? input.app,
				(observation) => validateElement(observation, index()),
				async (targetPid) => await scroll(resolvedComputer, targetPid, index(), input),
				outcomeOptions(input),
			);
		},
	);

	server.registerTool(
		"pinch",
		{
			description: mutationDescription(
				"Send a trackpad magnify gesture at an observed element, screenshot coordinates x,y, or window centre. Use scale > 1 for zoom in or 0 < scale < 1 for zoom out. Driver support does not prove the app zoomed; verify the zoom level or inspect the resulting screenshot.",
			),
			inputSchema: macosPinchSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) =>
			await session.mutate(
				input.observation_token,
				input.app,
				(observation) => {
					validatePinch(input, observation);
					requirePinch(resolvedComputer);
				},
				async (targetPid, observation) => await pinch(resolvedComputer, targetPid, observation, input),
				{
					...outcomeOptions(input),
					screenPoints: true,
				},
			),
	);

	server.registerTool(
		"type_text",
		{
			description: mutationDescription("Type literal text into the observed app's focused input."),
			inputSchema: typeTextSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) =>
			await session.mutate(
				input.observation_token,
				input.app,
				(observation) => validateKeyboardTarget(observation, resolvedComputer.delivery),
				async (targetPid) => await typeText(resolvedComputer, targetPid, input.text),
				{ ...outcomeOptions(input), learn: { type: "type_text", text: input.text } },
			),
	);

	server.registerTool(
		"press_keys",
		{
			description: mutationDescription("Press a deliberate key or chord sequence in the observed app's context."),
			inputSchema: pressKeysSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) => {
			const selectionCommand = selectionCommandOfKeys(input.keys);
			return await session.mutate(
				input.observation_token,
				input.app,
				(observation) => validateKeyboardTarget(observation, resolvedComputer.delivery),
				async (targetPid) => await pressKeys(resolvedComputer, targetPid, input),
				{
					...outcomeOptions(input),
					...(selectionCommand === undefined ? {} : { selectionCommand }),
					...(hasCommandChord(input.keys) ? { shortcut: true } : {}),
					...(cancelsDialog(input.keys) ? { dismissesDialog: true } : {}),
					learn: { type: "press_keys", keys: keySequenceEntries(input.keys) },
				},
			);
		},
	);
}

/** Roles that scroll their content by pages over accessibility. */
const SCROLLABLE_ROLES: ReadonlySet<string> = new Set([
	"AXScrollArea",
	"AXWebArea",
	"AXTable",
	"AXOutline",
	"AXList",
	"AXTextArea",
	"AXCollection",
]);

/** The innermost (smallest) scrollable element holding `point`, as an element_index; undefined when none does. */
export function scrollableAt(elements: ScreenHandoff["elements"], point: { x: number; y: number }): string | undefined {
	let best: { readonly id: number; readonly area: number } | undefined;
	for (const element of elements) {
		const frame = element.frame;
		if (frame === undefined || !SCROLLABLE_ROLES.has(element.role)) continue;
		const inside =
			point.x >= frame.x &&
			point.x < frame.x + frame.width &&
			point.y >= frame.y &&
			point.y < frame.y + frame.height;
		const area = frame.width * frame.height;
		if (inside && (best === undefined || area < best.area)) best = { id: element.id, area };
	}
	return best === undefined ? undefined : String(best.id);
}
