import { AsyncLocalStorage } from "node:async_hooks";

export interface CursorOwner {
	readonly agentName: string;
	readonly sessionId: string;
	readonly parentAgentName?: string;
	/** What the cursor is doing (a worker's task), shown beside its name where cursors are labeled. */
	readonly purpose?: string;
}

/** Longest purpose shown on a cursor label; longer ones end with an ellipsis. */
const PURPOSE_LABEL_CHARACTERS = 48;
/** Longest harness name shown on a cursor label, as long as a custom harness name can be. */
const HARNESS_LABEL_CHARACTERS = 24;

function singleLineLabel(text: string, limit: number): string {
	// Only the start can be shown, so a long text is cut before any work; control and format characters (bidi
	// overrides, zero-width marks) become spaces so a label cannot disguise which worker it names.
	const clean = text
		.slice(0, limit * 8)
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	const characters = Array.from(clean);
	return characters.length <= limit ? clean : `${characters.slice(0, limit - 1).join("")}…`;
}

function purposeLabel(purpose: string): string {
	return singleLineLabel(purpose, PURPOSE_LABEL_CHARACTERS);
}

let cursorHarness: string | undefined;

/**
 * Names the agent harness this process serves ("Claude", "OmO", "Bop", "Hermes"). Every cursor it draws, its own and
 * each worker's, is labeled with it first, so a person watching several agents can tell whose hands are whose. Each
 * server process is one agent connection, so the name is the process's; a blank name removes it.
 */
export function setCursorHarness(name: string | undefined): void {
	const label = name === undefined ? "" : singleLineLabel(name, HARNESS_LABEL_CHARACTERS);
	cursorHarness = label === "" ? undefined : label;
}

export function currentCursorHarness(): string | undefined {
	return cursorHarness;
}

interface CursorContext {
	readonly identity?: string;
	readonly owner?: CursorOwner;
	/** What the session's own cursor (no owner) is doing; an owned cursor keeps its purpose on its owner. */
	readonly purpose?: string;
}

const cursorIdentity = new AsyncLocalStorage<CursorContext>();

export function withCursorIdentity<T>(identity: string, callback: () => T, owner?: CursorOwner): T {
	if (owner === undefined) return cursorIdentity.run({ identity }, callback);
	for (const name of [owner.agentName, owner.sessionId, owner.parentAgentName]) {
		if (
			name !== undefined &&
			(name.trim().length === 0 ||
				name.length > 128 ||
				Array.from(name).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))
		) {
			throw new TypeError(
				"Cursor owner names and session IDs must be nonempty, at most 128 characters, and contain no control characters.",
			);
		}
	}
	const purpose = owner.purpose === undefined ? undefined : purposeLabel(owner.purpose);
	const snapshot: CursorOwner = Object.freeze({
		agentName: owner.agentName.trim(),
		sessionId: owner.sessionId.trim(),
		...(owner.parentAgentName === undefined ? {} : { parentAgentName: owner.parentAgentName.trim() }),
		...(purpose === undefined || purpose === "" ? {} : { purpose }),
	});
	return cursorIdentity.run({ identity, owner: snapshot }, callback);
}

/**
 * Runs `callback` with `purpose` as what the current cursor is doing, keeping its identity and owner, so a hand's
 * intent labels the cursor that moves for it rather than starting another one. A blank purpose changes nothing.
 */
export function withCursorPurpose<T>(purpose: string, callback: () => T): T {
	const label = purposeLabel(purpose);
	if (label === "") return callback();
	const current = cursorIdentity.getStore();
	if (current?.identity !== undefined && current.owner !== undefined) {
		return withCursorIdentity(current.identity, callback, { ...current.owner, purpose: label });
	}
	return cursorIdentity.run({ ...current, purpose: label }, callback);
}

export function currentCursorPurpose(): string | undefined {
	const current = cursorIdentity.getStore();
	return current?.owner?.purpose ?? current?.purpose;
}

export function currentCursorIdentity(): string | undefined {
	return cursorIdentity.getStore()?.identity;
}

export function currentCursorOwner(): CursorOwner | undefined {
	return cursorIdentity.getStore()?.owner;
}

const contextClick = new AsyncLocalStorage<true>();

/**
 * Marks the input sent inside `callback` as a context click: picking a tool, size or color. A window several cursors
 * share replays a cursor's context clicks before it continues, after another cursor changed that state.
 */
export function withContextClick<T>(callback: () => T): T {
	return contextClick.run(true, callback);
}

export function inContextClick(): boolean {
	return contextClick.getStore() === true;
}
