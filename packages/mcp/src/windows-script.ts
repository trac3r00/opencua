/**
 * run_script on a Windows host. The agent's JavaScript runs in the same worker sandbox as on macOS
 * (script-worker.ts over script-protocol.ts); this module answers the worker's calls by calling the Windows MCP tool
 * handlers through `call`. It owns what a run keeps between those calls: each window's live observation token and each
 * handle's window binding, both gone when the run ends.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { layoutSpaces } from "@opencua/core/windows";
import { z } from "zod";
import type {
	CallError,
	HostMessage,
	ScriptOutcome,
	WindowSelector,
	WorkerMessage,
	WorkerTarget,
} from "./script-protocol.js";
import type { WindowsSession } from "./windows-session.js";
import { frameReceipt, matchesWindowFrame } from "./windows-steps.js";
import { windowQuery } from "./windows-window-query.js";

const MAX_CODE_LENGTH = 20_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_FIND_RESULTS = 25;
const MAX_BATCH_STEPS = 20;
/** A runaway script exhausts its own heap, not the server's. */
const WORKER_HEAP_MB = 256;
/** The handlers that only read: a run made only of these (and refusals) sent nothing. */
const READ_TOOLS: ReadonlySet<string> = new Set([
	"get_app_state",
	"find_elements",
	"verify_state",
	"list_windows",
	"list_apps",
	"list_displays",
	"run_applescript",
]);
/** Steps that name no element of an earlier read, so they may run on an observation the host makes for them. */
const SELF_TARGETING_STEPS: ReadonlySet<string> = new Set([
	"wait_for",
	"type_text",
	"press_keys",
	"invoke_menu",
	"set_window_frame",
	"clipboard_write",
	"open_url",
]);
const OBSERVE_FIELDS: Readonly<Record<string, string>> = {
	appOnly: "app_only",
	diffOnly: "diff_only",
	maxElements: "max_elements",
	includeMenuBar: "include_menu_bar",
	subtreeOf: "subtree_of",
	elementFormat: "element_format",
};
/** Accepted for scripts written for macOS; `call` answers with data only, so no image can come back. */
const IGNORED_OBSERVE_OPTIONS: ReadonlySet<string> = new Set([
	"profile",
	"includeScreenshot",
	"include_screenshot",
	"visibleOnly",
	"visible_only",
]);
const QUERY_FIELDS: Readonly<Record<string, string>> = {
	role: "role",
	label: "label",
	label_contains: "label_contains",
	labelContains: "label_contains",
	value_contains: "value_contains",
	valueContains: "value_contains",
	text: "text",
};

const RUN_SCRIPT_DESCRIPTION = `Run trusted async JavaScript with guarded actions on Windows apps; no persistent state or require/process/import (not a security sandbox).
const app=apple.app("Notepad",{window:"title or window_id"}); await apple.apps(); await apple.windows("App"). Window title must match uniquely.
app.observe(options); app.find(query); app.click(target|{x,y},options); app.setValue(target,value); app.type(text); app.press(keys); app.menu(path); app.scroll(target,direction,pages); app.drag(from,to,options).
app.reveal(query,{scrollWithin,maxPages,direction,vision:"auto"}) searches without pressing the target. Use scrollWithin to limit matches to one observed scroll area. Auto tries UI Automation first, then local window OCR where UIA lacks text. OCR is for text-only reveal or a single left click. Use vision:"off" for UIA only or "only" for OCR only.
Targets are observed ids or unique queries {role,label,label_contains,value_contains,text,index}. IDs/coordinates need observe/find first; queries and keyboard/menu actions observe themselves.
app.waitFor(target|{window_title},options); app.verify(checks,options); app.step(step); app.batch(steps,options); app.chain(steps) (fast pace); app.hands({keyboard:[steps],pointer:[steps]}|{chunks:[...]}).
apple.arrange([a,b]) tiles windows in the work area; then use Promise.all. apple.cleanUp({keep}) restores moved windows and requests exit for this connection's own background launches.
apple.spaces().active(), displays(), layout() list desktops of accessible windows, not empty desktops. show(windowId) only confirms a current desktop; it never switches.
apple.osascript('tell application "Editor" to get name of every window') translates literal window queries only; no script interpreter.
Refusals and failed actions throw ScriptActionError (error.refused, error.payload); read_only forbids mutations. Timeout or cancellation stops input. Returns {ok,value,log,actions}.`;

type ToolPayload = Record<string, unknown>;
type StepObject = Record<string, unknown>;
type WorkerCall = Extract<WorkerMessage, { readonly type: "call" }>;

/** One Windows MCP tool handler call with macOS field names; rejects when the handler answers with an error. */
export type WindowsToolCall = (name: string, args: ToolPayload, signal: AbortSignal) => Promise<ToolPayload>;

interface Rect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

interface ActionRecord {
	readonly n: number;
	readonly app: string;
	readonly kind: string;
	readonly ms: number;
	readonly status: string;
}

interface AppTarget {
	readonly app: string;
	readonly window: WindowSelector | undefined;
	/** The id `window` resolved to; a title is resolved once and the handle keeps that window for the run. */
	windowId: number | undefined;
}

interface LiveObservation {
	readonly token: string;
	readonly pid: number | undefined;
	readonly windowId: number | undefined;
	readonly bounds: Rect | undefined;
}

interface MovedWindow {
	readonly app: string;
	readonly pid: number;
	readonly windowId: number;
	readonly original: Rect;
	readonly placed: Rect;
}

interface RunContext {
	readonly call: WindowsToolCall;
	readonly cleanUpApps: WindowsSession["cleanUpApps"] | undefined;
	readonly signal: AbortSignal;
	readonly readOnly: boolean;
	/**
	 * Where each window a script moved was before, by window id. It outlives a run, as the macOS ledger does, so
	 * the script that ends a task can put back what an earlier one arranged. Failed restores remain retryable.
	 */
	readonly moved: Map<number, MovedWindow>;
}

interface Dispatch {
	readonly kind: string;
	readonly tool: string;
	readonly args: ToolPayload;
	/** The handle whose observation this call renews; absent for a listing, which observes nothing. */
	readonly target?: AppTarget;
}

interface StepRun {
	readonly target: AppTarget;
	readonly kind: string;
	readonly steps: readonly StepObject[];
	readonly options?: unknown;
	readonly pace?: unknown;
}

class ScriptActionError extends Error {
	readonly kind: string;
	readonly payload: unknown;
	readonly refused: string | undefined;

	constructor(
		message: string,
		details: { readonly kind: string; readonly payload?: unknown; readonly refused?: string },
	) {
		super(message);
		this.name = "ScriptActionError";
		this.kind = details.kind;
		this.payload = details.payload;
		this.refused = details.refused;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(source: unknown, key: string): unknown {
	return isRecord(source) ? source[key] : undefined;
}

function defined(entries: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

function rectFrom(value: unknown): Rect | undefined {
	const [x, y, width, height] = ["x", "y", "width", "height"].map((key) => pick(value, key));
	return typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number"
		? { x, y, width, height }
		: undefined;
}

function invalid(message: string): ScriptActionError {
	return new ScriptActionError(message, { kind: "invalid-argument", refused: "invalid-argument" });
}

function stopped(): ScriptActionError {
	return new ScriptActionError("run_script was stopped; no further actions are dispatched", {
		kind: "aborted",
		refused: "aborted",
	});
}

function describeTarget(target: AppTarget): string {
	return target.window === undefined ? target.app : `${target.app} window ${JSON.stringify(target.window)}`;
}

/**
 * Where a handle's live observation is kept: one per window it is bound to, and one per app for handles that follow
 * the app's focused window. Two windows of one app so never spend or overwrite each other's token.
 */
function liveKey(target: AppTarget): string {
	return `${target.app.toLowerCase()}|${target.window === undefined ? "focused" : String(target.windowId)}`;
}

/** Steps that act on ids or coordinates from a specific observation must not run on a silently refreshed one. */
function needsObservedIds(step: StepObject): boolean {
	if (SELF_TARGETING_STEPS.has(String(step["type"]))) {
		return false;
	}
	const described = step["target"] !== undefined || step["control"] !== undefined;
	return !described || typeof pick(step["find"], "scroll_within") === "string";
}

function stepObject(raw: unknown): StepObject {
	if (!isRecord(raw) || typeof raw["type"] !== "string") {
		throw invalid("a step is an object with a type, such as {type:'click', element_index:'9'}");
	}
	return raw;
}

function observeArgs(options: unknown): ToolPayload {
	const wireNames = new Set(Object.values(OBSERVE_FIELDS));
	const args: ToolPayload = {};
	for (const [key, value] of Object.entries(isRecord(options) ? options : {})) {
		const name = OBSERVE_FIELDS[key] ?? (wireNames.has(key) ? key : undefined);
		if (name !== undefined) {
			args[name] = value;
		} else if (!IGNORED_OBSERVE_OPTIONS.has(key)) {
			throw invalid(
				`unknown observe option ${JSON.stringify(key)}; valid keys: ${Object.keys(OBSERVE_FIELDS).join(", ")}`,
			);
		}
	}
	return args;
}

function queryArgs(query: unknown): ToolPayload {
	const fields: ToolPayload = {};
	for (const [from, to] of Object.entries(QUERY_FIELDS)) {
		const value = pick(query, from);
		if (typeof value === "string") {
			fields[to] = value;
		}
	}
	return fields;
}

function expectArgs(source: unknown): ToolPayload {
	const checks = pick(source, "checks");
	if (checks !== undefined && !Array.isArray(checks)) {
		throw invalid("verify checks must be an array of {element_index or target, exists?, value?, label?}");
	}
	const list = Array.isArray(checks)
		? checks.map((check: unknown) => {
				const index = pick(check, "element_index") ?? pick(check, "elementIndex");
				const target = pick(check, "target");
				return defined({
					element_index: index === undefined ? undefined : String(index),
					target: target === undefined ? undefined : queryArgs(target),
					exists: pick(check, "exists"),
					value: pick(check, "value"),
					label: pick(check, "label"),
				});
			})
		: undefined;
	return defined({
		checks: list,
		window_title: pick(source, "windowTitle") ?? pick(source, "window_title"),
		timeout_ms: pick(source, "timeoutMs") ?? pick(source, "timeout_ms"),
	});
}

function expectOption(options: unknown): ToolPayload {
	const expect = pick(options, "expect");
	return expect === undefined ? {} : { expect: expectArgs(expect) };
}

class WindowsScriptRun {
	readonly actions: ActionRecord[] = [];
	readonly logLines: string[] = [];
	logDropped = 0;
	lastFailure: ActionRecord | undefined;
	mayHaveSent = false;
	private readonly live = new Map<string, LiveObservation>();
	private readonly targets = new Map<number, AppTarget>();
	private readonly tails = new Map<string, Promise<void>>();

	constructor(private readonly context: RunContext) {}

	async perform(call: WorkerCall): Promise<unknown> {
		const [first, second] = call.args;
		const target = (): AppTarget => this.targetFor(call.target);
		switch (call.method) {
			case "apps":
				return await this.queue("*", () => this.dispatch({ kind: "list_apps", tool: "list_apps", args: {} }));
			case "windows": {
				const app = typeof first === "string" ? first : undefined;
				return await this.queue(app ?? "*", () => this.listWindows(app));
			}
			case "observe":
				return await this.queue(target().app, () => this.observe(target(), observeArgs(first)));
			case "find":
				return await this.find(target(), first, second);
			case "step":
			case "batch":
			case "chain":
				return await this.steps(target(), call.method, call.args);
			case "hands":
				return await this.hands(target(), first, second);
			case "verify":
				return await this.verify(target(), first, second);
			case "visibleFrames":
				return await this.displayFrames();
			case "spacesActive":
			case "spacesDisplays":
			case "spacesLayout":
			case "spacesShow":
				return await this.spaces(call.method, first);
			case "cleanUp":
				return await this.cleanUp(first);
			case "osascript": {
				const action = { app: "*", kind: "osascript" };
				if (this.context.readOnly)
					throw this.refuse(action, "read-only", "osascript is refused in a read-only run");
				const language = pick(second, "language");
				const query = windowQuery(first, language);
				if (!query || pick(second, "args") !== undefined) {
					throw this.refuse(action, "unsupported-on-windows", "Windows translates literal window queries only");
				}
				const args = defined({
					source: first,
					language,
					timeout_ms: pick(second, "timeoutMs") ?? pick(second, "timeout_ms"),
				});
				return await this.queue(query.app, () =>
					this.dispatch({ kind: "osascript", tool: "run_applescript", args }),
				);
			}
			case "dockObserve":
			case "dockAct":
			case "terminalRun":
			case "terminalRead":
			case "menubarObserve":
			case "menubarPress":
				throw this.refuse(
					{ app: "*", kind: call.method },
					"unsupported-on-windows",
					`${call.method} drives a macOS surface; on Windows run_script has apple.app, apps, windows, arrange and cleanUp`,
				);
			default:
				throw new Error(`Unhandled script call method: ${call.method satisfies never}`);
		}
	}

	private targetFor(spec: WorkerTarget | undefined): AppTarget {
		if (spec === undefined) {
			throw invalid("this call needs an app handle");
		}
		const known = this.targets.get(spec.id);
		if (known !== undefined) {
			return known;
		}
		const created: AppTarget = {
			app: spec.app,
			window: spec.window,
			windowId: typeof spec.window === "number" ? spec.window : undefined,
		};
		this.targets.set(spec.id, created);
		return created;
	}

	private note(entry: Omit<ActionRecord, "n">): ActionRecord {
		const action = { n: this.actions.length + 1, ...entry };
		this.actions.push(action);
		return action;
	}

	/** An action refused before any handler was called: recorded, and returned for the caller to throw. */
	private refuse(action: { readonly app: string; readonly kind: string }, refused: string, message: string): Error {
		this.lastFailure = this.note({ ...action, ms: 0, status: `refused:${refused}` });
		return new ScriptActionError(message, { kind: "refused", refused });
	}

	/** One queue per app, so different apps overlap while one app's actions stay in order. */
	private queue<T>(app: string, work: () => Promise<T>): Promise<T> {
		const key = app.toLowerCase();
		const next = (this.tails.get(key) ?? Promise.resolve()).then(() => {
			if (this.context.signal.aborted) {
				throw stopped();
			}
			return work();
		});
		this.tails.set(
			key,
			next.then(
				() => undefined,
				() => undefined,
			),
		);
		return next;
	}

	/** The one place a handler is called: never once the run was stopped, and each answer renews its handle's token. */
	private async dispatch(request: Dispatch): Promise<ToolPayload> {
		const { signal } = this.context;
		if (signal.aborted) {
			throw stopped();
		}
		const { kind, tool, args, target } = request;
		const appArg = args["app"];
		const app = target?.app ?? (typeof appArg === "string" ? appArg : "*");
		const startedAt = Date.now();
		const reads = READ_TOOLS.has(tool);
		if (!reads) {
			this.mayHaveSent = true;
		}
		let payload: ToolPayload;
		try {
			payload = await this.context.call(tool, args, signal);
		} catch (error: unknown) {
			if (target !== undefined) {
				this.live.delete(liveKey(target));
			}
			this.lastFailure = this.note({ app, kind, ms: Date.now() - startedAt, status: "error" });
			throw new ScriptActionError(error instanceof Error ? error.message : String(error), { kind: "error" });
		}
		if (target !== undefined) {
			this.renew(target, payload);
		}
		if (payload["ok"] === false && !reads) {
			this.lastFailure = this.note({ app, kind, ms: Date.now() - startedAt, status: "failed" });
			const message = [payload["message"], payload["error"]].find((text) => typeof text === "string");
			throw new ScriptActionError(typeof message === "string" ? message : `${kind} did not complete`, {
				kind: "failed",
				payload,
			});
		}
		this.note({ app, kind, ms: Date.now() - startedAt, status: "ok" });
		return payload;
	}

	private renew(target: AppTarget, payload: ToolPayload): void {
		const key = liveKey(target);
		const token = payload["observation_token"];
		if (typeof token !== "string") {
			this.live.delete(key);
			return;
		}
		const windowId = payload["window_id"];
		this.live.set(key, {
			token,
			pid: typeof payload["pid"] === "number" ? payload["pid"] : undefined,
			windowId: typeof windowId === "number" ? windowId : undefined,
			bounds: rectFrom(payload["window_bounds"]),
		});
	}

	private async listWindows(app: string | undefined): Promise<(ToolPayload & { window_id: number; title: string })[]> {
		const payload = await this.dispatch({ kind: "list_windows", tool: "list_windows", args: defined({ app }) });
		const windows = payload["windows"];
		return (Array.isArray(windows) ? windows : []).flatMap((window: unknown) => {
			const id = pick(window, "id");
			const title = pick(window, "title");
			return isRecord(window) && typeof id === "number"
				? [{ ...window, window_id: id, title: typeof title === "string" ? title : "" }]
				: [];
		});
	}

	/**
	 * The window a bound handle acts on: the one window whose title is `window` exactly or, failing that, contains
	 * it in any case. No match, or several, is refused with the app's windows named. Undefined for a handle that
	 * follows the app's focused window.
	 */
	private async windowIdFor(target: AppTarget): Promise<number | undefined> {
		const selector = target.window;
		if (typeof selector !== "string" || target.windowId !== undefined) {
			return target.windowId;
		}
		const windows = await this.listWindows(target.app);
		const exact = windows.filter((window) => window.title === selector);
		const part = selector.toLowerCase();
		const matches = exact.length > 0 ? exact : windows.filter((window) => window.title.toLowerCase().includes(part));
		const [only, ...others] = matches;
		if (only !== undefined && others.length === 0) {
			target.windowId = only.window_id;
			return only.window_id;
		}
		const listed =
			windows.map((window) => `${window.window_id} ${JSON.stringify(window.title)}`).join(", ") || "none";
		throw this.refuse(
			{ app: target.app, kind: "window" },
			only === undefined ? "window-not-found" : "window-ambiguous",
			only === undefined
				? `no ${target.app} window title matches ${JSON.stringify(selector)}; its windows: ${listed}`
				: `${matches.length} ${target.app} windows match ${JSON.stringify(selector)}; name one exactly or by window_id. Its windows: ${listed}`,
		);
	}

	/** get_app_state on the handle's window; the camelCase window fields are the ones apple.arrange reads. */
	private async observe(target: AppTarget, args: ToolPayload): Promise<ToolPayload> {
		const windowId = await this.windowIdFor(target);
		const state = await this.dispatch({
			kind: "observe",
			tool: "get_app_state",
			args: { app: target.app, ...args, ...defined({ window_id: windowId }) },
			target,
		});
		return {
			...state,
			...defined({
				windowId: state["window_id"],
				windowTitle: state["window_title"],
				windowBounds: state["window_bounds"],
			}),
		};
	}

	/** The handle's live observation, else a fresh one, unless the action names observed ids. */
	private async liveFor(
		target: AppTarget,
		kind: string,
		needs: { readonly ids: boolean; readonly bounds?: boolean },
	): Promise<LiveObservation> {
		const existing = this.live.get(liveKey(target));
		if (existing !== undefined && (needs.ids || needs.bounds !== true || existing.bounds !== undefined)) {
			return existing;
		}
		const unobserved = (message: string): Error =>
			this.refuse({ app: target.app, kind }, "needs-observation", message);
		if (needs.ids) {
			throw unobserved(
				`no live observation of ${describeTarget(target)}: call observe() or find() before acting on an element id or coordinates`,
			);
		}
		await this.observe(target, {});
		// Read under the key as it is now: observing resolves a title-bound handle to its window.
		const fresh = this.live.get(liveKey(target));
		if (fresh === undefined) {
			throw unobserved(`observing ${describeTarget(target)} returned no observation token`);
		}
		return fresh;
	}

	private find(target: AppTarget, query: unknown, options: unknown): Promise<ToolPayload> {
		const maxResults = pick(options, "maxResults");
		const maxElements = pick(options, "maxElements");
		return this.queue(target.app, async () => {
			const windowId = await this.windowIdFor(target);
			return await this.dispatch({
				kind: "find",
				tool: "find_elements",
				target,
				args: {
					app: target.app,
					query: queryArgs(query),
					...defined({
						window_id: windowId,
						max_results: typeof maxResults === "number" ? Math.min(maxResults, MAX_FIND_RESULTS) : undefined,
						max_elements: typeof maxElements === "number" ? maxElements : undefined,
					}),
				},
			});
		});
	}

	private steps(
		target: AppTarget,
		method: "step" | "batch" | "chain",
		[raws, options]: readonly unknown[],
	): Promise<ToolPayload> {
		return this.queue(target.app, async () => {
			const list = method === "step" ? [raws] : raws;
			if (!Array.isArray(list) || list.length === 0 || list.length > MAX_BATCH_STEPS) {
				throw invalid(`${method} needs an array of 1 to ${MAX_BATCH_STEPS} step objects`);
			}
			const steps = list.map(stepObject);
			const pace = method === "chain" ? "fast" : pick(options, "pace");
			if (pace !== undefined && pace !== "fast" && pace !== "verified") {
				throw invalid('pace is "verified" or "fast"');
			}
			const kind = method === "step" ? String(steps[0]?.["type"]) : method;
			return await this.runSteps({ target, kind, steps, options, pace });
		});
	}

	private async runSteps(run: StepRun): Promise<ToolPayload> {
		const { target, kind, steps } = run;
		const mutation = this.context.readOnly ? steps.find((step) => step["type"] !== "wait_for") : undefined;
		if (mutation !== undefined) {
			const type = String(mutation["type"]);
			throw this.refuse(
				{ app: target.app, kind: type },
				"read-only",
				`run_script is read_only: ${type} was not dispatched`,
			);
		}
		const asked = rectFrom(steps.filter((step) => step["type"] === "set_window_frame").at(-1));
		const live = await this.liveFor(target, kind, { ids: steps.some(needsObservedIds), bounds: asked !== undefined });
		const request = {
			kind,
			tool: "run_steps",
			target,
			args: {
				app: target.app,
				observation_token: live.token,
				steps,
				...expectOption(run.options),
				...defined({ pace: run.pace }),
			},
		};
		const { pid, windowId, bounds } = live;
		if (!asked || pid === undefined || windowId === undefined || !bounds) return await this.dispatch(request);
		const { moved } = this.context;
		let prior = moved.get(windowId);
		const original = prior?.pid === pid && matchesWindowFrame(bounds, prior.placed, 0) ? prior.original : bounds;
		let recorded = false;
		const remember = (owner: number, id: number, placed: Rect) => {
			if (owner !== pid || id !== windowId || moved.get(id) !== prior) return;
			prior = { app: target.app, pid, windowId, original, placed };
			moved.set(id, prior);
			recorded = true;
		};
		try {
			return await frameReceipt.run(remember, () => this.dispatch(request));
		} finally {
			// Custom handlers may only provide a final read-back. Never overwrite a native receipt with a later move.
			const after = this.live.get(liveKey(target));
			if (
				!recorded &&
				after !== live &&
				after?.pid === pid &&
				after.windowId === windowId &&
				after.bounds &&
				matchesWindowFrame(after.bounds, asked)
			) {
				remember(pid, windowId, after.bounds);
			}
		}
	}

	/** run_hands from a script. A pointer lane takes only observed ids or coordinates; a keyboard lane names neither. */
	private hands(target: AppTarget, spec: unknown, options: unknown): Promise<ToolPayload> {
		return this.queue(target.app, async () => {
			if (!isRecord(spec)) {
				throw invalid("hands needs a spec such as {keyboard:[steps], pointer:[steps]} or {chunks:[...]}");
			}
			const chunks: readonly unknown[] = Array.isArray(spec["chunks"]) ? spec["chunks"] : [spec];
			const has = (lane: string): boolean => chunks.some((chunk) => Array.isArray(pick(chunk, lane)));
			if (this.context.readOnly && (has("keyboard") || has("pointer"))) {
				throw this.refuse(
					{ app: target.app, kind: "hands" },
					"read-only",
					"run_script is read_only: hands was not dispatched",
				);
			}
			const live = await this.liveFor(target, "hands", { ids: has("pointer") });
			return await this.dispatch({
				kind: "hands",
				tool: "run_hands",
				target,
				args: { ...spec, app: target.app, observation_token: live.token, ...expectOption(options) },
			});
		});
	}

	private verify(target: AppTarget, checks: unknown, options: unknown): Promise<ToolPayload> {
		return this.queue(target.app, async () => {
			const expect = expectArgs({ ...(isRecord(options) ? options : {}), checks });
			const list = expect["checks"];
			const byId = Array.isArray(list) && list.some((check: unknown) => pick(check, "element_index") !== undefined);
			const live = await this.liveFor(target, "verify", { ids: byId });
			return await this.dispatch({
				kind: "verify",
				tool: "verify_state",
				target,
				args: { app: target.app, observation_token: live.token, ...expect },
			});
		});
	}

	private async spaces(method: "spacesActive" | "spacesDisplays" | "spacesLayout" | "spacesShow", windowId: unknown) {
		const action = { app: "*", kind: method };
		if (method === "spacesShow") {
			if (this.context.readOnly) throw this.refuse(action, "read-only", "read_only forbids spaces.show");
			if (typeof windowId !== "number" || !Number.isSafeInteger(windowId) || windowId <= 0)
				throw invalid("spaces.show needs a window id from list_windows");
		}
		const windows = await this.listWindows(undefined);
		if (method === "spacesShow") {
			const window = windows.find((w) => w.window_id === windowId);
			if (!window) throw this.refuse(action, "window-missing", "Window not in the accessible list");
			if (window["space"] !== "current")
				throw this.refuse(action, "unsupported-on-windows", "Cannot confirm this desktop; switching is disabled");
			return { window_id: windowId, app: window["bundleId"], shown: true, already: true };
		}

		// Windows desktops span all monitors. Only a single unambiguous current GUID is safe to report.
		const current = new Set<number>();
		const other = new Set<number>();
		const desktops = new Map<number, string>();
		const membership = new Map<number, number>();
		for (const window of windows) {
			const ids = window["space_ids"];
			const id: unknown = Array.isArray(ids) ? ids[0] : undefined;
			const uuid = window["desktopId"];
			if (typeof id !== "number" || typeof uuid !== "string") continue;
			desktops.set(id, uuid);
			membership.set(window.window_id, id);
			if (window["space"] === "current") current.add(id);
			if (window["space"] === "other") other.add(id);
		}
		const [currentSpaceId] = current;
		if (current.size !== 1 || currentSpaceId === undefined || other.has(currentSpaceId))
			return method === "spacesActive" ? { reason: "Current desktop unavailable or ambiguous" } : [];
		if (method === "spacesActive") return { activeSpaceId: currentSpaceId, type: 0 };
		const spaces = [...desktops].sort(([a], [b]) => a - b).map(([id, uuid]) => ({ id, uuid, type: 0 }));
		const displays = [{ displayIdentifier: "Main", currentSpaceId, spaces }];
		if (method === "spacesDisplays") return displays;
		// Tool windows may be confirmed current without having an assigned desktop GUID of their own.
		const members = windows.map((window) => {
			const id = window["space"] === "current" ? currentSpaceId : membership.get(window.window_id);
			return { id: window.window_id, ownerName: String(window["bundleId"] ?? ""), spaceIds: id ? [id] : [] };
		});
		return layoutSpaces(displays, members, new Map());
	}

	private async displayFrames(): Promise<{ readonly frame: Rect; readonly visible: Rect }[]> {
		const payload = await this.dispatch({ kind: "list_displays", tool: "list_displays", args: {} });
		const displays = payload["displays"];
		return (Array.isArray(displays) ? displays : []).flatMap((display: unknown) => {
			const frame = rectFrom(display);
			return frame === undefined ? [] : [{ frame, visible: rectFrom(pick(display, "workArea")) ?? frame }];
		});
	}

	private async restoreFrame(entry: MovedWindow): Promise<"window-changed" | "frame-changed" | boolean> {
		const { app, pid, windowId, original, placed } = entry;
		const target = { app, window: windowId, windowId };
		const state = await this.observe(target, {});
		if (this.context.moved.get(windowId) !== entry || state["pid"] !== pid || state["window_id"] !== windowId) {
			return "window-changed";
		}
		// Never round away a manual adjustment. Use this exact observation for the server's second check.
		const bounds = rectFrom(state["window_bounds"]);
		if (matchesWindowFrame(bounds, original, 0)) return true;
		if (!matchesWindowFrame(bounds, placed, 0)) return "frame-changed";
		const result = await this.dispatch({
			kind: "set_window_frame",
			tool: "run_steps",
			target,
			args: {
				app,
				observation_token: state["observation_token"],
				steps: [{ type: "set_window_frame", ...original }],
			},
		});
		return (
			result["pid"] === pid &&
			result["window_id"] === windowId &&
			matchesWindowFrame(rectFrom(result["window_bounds"]), original, 0)
		);
	}

	private async cleanUp(keep: unknown): Promise<ToolPayload> {
		if (this.context.readOnly) {
			throw this.refuse({ app: "*", kind: "cleanUp" }, "read-only", "run_script is read_only: cleanUp was not run");
		}
		const keeps = new Set((Array.isArray(keep) ? keep : []).map((name: unknown) => String(name).toLowerCase()));
		const { moved } = this.context;
		if (this.context.cleanUpApps) this.mayHaveSent = true;
		const apps = await this.context.cleanUpApps?.(keeps, this.context.signal);
		const kept: { app: string; reason: string }[] = apps?.kept ?? [];
		const restoring: Promise<{ app: string; windowId: number; ok: boolean } | undefined>[] = [];
		for (const entry of [...moved.values()]) {
			const { app, windowId } = entry;
			if (apps?.handled.has(windowId)) {
				moved.delete(windowId);
				continue;
			}
			if (keeps.has(app.toLowerCase())) {
				moved.delete(windowId);
				kept.push({ app, reason: "kept" });
				continue;
			}
			restoring.push(
				this.queue(app, () => this.restoreFrame(entry))
					.catch(() => false)
					.then((ok) => {
						if (ok && moved.get(windowId) === entry) moved.delete(windowId);
						if (typeof ok === "boolean") return { app, windowId, ok };
						kept.push({ app, reason: ok });
						return undefined;
					}),
			);
		}
		const restoredFrames = (await Promise.all(restoring)).filter((result) => result !== undefined);
		return { restoredFrames, kept, ...(apps ? { quit: apps.quit } : {}) };
	}
}

/** The compiled worker next to this module, else (running from TypeScript source) the source file. */
const WORKER_URL = ((): URL => {
	const compiled = new URL("./script-worker.js", import.meta.url);
	return existsSync(fileURLToPath(compiled)) ? compiled : new URL("./script-worker.ts", import.meta.url);
})();

function callError(error: unknown): CallError {
	if (error instanceof ScriptActionError) {
		return {
			kind: error.kind,
			message: error.message,
			name: error.name,
			refused: error.refused,
			payload: error.payload,
		};
	}
	const name = error instanceof Error ? error.name : "Error";
	const message = error instanceof Error ? error.message : String(error);
	return { kind: "unexpected", message, name, refused: undefined, payload: undefined };
}

/**
 * Runs the script in a worker thread and answers its action calls. The abort signal (timeout or cancellation)
 * terminates the worker, so a script that never yields cannot stall this thread; every run gets its own worker.
 */
function runInWorker(code: string, run: WindowsScriptRun, signal: AbortSignal): Promise<ScriptOutcome> {
	// Node calls a vm script's dynamic-import callback only under this flag; Bun needs no flag and ignores it.
	const worker = new Worker(WORKER_URL, {
		stdout: true,
		execArgv: ["--experimental-vm-modules"],
		resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
	});
	worker.unref();
	return new Promise<ScriptOutcome>((resolve) => {
		let settled = false;
		const finish = (outcome: ScriptOutcome): void => {
			if (settled) {
				return;
			}
			settled = true;
			signal.removeEventListener("abort", onAbort);
			void worker.terminate();
			resolve(outcome);
		};
		const onAbort = (): void =>
			finish(
				signal.reason === "timeout"
					? { ok: false, kind: "timeout", error: "run_script timed out; no further actions were dispatched" }
					: {
							ok: false,
							kind: "cancelled",
							error: "run_script was cancelled; no further actions were dispatched",
						},
			);
		const answer = async (call: WorkerCall): Promise<void> => {
			let reply: HostMessage;
			try {
				reply = { type: "reply", id: call.id, ok: true, value: await run.perform(call) };
			} catch (error: unknown) {
				reply = { type: "reply", id: call.id, ok: false, error: callError(error) };
			}
			if (!settled) {
				worker.postMessage(reply);
			}
		};
		worker.on("message", (message: WorkerMessage) => {
			if (settled) {
				return;
			}
			switch (message.type) {
				case "log":
					run.logLines.push(message.text);
					return;
				case "done":
					run.logDropped = message.logDropped;
					finish(message.outcome);
					return;
				case "call":
					void answer(message);
					return;
				default:
					throw new Error(`Unhandled worker message: ${JSON.stringify(message satisfies never)}`);
			}
		});
		worker.on("error", (error: Error) => finish({ ok: false, kind: "script-error", error: error.message }));
		worker.on("exit", () =>
			finish({ ok: false, kind: "script-error", error: "the run_script worker exited before the script finished" }),
		);
		signal.addEventListener("abort", onAbort, { once: true });
		worker.postMessage({ type: "run", code } satisfies HostMessage);
	});
}

function scriptResult(outcome: ScriptOutcome, run: WindowsScriptRun, elapsedMs: number) {
	const common = {
		log: run.logLines,
		...(run.logDropped === 0 ? {} : { logDropped: run.logDropped }),
		actions: run.actions,
		elapsedMs,
	};
	const body = outcome.ok
		? { ok: true, value: outcome.value, ...(outcome.valueTruncated ? { valueTruncated: true } : {}), ...common }
		: {
				ok: false,
				kind: outcome.kind,
				error: outcome.error,
				// A run that only read (or was refused before sending) sent nothing, whatever ended it: retrying is safe.
				...(run.mayHaveSent ? {} : { actionDispatched: false }),
				...defined({ failedAction: run.lastFailure, payload: outcome.payload }),
				...common,
			};
	const content = [{ type: "text" as const, text: JSON.stringify(body) }];
	return outcome.ok ? { content } : { isError: true, content };
}

/**
 * Registers run_script on a Windows MCP server. `call` invokes one of the server's own tool handlers
 * (get_app_state, find_elements, run_steps, verify_state, run_hands, list_windows, list_apps, list_displays) and
 * rejects on an error answer; the signal it is given aborts when the run times out, is cancelled or ends.
 */
export function registerWindowsScript(
	server: McpServer,
	call: WindowsToolCall,
	cleanUpApps?: WindowsSession["cleanUpApps"],
): void {
	const moved = new Map<number, MovedWindow>();
	server.registerTool(
		"run_script",
		{
			description: RUN_SCRIPT_DESCRIPTION,
			inputSchema: {
				code: z.string().min(1).max(MAX_CODE_LENGTH),
				timeout_ms: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
				read_only: z.boolean().optional(),
			},
			annotations: { readOnlyHint: false, destructiveHint: true },
		},
		async (input, extra) => {
			const startedAt = Date.now();
			const controller = new AbortController();
			const onRequestAbort = (): void => controller.abort("cancelled");
			if (extra.signal.aborted) {
				onRequestAbort();
			} else {
				extra.signal.addEventListener("abort", onRequestAbort, { once: true });
			}
			const timer = setTimeout(() => controller.abort("timeout"), input.timeout_ms ?? DEFAULT_TIMEOUT_MS);
			const run = new WindowsScriptRun({
				call,
				cleanUpApps,
				signal: controller.signal,
				readOnly: input.read_only === true,
				moved,
			});
			try {
				const outcome: ScriptOutcome = controller.signal.aborted
					? { ok: false, kind: "cancelled", error: "run_script was cancelled before it started" }
					: await runInWorker(input.code, run, controller.signal);
				return scriptResult(outcome, run, Date.now() - startedAt);
			} finally {
				clearTimeout(timer);
				extra.signal.removeEventListener("abort", onRequestAbort);
				// Whatever the script left unawaited sends nothing once its answer is on the way.
				controller.abort("finished");
			}
		},
	);
}
