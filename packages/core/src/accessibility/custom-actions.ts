/**
 * How an app lists a custom action (NSAccessibilityCustomAction) among an element's action names: the action's whole
 * description, with a target and selector nobody outside the app can use. Reminders lists four such lines on every
 * row, each twice, which was most of what a row cost to read.
 */
const CUSTOM_ACTION = /^Name:(.+)\nTarget:.*\nSelector:.*$/s;

function customActionName(listed: string): string | undefined {
	const name = CUSTOM_ACTION.exec(listed)?.[1]?.trim();
	return name === undefined || name === "" ? undefined : name;
}

/** An element's action names for a reader: a custom action is its name, and a name listed twice is given once. */
export function readableActionNames(listed: readonly string[]): string[] {
	return [...new Set(listed.map((name) => customActionName(name) ?? name))];
}

/**
 * The accessibility name of `action`, given the readable names its element was observed with. The element table shows
 * an action without its AX prefix (Raise, ShowMenu, Press), so that is how a caller names it, and whatever is decided
 * on an action's name is decided on this one: named as shown, Raise was not refused in background delivery and a menu
 * opened without the check on the person's presence. A name the element lists as given (a custom action's) is kept,
 * and so is one that is no action name at all (select, select_add).
 */
export function observedActionName(observed: readonly string[], action: string): string {
	return action.startsWith("AX") || observed.includes(action) || !/^[A-Z]/.test(action) ? action : `AX${action}`;
}

/** The name the app lists the custom action `readable` under, which is the one it performs; undefined for any other. */
export function listedActionFor(listed: readonly string[], readable: string): string | undefined {
	return listed.find((name) => customActionName(name) === readable);
}
