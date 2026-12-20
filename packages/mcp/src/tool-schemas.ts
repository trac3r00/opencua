import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ElementQuery } from "@opencua/core";
import { z } from "zod/v4";

const appSchema = z.string().min(1);
const observationTokenSchema = z.string().min(1);
// Models send the observed id as a JSON number too; it is the same id. The published schema stays {type:"string"}.
const elementIndexSchema = z.preprocess((value) => (typeof value === "number" ? String(value) : value), z.string());
const coordinateSchema = z.number();
const fullStateSchema = z.boolean().optional();
const includeScreenshotSchema = z.boolean().optional();

/** Upper bound for one verified field-update call, so a single request stays reviewable. */
const MAX_SET_FIELD_UPDATES = 10;
/** Upper bound for one ordered action batch, so a single request stays reviewable. */
export const MAX_RUN_STEPS = 20;
/** Maximum intermediate points in a single drag, keeping each gesture bounded. */
export const MAX_DRAG_WAYPOINTS = 100;
/** Upper bound for one wait_for step inside a batch. */
const MAX_WAIT_MILLISECONDS = 10_000;
/** Upper bound for the matches one element query answers with. */
const MAX_FIND_RESULTS = 25;

export const emptySchema = z.object({});

export const runAppleScriptSchema = z.object({
	source: z.string().min(1),
	language: z.enum(["applescript", "javascript"]).optional(),
	timeout_ms: z.number().int().min(1).max(120_000).optional(),
});

export const listWindowsSchema = z.object({
	app: appSchema.optional().describe("Only this app's windows: name, bundle id or pid. Omit to list every app's."),
});

const directions = z.enum(["up", "down", "left", "right"]);

const MAX_VERIFY_CHECKS = 10;

export const QUERY_KEYS_NOTE = "a target takes role, label, label_contains, value_contains, text";

/** A key a query does not have ({value: ...} for value_contains) is refused by name, never dropped to match anything. */
const unknownQueryKeys = {
	error: (issue: { readonly code?: string; readonly keys?: readonly string[] }) =>
		issue.code === "unrecognized_keys"
			? `unknown target key(s) ${(issue.keys ?? []).join(", ")}; ${QUERY_KEYS_NOTE}`
			: undefined,
};

const compactQuerySchema = z
	.strictObject(
		{
			role: z.string().optional(),
			label: z.string().optional(),
			label_contains: z.string().optional(),
			value_contains: z.string().optional(),
			text: z.string().optional(),
		},
		unknownQueryKeys,
	)
	.describe("At least one field; all fields must match.");

/** A described element as the wire names it: click and step targets, wait_for, and expect checks. */
export type ElementQueryInput = z.infer<typeof compactQuerySchema>;

export function elementQueryFromInput(input: ElementQueryInput): ElementQuery {
	return {
		...(input.role === undefined ? {} : { role: input.role }),
		...(input.label === undefined ? {} : { label: input.label }),
		...(input.label_contains === undefined ? {} : { labelContains: input.label_contains }),
		...(input.value_contains === undefined ? {} : { valueContains: input.value_contains }),
		...(input.text === undefined ? {} : { text: input.text }),
	};
}

/**
 * One element a check is about, named by its id in the observation or, since ids shift when the UI inserts a row, by
 * a description resolved against the read the check runs on.
 */
const verifyCheckSchema = z
	.object({
		element_index: elementIndexSchema.optional(),
		target: compactQuerySchema.optional().describe("Instead of element_index; best match in the checked read."),
		exists: z.boolean().optional(),
		value: z.string().optional(),
		label: z.string().optional(),
	})
	.refine(
		(check) =>
			check.target === undefined
				? check.element_index !== undefined
				: check.element_index === undefined &&
					Object.values(check.target).some((field) => field !== undefined && field.trim().length > 0),
		{
			message:
				"a check names its element by element_index or target (role, label, label_contains, value_contains, text), not both",
		},
	);

/**
 * The outcome an action promises to produce, checked after it dispatched (and, with a timeout,
 * polled until it holds). One shape is shared by verify_state, run_steps, and click_target so a
 * check written for one call means the same thing in the others.
 */
export const verifyExpectSchema = z.object({
	checks: z.array(verifyCheckSchema).max(MAX_VERIFY_CHECKS).optional(),
	window_title: z.string().optional(),
	timeout_ms: z.number().int().positive().max(10_000).optional(),
});

/**
 * One described element: every field given must hold. Role matching ignores the AX prefix and
 * case; label matching collapses whitespace; the needles are case-insensitive substrings.
 */
export const elementQuerySchema = z
	.strictObject(
		{
			role: z.string().min(1).optional(),
			label: z.string().min(1).optional(),
			label_contains: z.string().min(1).optional(),
			value_contains: z.string().min(1).optional(),
			text: z.string().min(1).optional(),
		},
		unknownQueryKeys,
	)
	.refine(
		(query) =>
			[query.role, query.label, query.label_contains, query.value_contains, query.text].some(
				(field) => field !== undefined,
			),
		{ message: "a query needs at least one of role, label, label_contains, value_contains, or text" },
	);

export const verifyStateSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...verifyExpectSchema.shape,
});

export const getAppStateSchema = z.object({
	app: appSchema,
	profile: z.enum(["fast", "full", "visual"]).optional(),
	diff_only: z.boolean().optional(),
	include_screenshot: z.boolean().optional(),
	include_accessibility_tree: z.boolean().optional(),
	window_id: z.number().int().positive().optional(),
	app_only: z.boolean().optional(),
	settle_ms: z.number().int().nonnegative().optional(),
	max_elements: z.number().int().positive().optional(),
	include_menu_bar: z.boolean().optional(),
	subtree_of: z.number().int().nonnegative().optional(),
	element_format: z.enum(["json", "table"]).optional(),
});

/**
 * Modifier keys held for the whole gesture, like a person holding Command while clicking. Aliases are
 * accepted (cmd, opt, alt, ctrl) and normalized to command, option, control, shift.
 */
const modifiersSchema = z
	.array(z.enum(["command", "shift", "option", "control", "cmd", "opt", "alt", "ctrl"]))
	.max(4)
	.optional()
	.describe("Held during gesture; aliases cmd/opt/alt/ctrl. Sent to app, not real keyboard.");
const modifierFields = { modifiers: modifiersSchema };

const clickFields = {
	...modifierFields,
	element_index: elementIndexSchema.optional(),
	x: coordinateSchema.optional(),
	y: coordinateSchema.optional(),
	click_count: z.number().int().positive().optional(),
	mouse_button: z.enum(["left", "right", "middle"]).optional(),
};

export const clickSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...clickFields,
	hover_first: z.boolean().optional().describe("Hover first, for hover-only controls."),
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

export const findElementsSchema = z.object({
	app: appSchema,
	query: elementQuerySchema,
	window_id: z.number().int().positive().optional(),
	max_results: z.number().int().positive().max(MAX_FIND_RESULTS).optional(),
	max_elements: z.number().int().positive().optional(),
	include_screenshot: includeScreenshotSchema,
});

export const clickTargetSchema = z.object({
	app: appSchema,
	query: elementQuerySchema,
	window_id: z.number().int().positive().optional(),
	index: z.number().int().nonnegative().optional(),
	timeout_ms: z.number().int().nonnegative().max(10_000).optional(),
	press: z.enum(["auto", "accessibility", "pointer"]).optional(),
	hover_first: z.boolean().optional(),
	click_count: z.number().int().positive().optional(),
	mouse_button: z.enum(["left", "right", "middle"]).optional(),
	expect: verifyExpectSchema.optional(),
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

export const openAppSchema = z.object({
	name: z.string().min(1),
	timeout_ms: z.number().int().positive().max(30_000).optional(),
	file: z.string().optional(),
	quit: z.boolean().optional(),
});

const performSecondaryActionFields = {
	element_index: elementIndexSchema,
	action: z.string().min(1),
};

export const performSecondaryActionSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...performSecondaryActionFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

const setValueFields = {
	element_index: elementIndexSchema,
	value: z.string(),
};

export const setValueSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...setValueFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

export const setFieldsSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	updates: z
		.array(
			z.object({
				element_index: elementIndexSchema,
				value: z.string(),
			}),
		)
		.min(1)
		.max(MAX_SET_FIELD_UPDATES),
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

const selectTextFields = {
	element_index: elementIndexSchema,
	text: z.string().optional(),
	prefix: z.string().optional(),
	suffix: z.string().optional(),
	selection: z.enum(["text", "before", "after"]).optional(),
};

export const selectTextSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...selectTextFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

const dragFields = {
	...modifierFields,
	from_x: coordinateSchema,
	from_y: coordinateSchema,
	to_x: coordinateSchema,
	to_y: coordinateSchema,
	duration_ms: z.number().finite().int().min(0).max(30_000).optional(),
	waypoints: z
		.array(z.object({ x: z.number().finite(), y: z.number().finite() }).strict())
		.max(MAX_DRAG_WAYPOINTS)
		.optional(),
	mouse_button: z.enum(["left", "right", "middle"]).optional(),
};

export const dragSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...dragFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

const scrollFields = {
	modifiers: modifiersSchema.describe(
		"Refused: modified wheel events do not scroll a background app, so nothing is dispatched.",
	),
	direction: z.enum(["up", "down", "left", "right"]),
	element_index: elementIndexSchema,
	pages: z.number().positive().optional(),
};

export const scrollSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...scrollFields,
	element_index: elementIndexSchema.optional(),
	x: coordinateSchema.optional(),
	y: coordinateSchema.optional(),
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

const gestureTarget = {
	x: coordinateSchema.optional(),
	y: coordinateSchema.optional(),
	element_index: elementIndexSchema.optional(),
};

const pinchFields = {
	...gestureTarget,
	scale: z.number().finite().gt(0).lte(10),
	duration_ms: z.number().finite().min(0).max(30_000).optional(),
	modifiers: modifiersSchema,
};

export const pinchSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...pinchFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

// The Windows compatibility endpoint also accepts the common wheel/zoom argument bag.
// On macOS an unrecognized selector must never silently become a window-centre gesture.
export const macosPinchSchema = pinchSchema
	.strict()
	.refine(
		(input) =>
			(input.x === undefined) === (input.y === undefined) &&
			(input.element_index === undefined || input.x === undefined),
		"Use an element, x and y together, or the window centre",
	);

const typeTextFields = {
	text: z.string(),
};

export const typeTextSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...typeTextFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

const keySequenceEntrySchema = z.union([
	z.string().min(1),
	z.object({
		key: z.string().min(1),
		hold_seconds: z.number().nonnegative().optional(),
	}),
]);

/** A sequence of combos, or one combo ("cmd+shift+a"), the way agents most often write it. */
const keySequenceSchema = z.union([z.string().min(1), z.array(keySequenceEntrySchema).min(1)]);

const MODIFIER_NAMES: ReadonlySet<string> = new Set([
	"cmd",
	"command",
	"meta",
	"super",
	"alt",
	"opt",
	"option",
	"ctrl",
	"control",
	"shift",
]);

function onlyModifiers(combo: string): boolean {
	return combo.split("+").every((part) => MODIFIER_NAMES.has(part.trim().toLowerCase()));
}

/**
 * The combos a keys argument names, in order. Agents write a shortcut as a list (["cmd", "a"]) as often as a combo
 * ("cmd+a"), and pressing Command alone and then a plain "a" would type the letter into the document, so modifiers
 * listed on their own are held for the key that follows them. Modifiers with no key after them are pressed alone.
 */
export function keySequenceEntries<Entry extends { readonly key: string }>(
	keys: string | readonly (string | Entry)[],
): readonly (string | Entry)[] {
	if (typeof keys === "string") {
		return [keys];
	}
	const entries: (string | Entry)[] = [];
	let held: string[] = [];
	for (const entry of keys) {
		const combo = typeof entry === "string" ? entry : entry.key;
		if (onlyModifiers(combo)) {
			held.push(combo);
			continue;
		}
		const prefix = held.length === 0 ? "" : `${held.join("+")}+`;
		entries.push(
			prefix === "" ? entry : typeof entry === "string" ? prefix + entry : { ...entry, key: prefix + combo },
		);
		held = [];
	}
	entries.push(...held);
	return entries;
}

const pressKeysFields = {
	keys: keySequenceSchema,
	hold_seconds: z.number().nonnegative().optional(),
	interval_seconds: z.number().nonnegative().optional(),
};

export const pressKeysSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	...pressKeysFields,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

/**
 * A step may name its element by id from the token observation, or describe it with `target`,
 * which is resolved against a fresh read of the window right before the step runs. That is what
 * lets one batch act on UI an earlier step created (a sheet, a menu, a new row).
 */
/** Upper bound for the pages one scroll-until-found search may scroll. */
const MAX_FIND_PAGES = 50;
export const DEFAULT_FIND_PAGES = 10;

/**
 * Look for the `target` past the edge of the window, the way a person scrolls to a row: check what is shown
 * (accessibility, and the window's pixels), scroll the scroll area one page, check again, stop at the first
 * sighting. Background-only: a page is an accessibility action on the scroll area, never the real wheel or pointer.
 */
const findSchema = z
	.object({
		scroll_within: z
			.union([elementIndexSchema, elementQuerySchema])
			.optional()
			.describe("Scrollable area to page: element_index or a query (default: the window's largest scroll area)."),
		direction: directions.optional().describe("Search direction (default down)."),
		max_pages: z
			.number()
			.int()
			.positive()
			.max(MAX_FIND_PAGES)
			.optional()
			.describe(`Pages to scroll before giving up (default ${DEFAULT_FIND_PAGES}, max ${MAX_FIND_PAGES}).`),
		vision: z
			.enum(["auto", "off", "only"])
			.optional()
			.describe(
				"auto (default): accessibility, then window-capture OCR when it has no match; off: accessibility only; only: OCR only. OCR needs Screen Recording and a text-bearing target (skipped with the reason otherwise); OCR hits can only be clicked.",
			),
	})
	.describe("Page-scroll until target appears; returns found_by, pages, and scrolled_into_view.");

const stepTargetFields = {
	target: elementQuerySchema.optional(),
	target_index: z.number().int().nonnegative().optional(),
	find: findSchema.optional(),
	/**
	 * A control by the name an observation's `known` section gave it (its label, or label|role): matched against the
	 * live window right before the step, like target. A name knowledge does not hold is matched as a plain label.
	 */
	control: z.string().min(1).optional(),
};
const optionalElementIndex = { element_index: elementIndexSchema.optional() };

/**
 * One ordered action inside a run_steps batch. Element steps name their element by id from the
 * token observation, `target` or `control`; `wait_for` pauses the batch until the UI shows (or stops
 * showing) something, so a whole flow can run in one call without guessing sleeps.
 */
const stepVariants = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("click"),
		...clickFields,
		context: z.boolean().optional().describe("Tool/color pick, re-applied in a shared window."),
		...stepTargetFields,
	}),
	z.object({
		type: z.literal("perform_secondary_action"),
		...performSecondaryActionFields,
		...optionalElementIndex,
		...stepTargetFields,
	}),
	z.object({ type: z.literal("set_value"), ...setValueFields, ...optionalElementIndex, ...stepTargetFields }),
	z.object({ type: z.literal("select_text"), ...selectTextFields, ...optionalElementIndex, ...stepTargetFields }),
	z.object({ type: z.literal("drag"), ...dragFields }),
	z.object({ type: z.literal("hover"), ...gestureTarget, ...stepTargetFields }).strict(),
	z.object({ type: z.literal("pinch"), ...pinchFields, ...stepTargetFields }).strict(),
	z.object({
		type: z.literal("scroll"),
		...scrollFields,
		...optionalElementIndex,
		...stepTargetFields,
		// Windows also accepts a point for a wheel event on an observed window.
		x: coordinateSchema.optional(),
		y: coordinateSchema.optional(),
	}),
	/** Scroll the described target into view (default bounded find) and stop: no click, edit, or other action on it. */
	z
		.object({
			type: z.literal("reveal"),
			target: elementQuerySchema,
			target_index: stepTargetFields.target_index,
			find: findSchema.optional(),
		})
		.strict(),
	z.object({
		type: z.literal("wait_for"),
		target: elementQuerySchema.optional(),
		gone: z.boolean().optional(),
		window_title: z.string().min(1).optional(),
		timeout_ms: z.number().int().positive().max(MAX_WAIT_MILLISECONDS).optional(),
	}),
	z.object({ type: z.literal("type_text"), ...typeTextFields }),
	z.object({ type: z.literal("press_keys"), ...pressKeysFields }),
	z.object({
		type: z.literal("invoke_menu"),
		path: z.array(z.string()).min(1).max(16),
		target_index: stepTargetFields.target_index,
	}),
	z.object({
		type: z.literal("set_window_frame"),
		x: z.number().finite(),
		y: z.number().finite(),
		width: z.number().positive().finite(),
		height: z.number().positive().finite(),
	}),
	z.object({ type: z.literal("window_state"), action: z.enum(["minimize", "maximize", "restore"]) }).strict(),
	z.object({
		type: z.literal("clipboard_write"),
		text: z.string().optional(),
		image_path: z.string().optional(),
		file_path: z.string().optional(),
	}),
	/** Hand a URL to the target app in the background (a meeting link, a deep link); pair with wait_for window_title. */
	z
		.object({ type: z.literal("open_url"), url: z.string().min(1) })
		.strict(),
]);

export const runStepSchema = stepVariants.refine((step) => {
	if (
		step.type !== "click" &&
		step.type !== "hover" &&
		step.type !== "pinch" &&
		step.type !== "scroll" &&
		step.type !== "perform_secondary_action" &&
		step.type !== "set_value" &&
		step.type !== "select_text"
	) {
		return true;
	}
	const selectors = [step.element_index, step.target, step.control].filter((value) => value !== undefined);
	if ("x" in step || "y" in step) {
		return step.x !== undefined && step.y !== undefined && selectors.length === 0;
	}
	return selectors.length === 1 || (step.type === "pinch" && selectors.length === 0);
}, "Provide exactly one of element_index, target, control or a supported x/y point");

const paceSchema = z
	.enum(["verified", "fast"])
	.optional()
	.describe(
		"verified (default) reads before each element step; fast resolves known targets from one read, with cheap guards between steps. Unknown targets and wait_for still read; intermediate states are not read.",
	);

/** Published shape of `find`: field names and enums only; the strict {@link findSchema} does the real validation. */
const compactFindSchema = z
	.object({
		scroll_within: z
			.union([elementIndexSchema, z.record(z.string(), z.string())])
			.optional()
			.describe("Scrollable area (default largest): element_index or query."),
		direction: directions.optional().describe("default down"),
		max_pages: z
			.number()
			.int()
			.positive()
			.optional()
			.describe(`default ${DEFAULT_FIND_PAGES}, max ${MAX_FIND_PAGES}`),
		vision: z
			.enum(["auto", "off", "only"])
			.optional()
			.describe(
				"auto: accessibility then OCR; off: accessibility only; only: OCR only. OCR needs Screen Recording; hits can only be clicked.",
			),
	})
	.describe("Scroll until target appears; returns found_by and pages scrolled.");

const STEP_TYPES = [
	"click",
	"perform_secondary_action",
	"set_value",
	"select_text",
	"drag",
	"hover",
	"pinch",
	"scroll",
	"reveal",
	"wait_for",
	"type_text",
	"press_keys",
	"invoke_menu",
	"set_window_frame",
	"window_state",
	"clipboard_write",
	"open_url",
] as const;

/**
 * The step shape a client sees: one object naming what only a step has (how it finds its element, what a wait waits
 * for) and the fields most steps carry. Every other field is the one the tool named by `type` takes, published once
 * on that tool, so the list a model carries every turn does not repeat them. It is deliberately permissive;
 * {@link parseRunSteps} checks each step against the strict per-type {@link runStepSchema} before anything is
 * dispatched.
 */
export const compactStepSchema = z
	.looseObject({
		type: z.enum(STEP_TYPES),
		element_index: elementIndexSchema.optional(),
		target: compactQuerySchema
			.optional()
			.describe(
				"Instead of element_index: resolved right before the step, so it reaches UI an earlier step opened.",
			),
		control: z.string().optional(),
		target_index: z.number().int().nonnegative().optional(),
		find: compactFindSchema.optional(),
		value: z.string().optional(),
		text: z.string().optional(),
		keys: z.union([z.string(), z.array(z.unknown())]).optional(),
		path: z.array(z.string()).optional().describe('Menu path, e.g. ["File","New Tab"].'),
		url: z.string().optional().describe("open_url: absolute URL, opened in the app in the background."),
		gone: z.boolean().optional().describe("wait_for: until the target is gone."),
		window_title: z.string().optional().describe("wait_for: any part, any case."),
		timeout_ms: z.number().int().positive().max(MAX_WAIT_MILLISECONDS).optional(),
	})
	.describe("Tool fields by type. reveal scrolls only. window_state alone: action=minimize|maximize|restore.");

/** The arguments a short step lists after its type, in order; a type not listed here is written as an object. */
const SHORT_STEP_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
	click: ["element"],
	set_value: ["element", "value"],
	perform_secondary_action: ["element", "action"],
	select_text: ["element", "text"],
	scroll: ["element", "direction", "pages"],
	reveal: ["element"],
	type_text: ["text"],
	press_keys: ["keys"],
	wait_for: ["awaited", "timeout_ms"],
};

const SHORT_STEP_NOTE =
	'Short step [type, ...args]: ["click", el], ["set_value", el, value], ["type_text", text], ["press_keys", keys], ["invoke_menu", ...path], ["wait_for", target or window title, timeout_ms], ["perform_secondary_action", el, action], ["select_text", el, text], ["scroll", el, direction, pages], ["reveal", target]. el is an element id or a target object.';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A short step written out as the object the strict schema checks, or why it cannot be. Nothing is guessed: an
 * element is an id (a string or a number) or a target (an object), a wait names a window title (a string) or a
 * target, and a value in the wrong place is left for the strict schema to refuse by name.
 */
export function expandShortStep(step: readonly unknown[]): Record<string, unknown> | string {
	const [type, ...values] = step;
	if (type === "invoke_menu") {
		return { type, path: values.length === 1 && Array.isArray(values[0]) ? values[0] : values };
	}
	const names = typeof type === "string" ? SHORT_STEP_ARGUMENTS[type] : undefined;
	if (names === undefined) {
		return `a short step starts with one of ${Object.keys(SHORT_STEP_ARGUMENTS).join(", ")}, invoke_menu; write any other step as an object`;
	}
	if (values.length > names.length) {
		return `a short ${String(type)} step takes at most ${names.length} argument(s) after its type; write the rest as an object`;
	}
	const expanded: Record<string, unknown> = { type };
	values.forEach((value, index) => {
		const name = names[index];
		if (name === "element") {
			expanded[isRecord(value) ? "target" : "element_index"] = value;
		} else if (name === "awaited") {
			if (isRecord(value) && ("window_title" in value || "target" in value)) Object.assign(expanded, value);
			else expanded[isRecord(value) ? "target" : "window_title"] = value;
		} else if (name !== undefined) {
			expanded[name] = value;
		}
	});
	return expanded;
}

export const compactStepsSchema = z
	.array(z.union([z.array(z.unknown()).describe(SHORT_STEP_NOTE), compactStepSchema]))
	.min(1)
	.max(MAX_RUN_STEPS);
const workerStepsSchema = z.array(z.unknown()).min(1).max(MAX_RUN_STEPS);

/**
 * Validate every step of a batch against the strict per-type schema, before anything is dispatched. A bad step
 * refuses the whole call (an invalid-params error naming where it sits and what is wrong) instead of failing midway.
 * A short step is written out first, so it passes the same checks an object step does.
 */
export function parseRunSteps(steps: readonly unknown[], tool: string, where = "steps"): RunStep[] {
	return steps.map((given, index) => {
		const step = Array.isArray(given) ? expandShortStep(given) : given;
		if (typeof step === "string") {
			throw new McpError(
				ErrorCode.InvalidParams,
				`Input validation error: Invalid arguments for tool ${tool}: ${where}[${index}]: ${step}`,
			);
		}
		const parsed = runStepSchema.safeParse(step);
		if (parsed.success) {
			return parsed.data;
		}
		const issues = parsed.error.issues
			.map((issue) => `${issue.path.length === 0 ? "" : `${issue.path.join(".")}: `}${issue.message}`)
			.join("; ");
		const type =
			typeof step === "object" && step !== null && "type" in step && typeof step.type === "string"
				? step.type
				: "unknown";
		throw new McpError(
			ErrorCode.InvalidParams,
			`Input validation error: Invalid arguments for tool ${tool}: ${where}[${index}] (${type}): ${issues}`,
		);
	});
}

export const runStepsSchema = z.object({
	app: appSchema,
	observation_token: observationTokenSchema,
	steps: compactStepsSchema,
	step_notes: z.array(z.string().trim().min(1).max(160)).max(MAX_RUN_STEPS).optional(),
	expect: verifyExpectSchema.optional(),
	pace: paceSchema,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

/**
 * One human-like batch: separate keyboard and pointer lanes plus an optional vision capture,
 * scheduled over explicit resources. The published step shape stays on `run_steps`; each lane
 * is validated against the strict per-type schema before any input is dispatched.
 */
const handsKeyboardSchema = workerStepsSchema.describe(
	"Same step objects as run_steps.steps; only type_text and press_keys.",
);
const handsPointerSchema = workerStepsSchema.describe(
	"run_steps pointer steps: click, drag, scroll, hover, pinch. Use ids or x/y.",
);
const handsVisionSchema = z.object({
	include_screenshot: includeScreenshotSchema.describe("default true"),
	settle_ms: z.number().int().nonnegative().optional(),
	max_elements: z.number().int().positive().optional(),
});
/** How many chunks one run_hands call may carry. */
export const MAX_HANDS_CHUNKS = 32;

/** What one hand means to do: a short single line, shown on that hand's cursor and echoed in its lane report. */
const handIntentSchema = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.refine((value) => !hasControlCharacter(value), { message: "must not contain control characters" });
const handsIntentSchema = z
	.object({
		keyboard: handIntentSchema.optional(),
		pointer: handIntentSchema.optional(),
		vision: handIntentSchema.optional(),
	})
	.strict()
	.optional()
	.describe("What each lane's hand is doing (1-200 chars, one line); labels its cursor.");

/** The lanes of one hands call, shared by run_hands and run_script's app.hands. */
const handsLanesShape = {
	keyboard: handsKeyboardSchema.optional(),
	pointer: handsPointerSchema.optional(),
	vision: handsVisionSchema.optional(),
	intent: handsIntentSchema,
	chunks: z
		.array(
			z
				.object({
					keyboard: workerStepsSchema.optional(),
					pointer: workerStepsSchema.optional(),
					vision: handsVisionSchema.optional(),
					intent: handsIntentSchema,
					// Published once, on the top-level expect; handsChunksFrom checks it strictly before any input.
					expect: z
						.record(z.string(), z.unknown())
						.optional()
						.describe("Same shape as expect; checked once this chunk's input ends."),
				})
				.refine(
					(chunk) => chunk.keyboard !== undefined || chunk.pointer !== undefined || chunk.vision !== undefined,
					{ message: "each chunk needs at least one of keyboard, pointer, or vision" },
				),
		)
		.min(1)
		.max(MAX_HANDS_CHUNKS)
		.optional()
		.describe(
			"Instead of top-level lanes: ordered chunks whose lanes (same rules) run at once; the next starts when this chunk's input ends.",
		),
	overlap: z
		.enum(["auto", "never", "always"])
		.optional()
		.describe(
			"auto (default) overlaps lanes with disjoint resources; never serializes; always is refused when lanes share a resource.",
		),
};

type HandsLanesInput = z.infer<z.ZodObject<typeof handsLanesShape>>;

const handsLanesRule = {
	check: (input: HandsLanesInput): boolean =>
		input.chunks !== undefined
			? input.keyboard === undefined &&
				input.pointer === undefined &&
				input.vision === undefined &&
				input.intent === undefined
			: input.keyboard !== undefined || input.pointer !== undefined || input.vision !== undefined,
	message: "run_hands needs keyboard, pointer, or vision, or chunks instead of them (not both)",
};

/** app.hands(spec) in run_script: the lanes alone, with the app and token supplied by the script host. */
export const handsSpecSchema = z
	.object(handsLanesShape)
	.strict()
	.refine(handsLanesRule.check, { message: handsLanesRule.message });

export const runHandsSchema = z
	.object({
		app: appSchema,
		observation_token: observationTokenSchema,
		...handsLanesShape,
		outcome: z
			.enum(["live", "deferred"])
			.optional()
			.describe(
				"deferred (default) skips the result read; the next token's element ids predate the action. live reads the result state as before.",
			),
		expect: verifyExpectSchema.optional(),
		full_state: fullStateSchema,
		include_screenshot: includeScreenshotSchema,
	})
	.refine(handsLanesRule.check, { message: handsLanesRule.message });

function hasControlCharacter(value: string): boolean {
	return Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

/** Worker names become cursor owners, so they follow the same rule withCursorIdentity enforces. */
const workerIdSchema = z
	.string()
	.min(1)
	.max(128)
	.refine((value) => value.trim().length > 0 && !hasControlCharacter(value), {
		message: "must not be blank or contain control characters",
	});
const agentNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.refine((value) => !hasControlCharacter(value), { message: "must not contain control characters" });

const workerAssignmentsSchema = z
	.array(
		z
			.object({
				worker_id: workerIdSchema,
				task: z.string().min(1),
				app: appSchema,
				agent_name: agentNameSchema.optional(),
				parent_agent_name: agentNameSchema.optional(),
				window_id: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("list_windows window_id this worker alone drives; omit for the whole app."),
			})
			.strict(),
	)
	.min(1)
	.max(6);

const workerSessionFields = {
	session_id: z
		.string()
		.min(1)
		.max(128)
		.refine(
			(value) =>
				!Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127),
			"session_id must not contain control characters",
		)
		.optional(),
};
const workerObservationFields = {
	include_screenshot: includeScreenshotSchema,
	max_elements: z.number().int().positive().optional(),
	diff_only: z.boolean().optional(),
	element_format: z.enum(["json", "table"]).optional(),
};

export const manageWorkersSchema = z.object({
	...workerSessionFields,
	op: z.enum(["assign", "status", "observe", "release", "release_session", "pause", "stop", "resume"]),
	assignments: workerAssignmentsSchema.optional(),
	worker_id: z.string().min(1).optional(),
	...workerObservationFields,
});

/** The published schema stays flat; each operation is checked before coordinator state changes. */
export const workerManagementRequestSchema = z.discriminatedUnion("op", [
	z.object({
		...workerSessionFields,
		op: z.literal("assign"),
		assignments: workerAssignmentsSchema,
		...workerObservationFields,
	}),
	z.object({ ...workerSessionFields, op: z.literal("status") }),
	z.object({
		...workerSessionFields,
		op: z.literal("observe"),
		worker_id: z.string().min(1),
		...workerObservationFields,
	}),
	z.object({ ...workerSessionFields, op: z.literal("release"), worker_id: z.string().min(1) }),
	z.object({ ...workerSessionFields, op: z.literal("release_session") }),
	z.object({ ...workerSessionFields, op: z.literal("pause"), worker_id: z.string().min(1) }),
	z.object({ ...workerSessionFields, op: z.literal("stop"), worker_id: z.string().min(1) }),
	z.object({ ...workerSessionFields, op: z.literal("resume"), worker_id: z.string().min(1) }),
]);

export const runWorkerSchema = z.object({
	...workerSessionFields,
	worker_id: z.string().min(1),
	observation_token: observationTokenSchema,
	steps: workerStepsSchema,
	expect: verifyExpectSchema.optional(),
	pace: paceSchema,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

/** Upper bound for the apps one parallel call observes or drives. */
const MAX_PARALLEL_APPS = 6;

export const observeAppsSchema = z.object({
	apps: z.array(appSchema).min(2).max(MAX_PARALLEL_APPS),
	include_screenshot: includeScreenshotSchema,
	diff_only: z.boolean().optional(),
	max_elements: z.number().int().positive().optional(),
	element_format: z.enum(["json", "table"]).optional(),
});

export const runParallelSchema = z.object({
	batches: z
		.array(
			z.object({
				app: appSchema,
				observation_token: observationTokenSchema,
				// The step shape is published once, on run_steps; every batch step is still checked strictly before any
				// batch runs (parseRunSteps), exactly as run_worker does, so the list does not carry it twice.
				steps: workerStepsSchema.describe("Same step objects as run_steps.steps."),
				expect: verifyExpectSchema.optional(),
			}),
		)
		.min(2)
		.max(MAX_PARALLEL_APPS)
		.refine((batches) => new Set(batches.map((batch) => batch.app)).size === batches.length, {
			message: "each batch must drive a different app",
		}),
	pace: paceSchema,
	full_state: fullStateSchema,
	include_screenshot: includeScreenshotSchema,
});

export type ClickInput = z.infer<typeof clickSchema>;
export type DragInput = z.infer<typeof dragSchema>;
export type PinchInput = z.infer<typeof pinchSchema>;
export type PressKeysInput = z.infer<typeof pressKeysSchema>;
export type SelectTextInput = z.infer<typeof selectTextSchema>;
export type RunStep = z.infer<typeof runStepSchema>;
export type RunStepsInput = z.infer<typeof runStepsSchema>;
export type HandsSpecInput = z.infer<typeof handsSpecSchema>;

export type ClickActionInput = Omit<ClickInput, "app" | "observation_token" | "full_state">;
export type DragActionInput = Omit<DragInput, "app" | "observation_token" | "full_state">;
export type PinchActionInput = Omit<PinchInput, "app" | "observation_token" | "full_state">;
export type PressKeysActionInput = Omit<PressKeysInput, "app" | "observation_token" | "full_state">;
export type SelectTextActionInput = Omit<SelectTextInput, "app" | "observation_token" | "full_state">;
