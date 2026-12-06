import { chromeTitle } from "./privacy.js";
import type { WindowKind } from "./types.js";

/**
 * What the read after an action showed, as the guarded session already works it out. Window titles are passed only
 * for a dialog the action opened, and are filtered here before they become part of an effect.
 */
export interface ActionOutcome {
	/** The window the read moved to: a dialog the action opened, or where it returned once one closed. */
	readonly followed?:
		| {
				readonly reason: "dialog_opened" | "dialog_closed" | "window_closed";
				readonly role: string;
				readonly title?: string | undefined;
				readonly panel?: "open" | "save" | undefined;
		  }
		| undefined;
	readonly boundClosed?: "dialog_closed" | "window_closed" | undefined;
	/** Windows the action opened that the read did not follow; `helper` is one that belongs to another window. */
	readonly opened?: readonly { readonly helper: boolean }[] | undefined;
	readonly closed?: number | undefined;
	readonly valueVerified?: boolean | undefined;
	readonly changed?: boolean | undefined;
	/** The call's expect held (true) or did not (false); undefined when it had none. */
	readonly verified?: boolean | undefined;
	/** The action read its own effect back: a value written, a file saved, the clipboard changed, a selection set. */
	readonly confirmed?: boolean | undefined;
	/** From just before the input went out to the end of the read that showed the outcome. */
	readonly elapsedMs?: number | undefined;
}

/** "popup" is a popover or a menu: a window that belongs to another, which the session cannot tell apart. */
const OPENED_KINDS: ReadonlySet<string> = new Set(["sheet", "dialog", "panel", "popup", "window"]);
const CLOSED_KINDS: ReadonlySet<string> = new Set(["dialog", "window"]);
const PLAIN_EFFECTS: ReadonlySet<string> = new Set(["sets_value", "changes", "none"]);

export function dialogKind(role: string, panel?: "open" | "save"): WindowKind {
	if (panel !== undefined) {
		return "panel";
	}
	if (role === "AXSheet") {
		return "sheet";
	}
	return role === "AXPopover" ? "popover" : "dialog";
}

/** The window kind an effect says was opened, with the title when the effect carries one. */
export function openedKind(effect: string): { readonly kind: WindowKind; readonly title?: string } | undefined {
	const [verb, kind, ...title] = effect.split(":");
	if (verb !== "opens") {
		return undefined;
	}
	if (kind === "popup") {
		return { kind: "popover" };
	}
	if (kind !== "sheet" && kind !== "dialog" && kind !== "panel") {
		return undefined;
	}
	return { kind, ...(title.length === 0 ? {} : { title: title.join(":") }) };
}

/**
 * The effects an outcome amounts to, most telling first. `titled` decides whether a dialog's title may be kept; an
 * effect whose title is refused is kept without it.
 */
export function effectsOf(outcome: ActionOutcome, titled: (title: string) => string | undefined): string[] {
	const effects: string[] = [];
	const followed = outcome.followed;
	if (followed?.reason === "dialog_opened") {
		const title = followed.title === undefined ? undefined : titled(followed.title);
		effects.push(`opens:${dialogKind(followed.role, followed.panel)}${title === undefined ? "" : `:${title}`}`);
	} else if (followed !== undefined) {
		effects.push(followed.reason === "dialog_closed" ? "closes:dialog" : "closes:window");
	} else if (outcome.boundClosed !== undefined) {
		effects.push(outcome.boundClosed === "dialog_closed" ? "closes:dialog" : "closes:window");
	}
	for (const window of outcome.opened ?? []) {
		effects.push(window.helper ? "opens:popup" : "opens:window");
	}
	if ((outcome.closed ?? 0) > 0 && !effects.some((effect) => effect.startsWith("closes:"))) {
		effects.push("closes:window");
	}
	if (outcome.valueVerified === true) {
		effects.push("sets_value");
	}
	if (effects.length === 0) {
		effects.push(outcome.changed === true ? "changes" : "none");
	}
	return [...new Set(effects)];
}

/** The effect as it may be stored: a known verb and kind, and a title only when it passes the title filter. */
export function sanitizeEffect(effect: string): string | undefined {
	if (PLAIN_EFFECTS.has(effect)) {
		return effect;
	}
	const [verb, kind, ...rest] = effect.split(":");
	if (kind === undefined) {
		return undefined;
	}
	if (verb === "closes") {
		return rest.length === 0 && CLOSED_KINDS.has(kind) ? effect : undefined;
	}
	if (verb !== "opens" || !OPENED_KINDS.has(kind)) {
		return undefined;
	}
	if (rest.length === 0) {
		return effect;
	}
	const title = chromeTitle(rest.join(":"));
	return title === undefined ? undefined : `opens:${kind}:${title}`;
}

/** An effect in the words the `known` section uses: "opens sheet Save (~240 ms)". */
export function describeEffect(effect: string, appearMs?: number): string {
	if (effect === "sets_value") {
		return "sets its value";
	}
	if (effect === "changes") {
		return "changes this window";
	}
	if (effect === "none") {
		return "no visible change";
	}
	const [verb, kind, ...title] = effect.split(":");
	const what = kind === "popup" ? "a popover or menu" : kind;
	const words = [verb, what, ...(title.length === 0 ? [] : [title.join(":")])].join(" ");
	return appearMs === undefined ? words : `${words} (~${Math.round(appearMs)} ms)`;
}
