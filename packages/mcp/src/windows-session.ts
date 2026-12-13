import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AppState, AppStateOptions, InvokeMenuResult, WindowInfo } from "@opencua/core";
import {
	AppApprovalStore,
	type StopStatusSource,
	describeUserStop,
	diffAxTreeChanges,
	hasElementMatch,
	incompleteWindowTree,
	matchElements,
	normalizeText,
	parseElementIndex,
	resolveAppPid,
	resolveScreenPoint,
	runInInputScope,
	withCursorIdentity,
} from "@opencua/core/light";
import {
	type WindowClaims,
	type WindowsDriver,
	type WindowsHeldKey,
	type WindowsHostComputer,
	type WindowsLaunch,
	WindowsValueReadbackError,
	windowLeased,
} from "@opencua/core/windows";
import { z } from "zod/v4";
import { staleRef } from "./snapshot-refs.js";
import type { RunStepReport } from "./tool-result.js";
import {
	type RunStep,
	elementQueryFromInput,
	elementQuerySchema,
	parseRunSteps,
	verifyExpectSchema,
} from "./tool-schemas.js";
import { UNTRUSTED_CONTENT_NOTE, detectUntrustedContent } from "./untrusted-content.js";
import { WindowsFields, editable } from "./windows-fields.js";
import { bindScrollArea, findWindowsTarget } from "./windows-find.js";
import { dispatchHeldPress, dispatchWindowsStep, matchesWindowFrame, prepareWindowsUrl } from "./windows-steps.js";

const oldQuery = z.strictObject({
	role: z.string().optional(),
	label: z.string().optional(),
	value: z.string().optional(),
});
export const expectations = verifyExpectSchema.extend({
	expect_exists: z.array(oldQuery).optional(),
	expect_absent: z.array(oldQuery).optional(),
});
export type Expectations = z.infer<typeof expectations>;

function failedChecks({ state, treeScope }: Snapshot, expect: Expectations): string[] {
	const failed: string[] = [];
	const incomplete =
		incompleteWindowTree(state) ?? (treeScope?.subtreeOf !== undefined ? "incomplete: subtree only" : undefined);
	for (const check of expect.checks ?? []) {
		const element = check.target
			? matchElements(state.elements, elementQueryFromInput(check.target))[0]?.element
			: state.elements.find((el) => String(el.id) === check.element_index);
		if (element === undefined && incomplete !== undefined) {
			failed.push(JSON.stringify({ check, actual: incomplete }));
		} else if (
			(element !== undefined) !== (check.exists ?? true) ||
			(check.value !== undefined && element?.value !== check.value) ||
			(check.label !== undefined && element?.label !== check.label)
		) {
			failed.push(JSON.stringify({ check, actual: element?.value, label: element?.label }));
		}
	}
	if (
		expect.window_title !== undefined &&
		!state.windowTitle?.toLowerCase().includes(expect.window_title.toLowerCase())
	) {
		failed.push(`window_title: ${expect.window_title}`);
	}
	for (const [exists, queries] of [
		[true, expect.expect_exists],
		[false, expect.expect_absent],
	] as const) {
		for (const input of queries ?? []) {
			const query = elementQuerySchema.parse({ role: input.role, label: input.label, value_contains: input.value });
			const present = hasElementMatch(state.elements, elementQueryFromInput(query));
			if (!present && incomplete !== undefined) {
				failed.push(`${JSON.stringify(input)}: ${incomplete}`);
			} else if (present !== exists) {
				failed.push(`expected ${exists ? "exists" : "absent"}: ${JSON.stringify(input)}`);
			}
		}
	}
	return failed;
}

// Translate the original Windows wire format at the boundary. Validate the entire batch before claiming a token.
export function windowsSteps(steps: readonly unknown[]): RunStep[] {
	const expanded = steps.map((step) => {
		if (typeof step !== "object" || step === null || Array.isArray(step)) return step;
		const fields = z.record(z.string(), z.unknown()).parse(step);
		const { action, element_id, key, modifiers, amount, button, ...rest } = fields;
		if (
			element_id !== undefined &&
			rest["element_index"] !== undefined &&
			String(element_id) !== String(rest["element_index"])
		) {
			throw new Error("Conflicting element_id and element_index");
		}
		if (typeof fields["type"] === "string") {
			return element_id === undefined ? fields : { ...fields, element_index: element_id };
		}
		if (action === "press_key") {
			const parts = z.array(z.string()).parse(modifiers ?? []);
			return { type: "press_keys", keys: [...parts, z.string().min(1).parse(key)].join("+") };
		}
		return {
			...rest,
			type: action === "type" ? "type_text" : action,
			element_index: element_id ?? rest["element_index"],
			mouse_button: button ?? rest["mouse_button"],
			pages: amount ?? rest["pages"],
			modifiers,
		};
	});
	const parsed = parseRunSteps(expanded, "run_steps");
	for (const [index, step] of parsed.entries()) {
		if (step.type === "hover" || step.type === "pinch" || step.type === "window_state") {
			throw new Error(`Unsupported Windows step: ${step.type}`);
		}
		const raw = expanded[index];
		if (step.type === "scroll" && typeof raw === "object" && raw !== null && ("x" in raw || "y" in raw)) {
			const coords = z.object({ x: z.number(), y: z.number() }).parse(raw);
			Object.assign(step, coords);
		}
	}
	for (const step of parsed) {
		if (step.type === "wait_for" && !step.target && !step.window_title)
			throw new Error("wait_for needs a target or window_title");
		if (step.type === "wait_for" && step.gone && !step.target)
			throw new Error("gone applies to an element target, not a window title");
		if (
			step.type === "click" ||
			step.type === "set_value" ||
			step.type === "select_text" ||
			step.type === "perform_secondary_action" ||
			step.type === "scroll"
		) {
			if (step.type === "click" && (step.x === undefined) !== (step.y === undefined))
				throw new Error("Provide x and y together");
			if (step.element_index !== undefined && (step.target || step.control))
				throw new Error("Provide one element selector");
			if (step.element_index !== undefined && !/^\d+$/.test(step.element_index))
				throw new Error("Invalid element_index");
			if (
				step.element_index === undefined &&
				!step.target &&
				!step.control &&
				step.type !== "scroll" &&
				!(step.type === "click" && step.x !== undefined && step.y !== undefined)
			) {
				throw new Error(`${step.type} needs an element or target`);
			}
		}
	}
	return parsed;
}

export interface Binding {
	readonly pid: number;
	readonly windowId: number;
}
export interface Assignment extends Binding {
	readonly session: string;
	readonly worker: string;
	readonly label: string;
	status: "running" | "paused" | "stopped";
	revision: number;
}
export interface Snapshot extends Binding {
	readonly token: string;
	readonly state: AppState;
	readonly treeScope?: Pick<AppStateOptions, "maxElements" | "subtreeOf">;
	readonly owner: Assignment | undefined;
	readonly changes?: ReturnType<typeof diffAxTreeChanges>;
}

export function payload(snapshot: Snapshot) {
	const { state, token } = snapshot;
	const warnings = detectUntrustedContent(state.elements.flatMap((el) => [el.label ?? "", el.value ?? ""]));
	return {
		app: state.app,
		...(state.appOnly ? { app_only: true } : {}),
		pid: state.pid,
		window_id: state.windowId,
		window_title: state.windowTitle,
		window_bounds: state.windowBounds,
		display: state.display,
		element_count: state.elements.length,
		...(state.elementsTruncated ? { elementsTruncated: true } : {}),
		screenshotWidth: state.screenshotWidth,
		screenshotHeight: state.screenshotHeight,
		observation_token: token,
		...(snapshot.changes ? { axChanges: snapshot.changes } : { elements: state.elements }),
		...(warnings.length ? { untrusted_content: warnings, note: UNTRUSTED_CONTENT_NOTE } : {}),
	};
}

type WindowsStep =
	| RunStep
	| { readonly type: "clipboard_clear" }
	| {
			readonly type: "pinch";
			readonly scale: number;
			readonly x?: number | undefined;
			readonly y?: number | undefined;
			readonly element_index?: string | undefined;
	  };

export interface Execution {
	readonly steps: readonly WindowsStep[];
	readonly fieldReport?: "single" | "batch";
	readonly heldKey?: WindowsHeldKey;
	readonly vision?: { readonly settle_ms?: number | undefined; readonly max_elements?: number | undefined };
	readonly parallelCapture?: boolean;
	readonly expect?: Expectations | undefined;
	readonly label?: string | undefined;
	readonly screenPoints?: boolean | undefined;
	readonly beforeDispatch?: () => void;
	readonly screenshot?: boolean | undefined;
	readonly hoverFirst?: boolean | undefined;
	readonly press?: "auto" | "pointer" | "accessibility" | undefined;
}

function checkMenuScope(record: Snapshot, steps: readonly WindowsStep[], screenshot?: boolean) {
	if (!record.state.appOnly) return;
	if (
		screenshot ||
		steps.some((step) => step.type !== "invoke_menu" && (step.type !== "wait_for" || step.window_title))
	) {
		throw new Error("app_only authorizes only invoke_menu and menu waits without screenshots");
	}
	const rows = record.state.elements;
	const byId = new Map(rows.map((row) => [row.id, row]));
	for (const step of steps) {
		if (step.type !== "invoke_menu") continue;
		let parent = rows.find((row) => row.role === "menu bar");
		for (const [i, label] of step.path.entries()) {
			const matches = parent?.children.map((id) => byId.get(id)).filter((row) => row?.label === label) ?? [];
			const leaf = i === step.path.length - 1;
			if (matches.length !== 1 && (!leaf || step.target_index === undefined))
				throw new Error("Missing or ambiguous observed menu item");
			parent = matches[leaf ? (step.target_index ?? 0) : 0];
		}
		if (!parent?.actions.includes("AXPress")) throw new Error("Menu item is disabled or not an observed command");
	}
}

interface OwnedApp {
	readonly launch: WindowsLaunch;
	readonly windowId: number;
	readonly name: string;
	readonly bundleId: string;
	readonly requested: string;
}

function namesOwned(entry: OwnedApp, name: string) {
	const key = name
		.trim()
		.toLowerCase()
		.replace(/\.exe$/, "");
	return [entry.name, entry.bundleId, entry.requested, String(entry.launch.pid)].some(
		(value) => value.toLowerCase().replace(/\.exe$/, "") === key,
	);
}

export class WindowsSession {
	private readonly launched = new Map<number, OwnedApp>();
	private readonly observations = new Map<number, Snapshot>();
	private controlKey: string | undefined;
	private controlRevision = 0;
	private readonly busy = new Set<number>();
	readonly workers = new Map<number, Assignment>();
	readonly approvals = new AppApprovalStore(
		process.env["OPENCUA_ALLOWED_BUNDLE_IDS"]?.split(",").map((id) => id.trim()),
	);

	constructor(
		readonly computer: WindowsHostComputer,
		readonly driver: WindowsDriver,
		readonly stop: StopStatusSource & { generation?(): string },
		readonly claims?: WindowClaims,
	) {}

	private claim({ pid, windowId }: Binding, via: "observed" | "acted") {
		const target = { appPid: pid, windowId };
		const holder = this.claims?.claim(target, via);
		if (holder) throw windowLeased(target, holder, via === "observed" ? "observation" : "input");
	}

	controlStatus() {
		const generation = this.stop.generation?.() ?? "";
		const status = this.stop.status();
		const key = status.stopped ? `stopped:${status.stoppedAt}` : `running:${generation}`;
		if (key !== this.controlKey) {
			this.controlKey = key;
			this.controlRevision++;
			this.observations.clear();
		}
		return status;
	}

	controlVersion() {
		this.controlStatus();
		return this.controlRevision;
	}

	check(signal: AbortSignal, owner?: Assignment) {
		signal.throwIfAborted();
		const status = this.controlStatus();
		if (status.stopped) throw new Error(describeUserStop(status));
		if (owner && (owner.status !== "running" || this.workers.get(owner.windowId) !== owner)) {
			throw new Error("Worker paused, stopped or released");
		}
	}

	async resolve(app: string | number, windowId?: number, requireUnique = false): Promise<WindowInfo> {
		const pid = await resolveAppPid(this.computer, String(app));
		const matches = (await this.driver.listWindows()).filter(
			(w) => w.processId === pid && (windowId === undefined || w.id === windowId),
		);
		if (requireUnique && matches.length > 1) throw new Error("Specify window_id for an app with multiple menus");
		const window = matches[0];
		if (!window) throw new Error(`No matching window for pid ${pid}`);
		const refusal = this.policyRefusal(window);
		if (refusal) throw refusal;
		return window;
	}

	private policyRefusal(window: WindowInfo): Error | undefined {
		if (this.approvals.decide(window.bundleId ?? "") !== "approved") return new Error("app-not-approved");
		if (
			window.bundleId?.toLowerCase() === "opencuasurface" &&
			this.driver.surfaces?.windowId(window.processId) !== window.id
		) {
			return new Error("Surface not owned by this connection");
		}
		return undefined;
	}

	/** Passive reads must respect reservations without acquiring or renewing a lease. */
	readRefusal(window: WindowInfo): Error | undefined {
		const policy = this.policyRefusal(window);
		if (policy) return policy;
		if (this.workers.has(window.id)) return new Error("Window belongs to a different worker");
		const holder = this.claims?.holderOf(window.id);
		return holder && windowLeased({ appPid: window.processId, windowId: window.id }, holder, "observation");
	}

	assertReadable(window: WindowInfo) {
		const refusal = this.readRefusal(window);
		if (refusal) throw refusal;
	}

	assertAvailable(windowId: number, owner?: Assignment) {
		if (this.busy.has(windowId)) throw new Error("Window is busy; observe it again");
		if (this.workers.get(windowId) !== owner) throw new Error("Window belongs to a different worker");
	}

	async observe(app: string | number, windowId?: number, options: AppStateOptions = {}, owner?: Assignment) {
		const window = await this.resolve(app, windowId, options.appOnly);
		return this.observeWindow(window, options, owner);
	}

	async pollTarget(record: Snapshot, options: AppStateOptions, signal: AbortSignal) {
		const window = await this.resolve(record.pid, record.windowId);
		this.check(signal);
		// Resolution yields. A newer observation or action must win even if it completed during that lookup.
		this.token(record.token);
		if (window.bundleId && window.bundleId !== record.state.bundleId) throw staleRef("Target app changed");
		return this.observeWindow(window, options);
	}

	private async observeWindow(window: WindowInfo, options: AppStateOptions, owner?: Assignment) {
		this.assertAvailable(window.id, owner);
		const target = { pid: window.processId, windowId: window.id };
		this.claim(target, "observed");
		this.busy.add(window.id);
		try {
			return await this.refresh(target, options, owner);
		} catch (error) {
			this.claims?.release(window.id);
			throw error;
		} finally {
			this.busy.delete(window.id);
		}
	}

	private async refresh(target: Binding, options: AppStateOptions, owner?: Assignment): Promise<Snapshot> {
		const { pid, windowId } = target;
		const version = this.controlVersion();
		const previous = this.observations.get(windowId);
		this.observations.delete(windowId);
		const state = await this.computer.getAppState(pid, { includeScreenshot: false, ...options, windowId });
		if (
			this.controlVersion() !== version ||
			state.pid !== pid ||
			state.windowId !== windowId ||
			!state.observationKey ||
			this.approvals.decide(state.bundleId) !== "approved" ||
			this.workers.get(windowId) !== owner
		) {
			throw staleRef("Target changed; observe again");
		}
		// The native cache renumbers a subtree from zero; the old parent-tree index no longer applies.
		const treeScope = {
			...(options.maxElements === undefined ? {} : { maxElements: options.maxElements }),
			...(options.subtreeOf === undefined ? {} : { subtreeOf: 0 }),
		};
		const snapshot = {
			pid,
			windowId,
			state,
			treeScope,
			token: randomUUID(),
			owner,
			...(options.diffOnly &&
			previous?.pid === pid &&
			previous.state.appOnly === state.appOnly &&
			previous.owner === owner &&
			previous.state.bundleId === state.bundleId
				? { changes: diffAxTreeChanges(previous.state.elements, state.elements) }
				: {}),
		};
		// Screenshots belong in the response, not in long-lived observation tokens.
		this.observations.set(windowId, {
			pid,
			windowId,
			token: snapshot.token,
			treeScope,
			owner,
			state: { ...state, screenshotBase64: "" },
		});
		return snapshot;
	}

	revoke(windowId: number) {
		this.observations.delete(windowId);
	}

	async retireSurface(pid: number, windowId: number) {
		// Windows can reuse an HWND before the old helper's streams finish closing.
		this.computer.forgetWindow(pid, windowId);
		const snapshot = this.observations.get(windowId);
		if (snapshot?.pid === pid) this.revoke(windowId);
		const owner = this.workers.get(windowId);
		const reused = (snapshot && snapshot.pid !== pid) || (owner && owner.pid !== pid);
		if (!reused && this.claims?.own(pid).includes(windowId)) this.claims.release(windowId);
		if (owner?.pid === pid) {
			this.workers.delete(windowId);
			await this.computer.hideCursor(owner.label);
		}
	}

	noteLaunch(launch: WindowsLaunch, requested: string, snapshot: Snapshot) {
		if (launch.pid !== snapshot.pid) throw new Error("Launch PID does not match the observation");
		const { windowId, state } = snapshot;
		this.launched.set(launch.pid, { launch, requested, windowId, name: state.app, bundleId: state.bundleId });
	}

	ownsLaunch(snapshot: Snapshot) {
		const entry = this.launched.get(snapshot.pid);
		return entry?.windowId === snapshot.windowId && entry.bundleId === snapshot.state.bundleId;
	}

	async quitLaunched(name: string, signal: AbortSignal) {
		const matches = [...this.launched.values()].filter((app) => namesOwned(app, name));
		const [entry] = matches;
		if (!entry) throw new Error("This connection did not launch that application");
		if (matches.length !== 1) throw new Error("Ambiguous launch; specify the PID");
		return await this.quitOwned(entry, signal);
	}

	private async quitOwned(entry: OwnedApp, signal: AbortSignal) {
		this.check(signal);
		const { launch, windowId, name, bundleId } = entry;
		const { pid } = launch;
		const windows = (await this.driver.listWindows()).filter((window) => window.processId === pid);
		const [window] = windows;
		if (windows.length !== 1 || window?.id !== windowId || window.bundleId !== bundleId)
			throw new Error("The launched window changed or the app has additional windows");
		if ((await this.driver.activeWindow())?.processId === pid) throw new Error("App in use: foreground");
		this.check(signal);
		if (this.launched.get(pid) !== entry) throw new Error("Launch no longer owned");
		this.assertAvailable(windowId);
		this.assertReadable(window);
		this.claim({ pid, windowId }, "acted");
		this.busy.add(windowId);
		this.revoke(windowId);
		// A close may open a save prompt. Never repeat it after an uncertain delivery.
		this.launched.delete(pid);
		try {
			const quit = await runInInputScope(
				{
					target: { pid, windowId },
					interruption: () => {
						this.check(signal);
						return this.readRefusal(window)?.message;
					},
				},
				() => launch.quit(windowId),
			);
			return { quit, name, pid };
		} finally {
			this.busy.delete(windowId);
			this.claims?.release(windowId);
		}
	}

	async cleanUpApps(keep: ReadonlySet<string>, signal: AbortSignal) {
		const kept: { app: string; reason: string }[] = [];
		const quit: { app: string; ok: boolean }[] = [];
		const handled = new Set<number>();
		for (const entry of [...this.launched.values()]) {
			this.check(signal);
			handled.add(entry.windowId);
			const app = entry.name;
			if ([...keep].some((value) => namesOwned(entry, value))) {
				this.launched.delete(entry.launch.pid);
				if (!this.busy.has(entry.windowId) && !this.workers.has(entry.windowId)) {
					this.revoke(entry.windowId);
					this.claims?.release(entry.windowId);
				}
				kept.push({ app, reason: "kept" });
				continue;
			}
			try {
				const result = await this.quitOwned(entry, signal);
				quit.push({ app, ok: result.quit });
			} catch (error) {
				this.check(signal);
				kept.push({ app, reason: error instanceof Error ? error.message : String(error) });
			}
		}
		return { kept, quit, handled };
	}

	token(token: string, app?: string | number, owner?: Assignment): Snapshot {
		const status = this.controlStatus();
		if (status.stopped) throw new Error(describeUserStop(status));
		const record = [...this.observations.values()].find((s) => s.token === token);
		if (!record || owner !== record.owner) throw staleRef("Invalid or expired observation_token; observe again");
		this.assertAvailable(record.windowId, owner);
		if (app !== undefined) {
			const name = String(app)
				.trim()
				.toLowerCase()
				.replace(/\.exe$/, "");
			if (
				![record.state.app.toLowerCase(), record.state.bundleId.toLowerCase(), String(record.pid)].includes(name)
			) {
				throw staleRef("Token belongs to another app");
			}
		}
		return record;
	}

	private checkSteps(record: Snapshot, steps: readonly WindowsStep[], screenshot?: boolean) {
		checkMenuScope(record, steps, screenshot);
		const searches = new Map<WindowsStep, { area: ReturnType<typeof bindScrollArea>; allowOcr: boolean }>();
		let navigating = false;
		let idsRefreshed = false;
		for (const step of steps) {
			if (idsRefreshed && "element_index" in step && step.element_index !== undefined)
				throw staleRef("A frame move or search refreshes element IDs; observe again before using an element index");
			if (step.type === "click" && step.context) throw new Error("Context replay is not supported on Windows");
			if (step.type === "reveal" || ("find" in step && step.find)) {
				if (!step.target || ("control" in step && step.control) || ("x" in step && step.x !== undefined))
					throw new Error("find needs a target query without other selectors");
				const query = elementQueryFromInput(step.target);
				const allowOcr =
					step.find?.vision !== "off" &&
					!query.role &&
					[query.label, query.text, query.labelContains, query.valueContains].some((s) => normalizeText(s)) &&
					record.treeScope?.subtreeOf === undefined &&
					!record.state.elementsTruncated &&
					!record.state.elements.some((el) => el.secure) &&
					this.computer.delivery === "background" &&
					!!this.driver.recognizeWindowText &&
					this.driver.surfaces?.windowId(record.pid) !== record.windowId &&
					(step.type === "reveal" ||
						(step.type === "click" &&
							(step.click_count ?? 1) === 1 &&
							(step.mouse_button ?? "left") === "left" &&
							!step.modifiers?.length));
				if (step.find?.vision === "only" && !allowOcr)
					throw new Error("Window OCR needs a text query and a reveal or single background left click");
				searches.set(step, { area: bindScrollArea(record.state, step.find), allowOcr });
				idsRefreshed = true;
			}
			if (step.type === "set_window_frame") idsRefreshed = true;
			if (navigating && step.type !== "wait_for")
				throw new Error("Observe the new page after open_url before input");
			if (step.type === "open_url") {
				prepareWindowsUrl(this.driver, record.state, step.url);
				navigating = true;
			}
		}
		return searches;
	}

	/** Validate every lane against the same pre-dispatch boundary. Never dispatch another lane to discover a bad id. */
	async preflightParallel(
		lanes: readonly { record: Snapshot; steps: readonly RunStep[] }[],
		signal: AbortSignal,
		screenshot?: boolean,
	) {
		this.check(signal);
		for (const { record, steps } of lanes) {
			this.checkSteps(record, steps, screenshot);
			for (const step of steps) {
				if ("element_index" in step && step.element_index !== undefined) {
					const id = parseElementIndex(step.element_index);
					const element = record.state.elements.find((el) => el.id === id);
					if (!element) throw staleRef(`Unobserved element ${id}`);
					if (step.type === "set_value" && !editable(element))
						throw new Error(`Field ${id} is protected, disabled or not editable`);
				} else if (step.type === "set_value") {
					const query = step.target ?? (step.control ? { label: step.control } : undefined);
					const field =
						query && matchElements(record.state.elements, elementQueryFromInput(query))[step.target_index ?? 0];
					if (!field || !editable(field.element)) throw new Error("Parallel field is missing or not editable");
				}
			}
			const expected = this.computer.getInputObservation(record.pid, record.windowId);
			if (!expected) throw staleRef("Window no longer observed");
			const checked = await this.computer.preflightInput(expected);
			if (!checked.ok) throw staleRef(checked.reason);
		}
		this.check(signal);
		for (const { record } of lanes) {
			this.token(record.token);
			this.computer.assertObservationCurrent(record.pid, record.state.observationKey ?? "", record.windowId);
			this.claim(record, "acted");
		}
	}

	private async actionWindows({ pid, windowId, state }: Snapshot, before?: ReadonlySet<number>) {
		try {
			const inventory = await this.driver.listWindows({ includeUntitled: true, includeOwners: true });
			const windows = inventory.filter((window) => window.processId === pid && window.bundleId === state.bundleId);
			if (!windows.some((window) => window.id === windowId)) return [];
			// Keep every preexisting HWND, even if it only gets a title or owner during the action.
			if (!before) return inventory;
			return windows.filter(
				(window) =>
					Number.isSafeInteger(window.id) &&
					window.id > 0 &&
					!before.has(window.id) &&
					window.ownerWindowId === windowId &&
					window.id !== windowId &&
					!window.cursorOverlay &&
					window.title.trim() &&
					!this.busy.has(window.id) &&
					!this.readRefusal(window),
			);
		} catch {
			// Discovery is advisory. A failed inventory must not turn delivered input into a retry.
			return [];
		}
	}

	// Claim synchronously. A second call cannot use this token, observe over its UIA map, or assign this HWND.
	async execute(record: Snapshot, request: Execution, signal: AbortSignal) {
		const { pid, windowId, owner } = record;
		const revision = owner?.revision;
		const version = this.controlVersion();
		const stopVision = request.parallelCapture ? new AbortController() : undefined;
		const guard = () => {
			this.check(signal, owner);
			if (version !== this.controlRevision) throw staleRef("Control changed; observe again");
			stopVision?.signal.throwIfAborted();
			if (owner?.revision !== revision) throw new Error("Worker was interrupted; observe again");
		};
		// A screen replacement can withhold input, but must not invalidate readback of an action already sent.
		const dispatchGuard = () => {
			guard();
			request.beforeDispatch?.();
		};
		guard();
		this.token(record.token, undefined, owner);
		const searches = this.checkSteps(record, request.steps, request.screenshot || request.parallelCapture);
		const fields = request.fieldReport
			? new WindowsFields(record.state, request.steps, request.fieldReport)
			: undefined;
		this.claim(record, request.steps.length ? "acted" : "observed");
		this.busy.add(windowId);
		this.revoke(windowId);
		let current = record;
		let vision: Promise<AppState> | undefined;
		const results: {
			index: number;
			action: string;
			ok: boolean;
			found?: RunStepReport["found"];
			status?: "skipped" | "dispatched";
			reason?: string;
		}[] = [];
		let before: Set<number> | undefined;
		const preflight = async () => {
			guard();
			if (!before && !record.state.appOnly && record.state.bundleId.toLowerCase() !== "opencuasurface") {
				before = new Set((await this.actionWindows(record)).map((window) => window.id));
				guard();
			}
			const observation = this.computer.getInputObservation(pid);
			if (!observation || observation.windowId !== windowId) throw staleRef("Window changed");
			this.computer.assertObservationCurrent(pid, current.state.observationKey ?? "", windowId);
			const checked = await this.computer.preflightInput(observation);
			if (!checked.ok) throw staleRef(checked.reason);
			guard();
			this.claim(record, "acted");
		};
		const read = async (expect: Expectations, includeScreenshot = false) => {
			const deadline = expect.timeout_ms ? Date.now() + expect.timeout_ms : undefined;
			for (;;) {
				guard();
				const limit = request.vision?.max_elements;
				current = await this.refresh(
					record,
					{
						includeScreenshot,
						appOnly: record.state.appOnly === true,
						...(fields || searches.size || record.treeScope?.subtreeOf !== undefined ? record.treeScope : {}),
						...(limit ? { maxElements: limit } : {}),
					},
					owner,
				);
				guard();
				const failures = failedChecks(current, expect);
				if (deadline !== undefined && Date.now() > deadline)
					return failures.length ? failures : ["Verification deadline exceeded"];
				if (failures.length === 0 || deadline === undefined || Date.now() >= deadline) return failures;
				await delay(Math.min(75, deadline - Date.now()), undefined, { signal });
				if (Date.now() >= deadline) return failures;
			}
		};
		const run = async () => {
			let invokeMenu: InvokeMenuResult | undefined;
			let retained = true;
			let overlapMs: number | undefined;
			const probeFields = () =>
				this.computer.getAppState(pid, { ...record.treeScope, windowId, probe: true, includeScreenshot: false });
			if (fields) fields.checkBaseline(await probeFields());
			const capture = stopVision ? await this.driver.prepareWindowCapture?.(signal) : undefined;
			if (stopVision && !capture) throw new Error("Independent window capture unavailable");
			const watch = async (take: NonNullable<typeof capture>, cancel: AbortSignal): Promise<AppState> => {
				// Start on the first dispatch, not during the worker's startup or input preflight.
				const captureSignal = AbortSignal.any([signal, cancel]);
				await delay(request.vision?.settle_ms ?? 0, undefined, { signal: captureSignal });
				guard();
				this.claim(record, "observed");
				const frame = await take(captureSignal);
				guard();
				this.claim(record, "observed");
				if (!frame.data.length) throw new Error("Window capture returned an empty frame");
				return {
					...record.state,
					screenshotBase64: frame.data.toString("base64"),
					screenshotWidth: frame.width,
					screenshotHeight: frame.height,
					screenshotMimeType: frame.mimeType,
				};
			};
			for (const [index, original] of request.steps.entries()) {
				guard();
				let found: RunStepReport["found"];
				if (original.type === "wait_for") {
					const errors = await read({
						timeout_ms: original.timeout_ms ?? 3000,
						window_title: original.window_title,
						checks: original.target ? [{ target: original.target, exists: !original.gone }] : [],
					});
					if (errors.length) throw new Error(`wait_for timed out: ${errors.join("; ")}`);
				} else {
					let step = original;
					const query =
						"target" in step && step.target
							? step.target
							: "control" in step && step.control
								? { label: step.control }
								: undefined;
					if (query && (step.type === "reveal" || ("find" in step && step.find))) {
						const plan = searches.get(step);
						if (!plan) throw staleRef("Missing search preflight");
						const refresh = async () => {
							await read({});
							return current.state;
						};
						await preflight();
						const search = await findWindowsTarget(
							{ computer: this.computer, signal, preflight, refresh },
							await refresh(),
							{ target: query, target_index: step.target_index, find: step.find, click: step.type === "click" },
							plan,
						);
						found = search.found;
						if ("reason" in search) {
							results.push({
								index,
								action: step.type,
								ok: false,
								status: "skipped",
								found,
								reason: search.reason,
							});
							break;
						}
						if (step.type === "reveal") {
							results.push({ index, action: step.type, ok: true, status: "dispatched", found });
							continue;
						}
						step =
							"point" in search
								? { type: "click", ...search.point }
								: Object.assign({}, step, { element_index: String(search.element.id) });
					} else if (query) {
						if (index > 0) await read({});
						const matches = matchElements(current.state.elements, elementQueryFromInput(query));
						const element = matches[("target_index" in step ? step.target_index : undefined) ?? 0]?.element;
						if (!element) throw new Error(`No element matches ${JSON.stringify(query)}`);
						step = Object.assign({}, step, { element_index: String(element.id) });
					}
					if ("element_index" in step && step.element_index !== undefined) {
						const id = parseElementIndex(step.element_index);
						if (!current.state.elements.some((e) => e.id === id)) throw staleRef(`Unobserved element ${id}`);
					}
					await preflight();
					if (!request.screenPoints && found?.found_by !== "vision") {
						if (
							(step.type === "click" || step.type === "scroll" || step.type === "pinch") &&
							"x" in step &&
							"y" in step &&
							typeof step.x === "number" &&
							typeof step.y === "number"
						) {
							step = Object.assign(
								{},
								step,
								await resolveScreenPoint(this.computer, pid, { x: step.x, y: step.y }),
							);
						} else if (step.type === "drag") {
							const from = await resolveScreenPoint(this.computer, pid, { x: step.from_x, y: step.from_y });
							const to = await resolveScreenPoint(this.computer, pid, { x: step.to_x, y: step.to_y });
							const waypoints =
								step.waypoints &&
								(await Promise.all(step.waypoints.map((pt) => resolveScreenPoint(this.computer, pid, pt))));
							step = { ...step, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y, waypoints };
						}
					}
					guard();
					this.claim(record, "acted");
					if (capture && stopVision && !vision) {
						vision = watch(capture, stopVision.signal);
						// The input can take longer than a failed capture. Join both before releasing the HWND.
						void vision.catch(() => undefined);
					}
					if (request.heldKey) {
						if (request.steps.length !== 1 || (step.type !== "click" && step.type !== "drag"))
							throw new Error("Held input needs exactly one pointer action");
						overlapMs = await dispatchHeldPress(
							{ computer: this.computer, driver: this.driver, state: current.state, guard },
							request.heldKey,
							step,
						);
						results.push({ index, action: "press_keys", ok: true });
					} else if (step.type === "clipboard_clear") {
						if (!this.driver.clearClipboard) throw new Error("Clipboard clearing unavailable");
						await this.driver.clearClipboard();
					} else if (step.type === "pinch") {
						if (!this.driver.zoom) throw new Error("Window zoom unavailable");
						const frame =
							step.element_index === undefined
								? current.state.windowBounds
								: await this.computer.elementFrame(pid, parseElementIndex(step.element_index));
						if (!frame) throw new Error("Zoom target has no bounds");
						const position = { x: step.x ?? frame.x + frame.width / 2, y: step.y ?? frame.y + frame.height / 2 };
						guard();
						this.computer.aimPointer(pid, position);
						await this.driver.zoom(pid, step.scale, position);
					} else {
						try {
							const result = await dispatchWindowsStep(
								this.computer,
								this.driver,
								current.state,
								step,
								dispatchGuard,
								{
									hoverFirst: request.hoverFirst ?? false,
									press: request.press ?? "auto",
									ocrClick: found?.found_by === "vision",
								},
							);
							if (result && request.steps.length === 1) invokeMenu = result;
						} catch (error) {
							if (!fields || !(error instanceof WindowsValueReadbackError)) throw error;
							retained = false;
						}
					}
				}
				results.push({
					index: results.length,
					action: original.type,
					ok: retained,
					...(found ? { status: "dispatched" as const, found } : {}),
				});
				if (fields && index + 1 < request.steps.length && !fields.checkWrite(index, await probeFields(), retained))
					break;
				if (original.type === "set_window_frame" && index + 1 < request.steps.length) {
					await read({});
					if (!matchesWindowFrame(current.state.windowBounds, original))
						throw staleRef("Window moved again after placement");
				}
			}
			if (!vision && request.vision?.settle_ms) await delay(request.vision.settle_ms, undefined, { signal });
			const concurrentFrame = await vision;
			const missed = results.at(-1)?.reason;
			const failed = await read(missed ? {} : (request.expect ?? {}), request.screenshot);
			const opened =
				before?.size && current.state.bundleId === record.state.bundleId
					? await this.actionWindows(record, before)
					: [];
			guard();
			if (missed) failed.push(missed);
			if (fields && results.length === request.steps.length)
				fields.checkWrite(results.length - 1, current.state, retained);
			const fieldResult = fields?.result();
			if (fieldResult && !fieldResult.verified) failed.push("Field verification failed; inspect the field report");
			const images = current.state.screenshotBase64 ? [current.state] : [];
			if (concurrentFrame) images.push(concurrentFrame);
			return {
				...payload(current),
				...(opened.length
					? {
							new_windows: opened.map(({ id, title, bundleId }) => ({
								window_id: id,
								title,
								app: bundleId || record.state.app,
								owner_window_id: windowId,
							})),
						}
					: {}),
				...(overlapMs === undefined ? {} : { overlap_ms: overlapMs }),
				...(invokeMenu ? { invokeMenu } : {}),
				ok: !failed.length,
				verified:
					!failed.length &&
					!!(
						request.expect?.checks?.length ||
						request.expect?.window_title ||
						request.expect?.expect_exists?.length ||
						request.expect?.expect_absent?.length
					),
				...fieldResult,
				steps: results,
				failed_checks: failed,
				images,
			};
		};
		try {
			return await runInInputScope(
				{
					target: { pid, windowId },
					interruption: () => {
						try {
							guard();
							return undefined;
						} catch (error) {
							return String(error);
						}
					},
				},
				() => (request.label ? withCursorIdentity(request.label, run) : run()),
			);
		} catch (error) {
			this.revoke(windowId);
			if (!results.length) throw error;
			throw new Error(`${results.length} step(s) dispatched; observe again before retrying. ${String(error)}`);
		} finally {
			stopVision?.abort();
			if (vision) await vision.catch(() => undefined);
			this.busy.delete(windowId);
		}
	}
}
