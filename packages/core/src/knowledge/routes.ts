import { createHash } from "node:crypto";
import { chromeLabel, safeMenuPath } from "./privacy.js";
import { KEY_SLOT, type KnownRoute, MAX_ROUTE_STEPS, ROUTE_DROP_STREAK, type RouteStep, TEXT_SLOT } from "./types.js";

/**
 * A run_steps step, as far as learning reads it. `keys` are the combos already joined ("cmd+shift+s"), one per press.
 */
export interface LearnableStep {
	readonly type: string;
	readonly control?: string | undefined;
	readonly element_index?: string | undefined;
	readonly mouse_button?: "left" | "right" | "middle" | undefined;
	readonly click_count?: number | undefined;
	readonly modifiers?: readonly string[] | undefined;
	readonly action?: string | undefined;
	readonly value?: string | undefined;
	readonly text?: string | undefined;
	readonly prefix?: string | undefined;
	readonly suffix?: string | undefined;
	readonly keys?: string | readonly (string | { readonly key: string })[] | undefined;
	readonly path?: readonly string[] | undefined;
	readonly image_path?: string | undefined;
	readonly file_path?: string | undefined;
	readonly window_title?: string | undefined;
}

const COMMAND_MODIFIERS: ReadonlySet<string> = new Set([
	"cmd",
	"command",
	"meta",
	"super",
	"ctrl",
	"control",
	"opt",
	"option",
	"alt",
]);
const MODIFIERS: ReadonlySet<string> = new Set([...COMMAND_MODIFIERS, "shift"]);
/** Keys that type no character: pressing one says nothing about what a person wrote. */
const NAMED_KEYS =
	/^(?:return|enter|escape|esc|tab|space|delete|backspace|forwarddelete|up|down|left|right|arrow(?:up|down|left|right)|home|end|pageup|pagedown|f(?:[1-9]|1[0-9]|20))$/;
const ACTION_NAME = /^[A-Za-z_]{1,32}$/;
const ROLE_SUFFIX = /^[a-z]+$/;

/** The text and file paths a step carries: what must never be stored and taints any label that repeats it. */
export function stepLiterals(step: LearnableStep): { readonly texts: string[]; readonly paths: string[] } {
	const texts = [step.value, step.text, step.prefix, step.suffix, step.window_title].filter(
		(text): text is string => typeof text === "string",
	);
	const paths = [step.image_path, step.file_path].filter((path): path is string => typeof path === "string");
	return { texts, paths };
}

/**
 * A key combo as a route may hold it. A chord with Command, Control or Option is a shortcut and a named key types
 * nothing, so both are kept; any other key types a character of the person's text and becomes a slot.
 */
export function routeKey(combo: string): string {
	const parts = combo
		.toLowerCase()
		.split("+")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	const key = parts.at(-1);
	if (key === undefined) {
		return KEY_SLOT;
	}
	const held = parts.slice(0, -1);
	const shortcut = held.some((part) => COMMAND_MODIFIERS.has(part)) && held.every((part) => MODIFIERS.has(part));
	const named = (NAMED_KEYS.test(key) || MODIFIERS.has(key)) && held.every((part) => MODIFIERS.has(part));
	return shortcut || named ? parts.join("+") : KEY_SLOT;
}

function routeKeys(keys: LearnableStep["keys"]): string[] {
	const combos =
		typeof keys === "string" ? [keys] : (keys ?? []).map((entry) => (typeof entry === "string" ? entry : entry.key));
	return combos.map(routeKey);
}

/** How a control is named in a step: its label, with its role added when another known control shares the label. */
export function controlName(control: { readonly label: string; readonly role: string }, ambiguous: boolean): string {
	return ambiguous ? `${control.label}|${shortRole(control.role)}` : control.label;
}

export function shortRole(role: string): string {
	return role.replace(/^AX/, "").toLowerCase();
}

export function parseControlName(name: string): { readonly label: string; readonly role?: string } {
	const at = name.lastIndexOf("|");
	const role = at <= 0 ? "" : name.slice(at + 1);
	return ROLE_SUFFIX.test(role) ? { label: name.slice(0, at).trim(), role } : { label: name.trim() };
}

/**
 * The step as a route keeps it: its element named as the known control `control`, its literals as slots. "omit" is a
 * step a route leaves out (a wait); undefined is a step no route can hold (a click at coordinates, a row, a drag), which
 * ends the sequence it is in.
 */
export function generalizeStep(step: LearnableStep, control: string | undefined): RouteStep | "omit" | undefined {
	switch (step.type) {
		case "wait_for":
			return "omit";
		case "click": {
			if (control === undefined) {
				return undefined;
			}
			const modifiers = (step.modifiers ?? []).map((modifier) => modifier.toLowerCase());
			return {
				type: "click",
				control,
				...(step.mouse_button === "right" || step.mouse_button === "middle"
					? { mouse_button: step.mouse_button }
					: {}),
				...(step.click_count !== undefined && step.click_count > 1 ? { click_count: step.click_count } : {}),
				...(modifiers.length === 0 ? {} : { modifiers }),
			};
		}
		case "set_value":
			return control === undefined ? undefined : { type: "set_value", control, value: TEXT_SLOT };
		case "perform_secondary_action":
			return control === undefined || step.action === undefined || !ACTION_NAME.test(step.action)
				? undefined
				: { type: "perform_secondary_action", control, action: step.action };
		case "type_text":
			return { type: "type_text", text: TEXT_SLOT };
		case "press_keys": {
			const keys = routeKeys(step.keys);
			return keys.length === 0 ? undefined : { type: "press_keys", keys };
		}
		case "invoke_menu": {
			const path = safeMenuPath(step.path ?? []);
			return path === undefined ? undefined : { type: "invoke_menu", path };
		}
		case "clipboard_write":
			return step.text === undefined ? undefined : { type: "clipboard_write", text: TEXT_SLOT };
		default:
			return undefined;
	}
}

function safeControlName(name: unknown): string | undefined {
	if (typeof name !== "string") {
		return undefined;
	}
	const parsed = parseControlName(name);
	const label = chromeLabel(parsed.label);
	return label === undefined ? undefined : parsed.role === undefined ? label : `${label}|${parsed.role}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A stored route step as it may be kept, or undefined. This is the store's own check, whatever wrote the step: a
 * value or text that is not the slot, a key that types a character, or a label that fails the filter refuses it.
 */
export function sanitizeRouteStep(step: unknown): RouteStep | undefined {
	if (!isRecord(step)) {
		return undefined;
	}
	const control = safeControlName(step["control"]);
	switch (step["type"]) {
		case "click": {
			const button = step["mouse_button"];
			const count = step["click_count"];
			const modifiers = step["modifiers"];
			if (control === undefined) {
				return undefined;
			}
			return {
				type: "click",
				control,
				...(button === "right" || button === "middle" ? { mouse_button: button } : {}),
				...(typeof count === "number" && Number.isSafeInteger(count) && count > 1 && count <= 3
					? { click_count: count }
					: {}),
				...(Array.isArray(modifiers) &&
				modifiers.length > 0 &&
				modifiers.every((modifier) => MODIFIERS.has(modifier))
					? { modifiers: modifiers.map(String) }
					: {}),
			};
		}
		case "set_value":
			return control === undefined || step["value"] !== TEXT_SLOT
				? undefined
				: { type: "set_value", control, value: TEXT_SLOT };
		case "perform_secondary_action": {
			const action = step["action"];
			return control === undefined || typeof action !== "string" || !ACTION_NAME.test(action)
				? undefined
				: { type: "perform_secondary_action", control, action };
		}
		case "type_text":
			return step["text"] === TEXT_SLOT ? { type: "type_text", text: TEXT_SLOT } : undefined;
		case "clipboard_write":
			return step["text"] === TEXT_SLOT ? { type: "clipboard_write", text: TEXT_SLOT } : undefined;
		case "press_keys": {
			const keys = step["keys"];
			if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_ROUTE_STEPS) {
				return undefined;
			}
			const kept: string[] = [];
			for (const key of keys) {
				if (typeof key !== "string" || (key !== KEY_SLOT && routeKey(key) !== key)) {
					return undefined;
				}
				kept.push(key);
			}
			return { type: "press_keys", keys: kept };
		}
		case "invoke_menu": {
			const path = step["path"];
			const safe =
				Array.isArray(path) && path.every((title) => typeof title === "string") ? safeMenuPath(path) : undefined;
			return safe === undefined ? undefined : { type: "invoke_menu", path: safe };
		}
		default:
			return undefined;
	}
}

export function routeId(steps: readonly RouteStep[]): string {
	return createHash("sha256").update(JSON.stringify(steps)).digest("hex").slice(0, 8);
}

/** Higher is better: what worked counts once, what failed counts double. */
export function routeScore(route: Pick<KnownRoute, "ok" | "fail">): number {
	return route.ok - 2 * route.fail;
}

/** Whether a route has failed often enough, in a row or against its successes, to be forgotten. */
export function routeSpent(route: Pick<KnownRoute, "ok" | "fail" | "streak">): boolean {
	return route.streak >= ROUTE_DROP_STREAK || route.fail > route.ok + ROUTE_DROP_STREAK;
}
