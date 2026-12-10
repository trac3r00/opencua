import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NO_CHANGE_LIST_NOTE, OMITTED_ELEMENTS_NOTE, idList } from "./tool-result.js";

/**
 * Compact replies, for a model. A model carries every reply on every later turn, and most of a reply was what it
 * already held: the same notes, the same windows, the same tree. Three rules decide what is left out, and none of
 * them loses a fact:
 *
 * 1. derivable: the value is fixed, or another field of the same reply says it (`paused` beside a missing token);
 * 2. already sent: this connection was sent the same value for the same thing and it has not changed since. A value
 *    that changes is sent again, and one that goes away is sent as empty;
 * 3. prose: a note that explains a field is sent when the field first shows, and again after
 *    {@link REPEAT_AFTER_REPLIES} replies, in case the client has dropped the reply that carried it.
 *
 * `observation_token` is never touched, and neither is anything a refusal, an escalation or an untrusted-content
 * warning says. A field this module does not know passes through as it is.
 */

type Payload = Record<string, unknown>;

/** The tool a reply answers and the arguments it was called with. */
export interface ReplyCall {
	readonly name: string;
	readonly args: Readonly<Payload>;
}

/** A note or an unchanged fact is sent again once this many replies have gone by without it. */
export const REPEAT_AFTER_REPLIES = 40;

/** A tree is sent as its changed rows only while they are at most this share of the whole tree's bytes. */
const MAX_DELTA_SHARE = 0.5;

/** The notes that explain a field: each is the same text whenever it shows. */
const NOTE_KEYS = [
	"note",
	"appOnlyNote",
	"systemPromptNote",
	"system_prompt_note",
	"overlayNote",
	"out_of_view_note",
	"repeated_rows_note",
	"windowlessNote",
	"unboundWindowNote",
	"windowOffscreenNote",
	"axNote",
	"screenshotNote",
	"windowContentNote",
	"vm_note",
	"space_note",
	"hidden_note",
	"outcome_note",
	"element_columns",
] as const;

/** What says how a window's image maps to the screen: its size and format, its display, and the mapping itself. */
const IMAGE_FACTS = [
	"screenshotWidth",
	"screenshotHeight",
	"screenshotMimeType",
	"windowDisplayId",
	"windowDisplayIds",
	"visual_context",
] as const;

/** What a compact get_capabilities keeps: the state of this Mac a task depends on. `detail=true` sends the rest. */
const CAPABILITY_ESSENTIALS = ["permissions", "approval", "advice"] as const;

interface SentTree {
	/** The token of the reply that carried the whole tree. */
	readonly token: string;
	/** The row each element is listed in, by its id: a row that stands for several elements is under each of theirs. */
	readonly rows: ReadonlyMap<string, string>;
	/** The newest reply about this tree: its token, and the rows it stood for. */
	last: { readonly token: string; readonly rows: string };
}

/**
 * What an agent called get_capabilities for before a task: how input is delivered, and whether the person is at the
 * Mac (then an action that would show on their screen is refused). An observation carries it when first read and
 * again when it changes, so that call is not needed.
 */
export type SessionFacts = () => Payload;

/** What one connection has been sent, so a reply can leave it out. */
export class ReplyLedger {
	private replies = 0;
	private readonly said = new Map<string, number>();
	private readonly facts = new Map<string, { readonly value: string; readonly at: number }>();
	readonly trees = new Map<string, SentTree>();

	constructor(readonly sessionFacts?: SessionFacts) {}

	nextReply(): void {
		this.replies += 1;
	}

	/** Whether `note` is due: not said yet, or not for {@link REPEAT_AFTER_REPLIES} replies. Saying it is recorded. */
	say(note: string): boolean {
		const last = this.said.get(note);
		if (last !== undefined && this.replies - last < REPEAT_AFTER_REPLIES) {
			return false;
		}
		this.said.set(note, this.replies);
		return true;
	}

	/**
	 * Whether `value` is news for `key`: it differs from what was last sent, or that was sent too long ago. A key
	 * never sent counts as holding `empty`, so the first reply does not announce that nothing is there.
	 */
	news(key: string, value: unknown, empty = "null"): boolean {
		const now = JSON.stringify(value ?? null);
		const sent = this.facts.get(key);
		if (sent === undefined ? now === empty : sent.value === now && this.replies - sent.at < REPEAT_AFTER_REPLIES) {
			return false;
		}
		this.facts.set(key, { value: now, at: this.replies });
		return true;
	}
}

function isRecord(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function drop(payload: Payload, keys: readonly string[]): void {
	for (const key of keys) {
		delete payload[key];
	}
}

function withoutAxPrefix(name: unknown): unknown {
	return typeof name === "string" && name.startsWith("AX") ? name.slice(2) : name;
}

/** `entry` without the keys that hold nothing: null, an empty string, an empty list. */
function withoutEmpty(entry: Payload): Payload {
	return Object.fromEntries(
		Object.entries(entry).filter(
			([, value]) =>
				value !== null && value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0),
		),
	);
}

function frameCell(frame: unknown): unknown {
	if (!isRecord(frame)) return frame;
	const { x, y, width, height } = frame;
	return [x, y, width, height].every((side) => typeof side === "number")
		? [x, y, width, height].map((side) => Math.round(Number(side))).join(",")
		: frame;
}

/** A control an action's diff names: what it is and its id, without the prefix every role and action shares. */
function compactControl(control: Payload): Payload {
	return withoutEmpty({
		...control,
		role: withoutAxPrefix(control["role"]),
		...(Array.isArray(control["actions"]) ? { actions: control["actions"].map(withoutAxPrefix) } : {}),
	});
}

/** An action's diff entries are controls without frames; an observation's own diff is rows or whole elements. */
function isCompactControl(entry: unknown): entry is Payload {
	return isRecord(entry) && "id" in entry && "role" in entry && !("frame" in entry);
}

/**
 * The diff an action answers with, each change said once: a changed control is its id, role and label with
 * `value: [before, after]`, instead of the whole control twice. Empty buckets are left out.
 */
function compactChanges(changes: Payload): Payload | undefined {
	const bucket = (name: string): readonly unknown[] => {
		const listed = changes[name];
		return Array.isArray(listed) ? listed : [];
	};
	const added = bucket("added").map((entry) => (isCompactControl(entry) ? compactControl(entry) : entry));
	const removed = bucket("removed").map((entry) => (isCompactControl(entry) ? compactControl(entry) : entry));
	const changed = bucket("changed").map((entry) => {
		if (!isRecord(entry) || !isCompactControl(entry["before"]) || !isCompactControl(entry["after"])) {
			return entry;
		}
		const { value: after, ...control } = entry["after"];
		const before = entry["before"]["value"];
		return { ...compactControl(control), ...(before === after ? {} : { value: [before ?? null, after ?? null] }) };
	});
	const listed = withoutEmpty({ added, removed, changed });
	return Object.keys(listed).length === 0 ? undefined : listed;
}

function count(summary: unknown, key: string): number {
	const value = isRecord(summary) ? summary[key] : undefined;
	return typeof value === "number" ? value : 0;
}

/** A step report worth reading: anything but a step that was sent as asked and said nothing more. */
function notableStep(step: unknown): step is Payload {
	if (!isRecord(step)) return true;
	const {
		step: _index,
		type: _type,
		input_dispatched: _sent,
		status,
		route: _route,
		delivery: _delivery,
		...more
	} = step;
	return status !== "dispatched" || Object.keys(more).length > 0;
}

function compactStepReport(step: Payload): Payload {
	const { input_dispatched: _sent, route, delivery, ...rest } = step;
	return rest["fallback"] === undefined ? rest : { ...rest, route, delivery };
}

/** A batch report: the counts, and only the steps that failed, were skipped, or have something to say. */
function compactRunSteps(report: Payload): Payload {
	const { steps, uiChanged: _changed, stoppedEarly, ...counts } = report;
	const notable = Array.isArray(steps) ? steps.filter(notableStep).map(compactStepReport) : [];
	return {
		...counts,
		...(stoppedEarly === true ? { stoppedEarly } : {}),
		...(notable.length === 0 ? {} : { steps: notable }),
	};
}

function compactSetFields(report: Payload): Payload {
	const { steps, uiChanged: _changed, stoppedEarly, inputDispatched: _sent, ...counts } = report;
	const open = Array.isArray(steps)
		? steps
				.filter((step) => !isRecord(step) || step["status"] !== "verified")
				.map((step) => {
					if (!isRecord(step)) return step;
					const { input_dispatched: _dispatched, ...rest } = step;
					return rest;
				})
		: [];
	return {
		...counts,
		...(stoppedEarly === true ? { stoppedEarly } : {}),
		...(open.length === 0 ? {} : { steps: open }),
	};
}

/** A written value that read back as asked says only that; one that did not says what the field holds instead. */
function compactSetValue(report: Payload): Payload {
	const { element_index: _element, requested_value: _requested, observed_value, ...rest } = report;
	return rest["verified"] === true ? rest : { ...rest, observed_value };
}

/** A match or a near miss: its id, what it is and where, without the ranking's own numbers. */
function compactMatch(match: unknown): unknown {
	if (!isRecord(match) || !("element_index" in match) || !("frame" in match)) return match;
	const { matched_by: _by, score: _score, frame, ...rest } = match;
	return { ...compactControl(rest), frame: frameCell(frame) };
}

/** The ids of the elements a row lists: one, or for a row that stands for several a list in which `a-b` is a range. */
function rowIds(row: string): string[] {
	const tab = row.indexOf("\t");
	const cell = tab === -1 ? row : row.slice(0, tab);
	if (!/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)+$|^\d+-\d+$/.test(cell)) return [cell];
	return cell.split(",").flatMap((part) => {
		const [first, last = first] = part.split("-").map(Number);
		return first === undefined || last === undefined || last < first || last - first > 10_000
			? [part]
			: Array.from({ length: last - first + 1 }, (_unused, index) => String(first + index));
	});
}

const FRAME_CELL = 4;

/**
 * How far a row's frame moved when that is all that changed in it (`dx,dy` for a centre, `dx,dy,dw,dh` for a whole
 * frame); undefined when anything else changed, or it has no frame to compare.
 */
function frameShift(before: string, after: string): string | undefined {
	const was = before.split("\t");
	const is = after.split("\t");
	if (was.length !== is.length || was.some((cell, index) => index !== FRAME_CELL && cell !== is[index])) {
		return undefined;
	}
	const from = (was[FRAME_CELL] ?? "").split(",").map(Number);
	const to = (is[FRAME_CELL] ?? "").split(",").map(Number);
	if (from.length !== to.length || (from.length !== 2 && from.length !== 4)) return undefined;
	const shift = to.map((side, index) => side - (from[index] ?? Number.NaN));
	return shift.every(Number.isSafeInteger) ? shift.join(",") : undefined;
}

function isRows(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((row) => typeof row === "string");
}

/** Whether the caller asked for a part of the tree, or for all of it in its own words: then every row is sent. */
function namesItsOwnRead(call: ReplyCall): boolean {
	return ["subtree_of", "max_elements", "element_format"].some((key) => call.args[key] !== undefined);
}

/**
 * A whole tree the connection already holds is not sent again. Unchanged, the reply names the token it came with
 * (`tree_unchanged_since`); changed a little, it carries the rows that differ from the last whole tree sent
 * (`element_rows_changed`, `element_ids_gone`, against `rows_changed_since`); otherwise the whole tree goes, and is
 * what later replies are compared with. A row is its id and everything about the element, so a row not listed is the
 * same element under the same id. A row that differs only in where it is (a list a row was added to moves every row
 * below it) is not listed again: `frames_moved` says how far, once for all the rows that moved that far.
 * `diff_only=false` always sends the whole tree.
 */
function compactTree(ledger: ReplyLedger, call: ReplyCall, state: Payload, out: Payload, token: string): void {
	const rows = state["element_rows"];
	if (
		!isRows(rows) ||
		state["elementsTruncated"] === true ||
		state["readTimedOut"] === true ||
		namesItsOwnRead(call)
	) {
		return;
	}
	const scope = `${String(state["pid"])}:${String(state["windowId"] ?? "app")}${state["appOnly"] === true ? ":menu" : ""}`;
	const joined = rows.join("\n");
	const sent = ledger.trees.get(scope);
	if (sent !== undefined && call.args["diff_only"] !== false) {
		if (sent.last.rows === joined) {
			// The token named is the reply that listed rows, never one that itself only said "unchanged".
			drop(out, ["element_rows", "element_columns"]);
			out["tree_unchanged_since"] = sent.last.token;
			return;
		}
		const current = new Set<string>();
		const changed: string[] = [];
		const moved = new Map<string, number[]>();
		for (const row of rows) {
			const ids = rowIds(row);
			for (const id of ids) current.add(id);
			const [only] = ids;
			const before = ids.length === 1 && only !== undefined ? sent.rows.get(only) : undefined;
			if (ids.every((id) => sent.rows.get(id) === row)) continue;
			const shift = before === undefined ? undefined : frameShift(before, row);
			const movedAlike = shift === undefined ? undefined : moved.get(shift);
			if (shift === undefined) {
				changed.push(row);
			} else if (movedAlike === undefined) {
				moved.set(shift, [Number(only)]);
			} else {
				movedAlike.push(Number(only));
			}
		}
		const gone = [...sent.rows.keys()].filter((id) => !current.has(id));
		const framesMoved = [...moved].map(([by, ids]) => ({ by, ids: idList(ids) }));
		const deltaBytes =
			changed.reduce((total, row) => total + row.length, 0) +
			gone.length * 6 +
			framesMoved.reduce((total, shift) => total + shift.by.length + shift.ids.length + 20, 0);
		if (deltaBytes <= joined.length * MAX_DELTA_SHARE) {
			drop(out, ["element_rows"]);
			out["rows_changed_since"] = sent.token;
			out["element_rows_changed"] = changed;
			if (framesMoved.length > 0) out["frames_moved"] = framesMoved;
			if (gone.length > 0) out["element_ids_gone"] = gone;
			sent.last = { token, rows: joined };
			return;
		}
	}
	ledger.trees.set(scope, {
		token,
		rows: new Map(rows.flatMap((row) => rowIds(row).map((id) => [id, row] as const))),
		last: { token, rows: joined },
	});
}

/** The frame space and coverage an observation has unless it says otherwise: a window's own pixels, no image, whole. */
function isUsualVisualContext(context: unknown): boolean {
	return (
		isRecord(context) &&
		context["image_available"] === false &&
		context["element_frame_space"] === "window-screenshot-pixels" &&
		(context["tree_coverage"] === "full" || context["tree_coverage"] === "diff-only") &&
		Object.keys(context).length === 3
	);
}

/**
 * A list that is sent when it changes: the first time it holds something and each time it differs. `carried` says
 * this kind of reply always lists it when there is something to list: only then does a reply without it mean it is
 * gone, which is said once as an empty list.
 */
function sendWhenChanged(
	ledger: ReplyLedger,
	key: string,
	out: Payload,
	field: string,
	carried: boolean,
	more: readonly string[] = [],
): void {
	const value = out[field];
	if (value === undefined && !carried) {
		return;
	}
	if (ledger.news(key, value ?? [], "[]")) {
		out[field] = value ?? [];
	} else {
		drop(out, [field, ...more]);
	}
}

/** One observation or action answer about an app. `token` is the reply's own, which a nested observation shares. */
function compactState(ledger: ReplyLedger, call: ReplyCall, state: Payload, token: string | undefined): Payload {
	const out: Payload = { ...state };
	const pid = String(state["pid"]);
	const scope = `${pid}:${String(state["windowId"] ?? "app")}`;
	drop(out, ["windowRef", "treeOmitted", "windowEvents", "query"]);
	if (!ledger.news(`app:${pid}`, [state["app"], state["bundleId"]])) drop(out, ["app", "bundleId", "pid"]);
	if (state["frontmost"] === false) drop(out, ["frontmost"]);
	if (state["axAvailable"] === true) drop(out, ["axAvailable"]);
	if (state["contentKind"] === "ax") drop(out, ["contentKind"]);
	if (state["appInstructions"] !== undefined && !ledger.news(`instructions:${pid}`, state["appInstructions"])) {
		drop(out, ["appInstructions"]);
	}
	if (state["mirroring"] !== undefined && !ledger.news(`mirroring:${scope}`, state["mirroring"])) {
		drop(out, ["mirroring"]);
	}
	if (state["windowBounds"] !== undefined && !ledger.news(`bounds:${scope}`, state["windowBounds"])) {
		drop(out, ["windowBounds"]);
	}
	const context = state["visual_context"];
	if (isRecord(context) && context["image_available"] === true) {
		// How an image's pixels map to the screen is the same for every image of a window that has not moved.
		if (
			!ledger.news(
				`image:${scope}`,
				IMAGE_FACTS.map((key) => state[key]),
			)
		)
			drop(out, IMAGE_FACTS);
	} else {
		drop(out, ["screenshotWidth", "screenshotHeight"]);
	}
	if (state["display"] !== undefined && !ledger.news("displays", [state["display"], state["displays"]])) {
		drop(out, ["display", "displays"]);
	}
	if (isUsualVisualContext(context)) drop(out, ["visual_context"]);

	// An observation or an action's whole read says how its frames map (visual_context); a targeting answer and an
	// action's bare diff do not, and they leave these lists out whatever is on screen.
	const whole = context !== undefined;
	sendWhenChanged(ledger, "prompts", out, "systemPrompts", whole, ["systemPromptNote"]);
	sendWhenChanged(ledger, `overlays:${scope}`, out, "overlays", whole, ["overlayNote"]);
	sendWhenChanged(ledger, `windows:${pid}`, out, "windowCandidates", whole && !("actionDispatched" in state), [
		"windowCandidatesOmitted",
	]);

	const summary = state["axChangeSummary"];
	const changes = isRecord(state["axChanges"]) ? compactChanges(state["axChanges"]) : undefined;
	const structural = count(summary, "added") + count(summary, "removed");
	drop(out, ["axChanges"]);
	if (changes !== undefined) out["changes"] = changes;
	if (changes !== undefined || structural + count(summary, "changed") === 0) drop(out, ["axChangeSummary"]);
	if (out["note"] === OMITTED_ELEMENTS_NOTE || out["note"] === NO_CHANGE_LIST_NOTE) drop(out, ["note"]);

	if ("effect" in state) {
		if (state["actionDispatched"] === true) drop(out, ["actionDispatched"]);
		if (state["observationStatus"] === "changed" || state["observationStatus"] === "unchanged") {
			drop(out, ["observationStatus"]);
		}
		drop(out, ["paused"]);
		if (state["needsExplicitObservation"] !== true) drop(out, ["needsExplicitObservation"]);
		const strong = state["effect"] === "confirmed" || state["effect"] === "observed_change";
		if (strong && state["fallback"] === undefined) drop(out, ["route", "delivery"]);
		const evidence = state["evidence"];
		if (Array.isArray(evidence)) {
			out["evidence"] = evidence.map((item) =>
				isRecord(item) && Object.keys(item).length === 1 ? item["kind"] : item,
			);
			if (evidence.length === 0) drop(out, ["evidence"]);
		}
		if (Array.isArray(state["new_windows"]) && state["new_windows"].length === 0) drop(out, ["new_windows"]);
	}
	if (isRecord(state["setValue"])) out["setValue"] = compactSetValue(state["setValue"]);
	if (isRecord(state["runSteps"])) out["runSteps"] = compactRunSteps(state["runSteps"]);
	if (isRecord(state["setFields"])) out["setFields"] = compactSetFields(state["setFields"]);
	const menu = state["invokeMenu"];
	if (
		isRecord(menu) &&
		menu["action"] === "AXPress" &&
		JSON.stringify(menu["resolvedPath"]) === JSON.stringify(call.args["path"])
	) {
		drop(out, ["invokeMenu"]);
	}
	for (const [key, value] of Object.entries(out)) {
		if (
			Array.isArray(value) &&
			value.some((entry) => isRecord(entry) && "element_index" in entry && "frame" in entry)
		) {
			out[key] = value.map(compactMatch);
		}
	}

	if (token !== undefined) compactTree(ledger, call, state, out, token);
	const session = token === undefined ? undefined : ledger.sessionFacts?.();
	if (session !== undefined && ledger.news("session", session)) out["session"] = session;
	const menuBar = state["menu_bar"];
	if (menuBar !== undefined && !ledger.news(`menu:${pid}`, menuBar)) {
		drop(out, ["menu_bar"]);
		out["menu_bar_unchanged"] = true;
	}
	for (const key of NOTE_KEYS) {
		const note = out[key];
		if (typeof note === "string" && !ledger.say(note)) drop(out, [key]);
	}
	return out;
}

/** Running apps as rows: an app is its name, bundle id and pid; when it was last used tells an agent nothing. */
function compactApps(apps: readonly unknown[]): Payload {
	const listed = apps.filter(isRecord);
	const front = listed.find((app) => app["isFrontmost"] === true);
	return {
		app_columns: "name\tbundleId\tpid",
		apps: listed.map((app) => `${String(app["name"])}\t${String(app["bundleId"])}\t${String(app["pid"])}`),
		...(front === undefined ? {} : { frontmost: front["name"] }),
	};
}

/**
 * A window as an agent picks one: its id, title and place, and what is in front of it. Its ref, pid, Space ids and
 * display say again what the id and the Spaces listing say. A list asked for one app is about that app only: the
 * Spaces of every display and the virtual machines are for a list of everything.
 */
function compactWindows(ledger: ReplyLedger, call: ReplyCall, listing: Payload): Payload {
	const oneApp = call.args["app"] !== undefined;
	const windows = Array.isArray(listing["windows"]) ? listing["windows"] : [];
	const out: Payload = {
		...listing,
		windows: windows.map((window) => {
			if (!isRecord(window)) return window;
			const {
				window_ref: _ref,
				pid: _pid,
				space_ids: _spaces,
				display: _display,
				bounds,
				space,
				visible_fraction,
				app,
				...rest
			} = window;
			return {
				...rest,
				...(oneApp ? {} : { app }),
				bounds: frameCell(bounds),
				...(space === "other" ? { space } : {}),
				...(visible_fraction === 1 ? {} : { visible_fraction }),
			};
		}),
	};
	if (oneApp) {
		drop(out, ["spaces"]);
		if (!windows.some((window) => isRecord(window) && window["vm"] !== undefined)) drop(out, ["vms", "vm_note"]);
	}
	sendWhenChanged(ledger, "prompts", out, "system_prompts", true, ["system_prompt_note"]);
	for (const key of NOTE_KEYS) {
		const note = out[key];
		if (typeof note === "string" && !ledger.say(note)) drop(out, [key]);
	}
	return out;
}

/** The capability report without its standing guide: what is true of this Mac now. `detail=true` asks for all of it. */
function compactCapabilities(call: ReplyCall, report: Payload): Payload {
	if (call.args["detail"] === true) return report;
	const server = isRecord(report["server"]) ? report["server"] : {};
	const session = isRecord(report["session"]) ? report["session"] : {};
	const delivery = isRecord(report["delivery"]) ? report["delivery"] : {};
	const stop = isRecord(report["stop"]) ? report["stop"] : {};
	const spaces = isRecord(report["spaces"]) ? report["spaces"] : undefined;
	const vms = isRecord(report["vms"]) ? report["vms"] : undefined;
	return {
		server: { version: server["version"], toolset: server["toolset"] },
		delivery: delivery["mode"],
		session,
		stopped: stop["stopped"] === true,
		...Object.fromEntries(CAPABILITY_ESSENTIALS.flatMap((key) => (key in report ? [[key, report[key]]] : []))),
		...(spaces === undefined ? {} : { spaces: spaces["displays"] }),
		...(vms === undefined || !Array.isArray(vms["running"]) || vms["running"].length === 0
			? {}
			: { vms: vms["running"] }),
		more: "detail=true adds the standing guide: system UI, Spaces, virtual machines, workers",
	};
}

/**
 * A failure says each thing once: `disposition` repeats `retry` and `suggestion`, and holds whether input went out
 * (`input`) and what the refusal measured (`evidence`). `withToken`: the reply carries a live token, so nothing more
 * has to be observed.
 */
function compactFailure(out: Payload, withToken: boolean): void {
	const disposition = out["disposition"];
	if (isRecord(disposition)) {
		if (disposition["delivery"] !== undefined) out["input"] = disposition["delivery"];
		if (disposition["evidence"] !== undefined) out["evidence"] = disposition["evidence"];
		drop(out, ["disposition"]);
	}
	drop(out, ["paused"]);
	if (out["effect"] === "refused") drop(out, ["actionDispatched", "route", "delivery"]);
	if (Array.isArray(out["evidence"]) && out["evidence"].length === 0) drop(out, ["evidence"]);
	if (withToken || out["needsExplicitObservation"] !== true) drop(out, ["needsExplicitObservation"]);
}

/**
 * One reply's JSON, compact. `ledger` is what its connection was sent before; the reply is recorded in it. `failed`
 * is the result's own error flag: only then is the answer read as a failure.
 */
export function compactReply(ledger: ReplyLedger, call: ReplyCall, payload: unknown, failed = false): unknown {
	ledger.nextReply();
	if (Array.isArray(payload)) {
		return call.name === "list_apps" ? compactApps(payload) : payload;
	}
	if (!isRecord(payload)) {
		return payload;
	}
	const token = typeof payload["observation_token"] === "string" ? payload["observation_token"] : undefined;
	const { observation_token: _token, timing_ms: _timing, element_ref_format: _refs, observation, ...body } = payload;
	const out: Payload =
		typeof body["pid"] === "number" && typeof body["app"] === "string"
			? compactState(ledger, call, body, token)
			: call.name === "list_windows" && Array.isArray(body["windows"])
				? compactWindows(ledger, call, body)
				: call.name === "get_capabilities" && isRecord(body["server"])
					? compactCapabilities(call, body)
					: { ...body };
	if (call.name === "open_app") {
		if (out["activated"] === false) drop(out, ["activated"]);
		if (out["windowReady"] === true) drop(out, ["windowReady"]);
	}
	if (isRecord(observation)) {
		out["observation"] = compactState(ledger, { name: "get_app_state", args: {} }, observation, token);
	}
	if (failed) compactFailure(out, token !== undefined);
	else if (token !== undefined) drop(out, ["needsExplicitObservation", "paused"]);
	return token === undefined ? out : { observation_token: token, ...out };
}

function jsonOf(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** `result` with its JSON answer compact; text that is no JSON, and every image, pass as they are. */
export function compactToolResult(ledger: ReplyLedger, call: ReplyCall, result: CallToolResult): CallToolResult {
	let answer = -1;
	for (let index = result.content.length - 1; index >= 0 && answer === -1; index -= 1) {
		const item = result.content[index];
		const parsed = item?.type === "text" ? jsonOf(item.text) : undefined;
		if (typeof parsed === "object" && parsed !== null) answer = index;
	}
	const item = result.content[answer];
	if (item?.type !== "text") {
		return result;
	}
	const payload = jsonOf(item.text);
	const compact = compactReply(ledger, call, payload, result.isError === true);
	const said = isRecord(payload) ? payload["error"] : undefined;
	const content = result.content.flatMap((entry, index): CallToolResult["content"] => {
		if (index === answer) return [{ type: "text", text: JSON.stringify(compact) }];
		if (entry.type !== "text") return [entry];
		// The timing of a reply that is a list rides as its own text, and a refused argument is said in plain text before
		// the same words in the answer: neither tells a model anything the answer does not.
		const other = jsonOf(entry.text);
		const timingOnly = isRecord(other) && Object.keys(other).join() === "timing_ms";
		return timingOnly || entry.text === said ? [] : [entry];
	});
	return { ...result, content };
}

/** Answer every tools/call compactly on this server's one connection (see the rules at the top of this file). */
export function installReplyEconomy(server: McpServer, sessionFacts?: SessionFacts): void {
	const ledger = new ReplyLedger(sessionFacts);
	const original = server.server.setRequestHandler.bind(server.server);
	server.server.setRequestHandler = (schema, handler) =>
		original(schema, async (request, extra) => {
			const result = await handler(request, extra);
			if (request.method !== "tools/call") return result;
			const parsed = CallToolResultSchema.safeParse(result);
			if (!parsed.success) return result;
			const args = request.params["arguments"];
			const call = { name: String(request.params["name"]), args: isRecord(args) ? args : {} };
			return { ...result, ...compactToolResult(ledger, call, parsed.data) };
		});
}
