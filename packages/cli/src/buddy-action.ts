import { setTimeout as sleep } from "node:timers/promises";
import type { AXTreeElement, AppState, AppStateOptions, MacOSHostComputer } from "@opencua/core";
import {
	AX_PRESS_ACTION,
	type AppApprovalStore,
	type StopStatusSource,
	StopSwitch,
	describeUserStop,
	runInInputScope,
} from "@opencua/core/light";
import type { Command } from "commander";
import { approvalFromEnv } from "./host-computer.js";
import { resolveLayout } from "./layout.js";
import { resolveCursorMotion } from "./lifecycle-commands.js";
import type { GlobalOptions } from "./read-commands.js";

type BuddyComputer = Pick<
	MacOSHostComputer,
	| "getAppState"
	| "assertObservationCurrent"
	| "performAction"
	| "setValue"
	| "isWebElement"
	| "elementHitAt"
	| "drag"
	| "close"
>;
type BuddyComputerSpec = {
	readonly cursorRequested: boolean;
	readonly appApproval: AppApprovalStore;
	readonly delivery: "background";
	readonly disableBackgroundActivation: boolean;
};
type AppIdentity = { readonly bundleId: string; readonly pid: number };
type ControlKind = "field" | "menu" | "drag";
type Replay = {
	readonly mode: "press" | ControlKind;
	readonly label: string;
	readonly expected: string;
};
type LabeledElement = AXTreeElement & { readonly label: string };
type BuddyIntent = { readonly mode: "observe" } | Replay;
type WindowObservation = Awaited<ReturnType<typeof observeWindow>>;
type VerifiedAction = {
	readonly send: () => Promise<void>;
	readonly verified: (after: WindowObservation) => boolean;
};

interface BuddyActionDependencies {
	readonly prepare?: () => void;
	readonly stop?: StopStatusSource;
	readonly approval?: AppApprovalStore;
	readonly runningApps?: () => Promise<readonly AppIdentity[]>;
	readonly createComputer?: (spec: BuddyComputerSpec) => Promise<BuddyComputer>;
	readonly pause?: (milliseconds: number) => Promise<void>;
	readonly write?: (line: string) => void;
}

const MAX_AX_ELEMENTS = 4096;
const OBSERVATION: Readonly<AppStateOptions> = {
	requireWindow: true,
	includeScreenshot: false,
	includeMenuBar: false,
	visibleOnly: true,
	maxElements: MAX_AX_ELEMENTS,
	settleMs: 0,
};
const READBACK_ATTEMPTS = 3;
const READBACK_INTERVAL_MS = 100;
const MAX_BUTTON_LABELS = 32;
const MAX_LABEL_LENGTH = 160;
const FIELD_ROLES = new Set(["AXTextArea", "AXTextField", "AXSearchField", "AXComboBox"]);
const DRAG_ITEM_ROLES = new Set(["AXRow", "AXCell", "AXListItem", "AXTreeItem", "AXIcon"]);
const DROP_CONTAINER_ROLES = new Set(["AXList", "AXOutline", "AXTable", "AXGroup", "AXBrowser"]);

export function registerBuddyActionCommand(program: Command, deps: BuddyActionDependencies = {}): void {
	program
		.command("buddy-action")
		.description("Observe or replay window-scoped AX controls in the background (requires --json)")
		.argument("<bundleId>", "exact bundle ID of a running app")
		.argument("[label]", "exact AX label of the control or drag source")
		.argument("[expected]", "new visible text, field replacement text, or drag destination label")
		.option("--observe", "list compact AX button labels without acting")
		.option("--frames", "include global button frames and semantic controls for a Buddy demonstration")
		.option("--kind <kind>", "replay field, menu, or drag instead of pressing a button")
		.option("--window-id <id>", "bind to this exact window ID", parseWindowId)
		.option("--receipt-window", "include the verified window ID for the next replay step")
		.allowExcessArguments(false)
		.action(
			async (
				bundleId: string,
				label: string | undefined,
				expected: string | undefined,
				options: {
					readonly observe?: boolean;
					readonly frames?: boolean;
					readonly kind?: string;
					readonly windowId?: number;
					readonly receiptWindow?: boolean;
				},
			) => {
				const globals = program.opts<GlobalOptions>();
				if (globals.json !== true) throw new Error("buddy-action requires --json");
				if (globals.targetPid !== undefined || globals.targetBundleId !== undefined) {
					throw new Error("buddy-action takes its target only from the positional bundleId");
				}
				if (!hasText(bundleId)) throw new Error("buddy-action requires a nonempty bundleId");
				const intent = parseIntent(options, label, expected);
				if (options.frames && intent.mode !== "observe") throw new Error("--frames requires --observe");
				const stop = deps.stop ?? new StopSwitch();
				if (intent.mode !== "observe") assertNotStopped(stop);
				const appApproval = deps.approval ?? approvalFromEnv(process.env);
				const approval = appApproval.decide(bundleId);
				if (approval === "denied") throw new Error("Computer Use is not allowed to use this app.");
				if (approval !== "approved") throw new Error("Computer Use needs your approval to use this app.");

				deps.prepare?.();
				const apps =
					deps.runningApps === undefined
						? (await import("@opencua/core")).getRunningApplications()
						: await deps.runningApps();
				const matches = apps.filter((app) => app.bundleId === bundleId);
				const app = matches[0];
				if (matches.length !== 1 || app === undefined) {
					throw new Error("buddy-action requires exactly one running app with the given bundleId");
				}
				const computer = await (deps.createComputer ?? createBuddyComputer)({
					cursorRequested: intent.mode !== "observe" && globals.cursor !== false,
					appApproval,
					delivery: "background",
					disableBackgroundActivation: intent.mode === "drag",
				});
				const result = await runBuddyAction(
					computer,
					{
						...intent,
						bundleId,
						pid: app.pid,
						frames: options.frames === true,
						windowId: options.windowId,
						receiptWindow: options.receiptWindow === true,
					},
					{ stop, pause: deps.pause ?? sleep },
				);
				(deps.write ?? ((line) => process.stdout.write(line)))(`${JSON.stringify(result)}\n`);
			},
		);
}

function parseIntent(
	{ observe, kind }: { readonly observe?: boolean; readonly kind?: string },
	label: string | undefined,
	expected: string | undefined,
): BuddyIntent {
	if (kind !== undefined && kind !== "field" && kind !== "menu" && kind !== "drag") {
		throw new Error("--kind must be field, menu, or drag");
	}
	if (observe && kind === undefined && label === undefined && expected === undefined) return { mode: "observe" };
	if (!observe && hasText(label) && expected !== undefined && (kind === "field" || hasText(expected))) {
		return { mode: kind ?? "press", label, expected };
	}
	throw new Error("use --observe with bundleId alone (no --kind), or supply bundleId, label and expectedVisibleText");
}

function parseWindowId(raw: string): number {
	const id = Number(raw);
	if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(id) || id <= 0 || id > 0xffff_ffff) {
		throw new Error("--window-id must be a positive WindowServer ID");
	}
	return id;
}

async function createBuddyComputer({
	cursorRequested,
	disableBackgroundActivation,
	...spec
}: BuddyComputerSpec): Promise<BuddyComputer> {
	const { MacOSHostComputer, NOOP_POINTER_OVERLAY, agentCursorEnabled } = await import("@opencua/core");
	const options =
		cursorRequested && agentCursorEnabled()
			? { ...spec, cursorMotion: resolveCursorMotion(resolveLayout().configPath) }
			: { ...spec, overlay: NOOP_POINTER_OVERLAY };
	if (!disableBackgroundActivation) return new MacOSHostComputer(options);
	// The controller reads this once, synchronously, when constructed. A drag must not prime a key window.
	const previous = process.env["OPENCUA_BACKGROUND_ACTIVATION"];
	process.env["OPENCUA_BACKGROUND_ACTIVATION"] = "off";
	try {
		return new MacOSHostComputer(options);
	} finally {
		if (previous === undefined) Reflect.deleteProperty(process.env, "OPENCUA_BACKGROUND_ACTIVATION");
		else process.env["OPENCUA_BACKGROUND_ACTIVATION"] = previous;
	}
}

async function runBuddyAction(
	computer: BuddyComputer,
	request: AppIdentity &
		BuddyIntent & {
			readonly frames: boolean;
			readonly windowId: number | undefined;
			readonly receiptWindow: boolean;
		},
	{ stop, pause }: { readonly stop: StopStatusSource; readonly pause: (milliseconds: number) => Promise<void> },
) {
	try {
		const before = await observeWindow(computer, request, request.windowId);
		const buttons = before.elements.filter(
			(element) => element.role === "AXButton" && element.actions.includes(AX_PRESS_ACTION),
		);
		const labels = new Map<string, number>();
		for (const { label } of buttons) {
			if (hasText(label)) labels.set(label, (labels.get(label) ?? 0) + 1);
		}
		if (request.mode === "observe") {
			const buttonLabels = [...labels]
				.filter(([label, count]) => count === 1 && safeLabel(label))
				.slice(0, MAX_BUTTON_LABELS)
				.map(([label]) => label);
			const result = { ok: true, mode: "observe", bundleId: request.bundleId, buttonLabels };
			if (!request.frames) return result;
			const frames = buttons.flatMap(({ label, frame }) => {
				if (!label || !buttonLabels.includes(label)) return [];
				return [{ label, ...globalFrame(before, frame) }];
			});
			const observed = semanticControls(before);
			const controls = [...observed.values()].map(({ kind, element }) => {
				const control = { kind, label: element.label, ...globalFrame(before, element.frame) };
				if (kind !== "drag") return control;
				const parentLabels: string[] = [];
				for (const parent of ancestors(before.parents, element.id)) {
					if (parent.label !== null && observed.get(`drag:${parent.label}`)?.element.id === parent.id) {
						parentLabels.push(parent.label);
					}
				}
				return { ...control, parentLabels };
			});
			return { ...result, windowId: before.windowId, frames, controls };
		}
		const { bundleId, pid, mode, label, expected } = request;
		const button = labels.get(label) === 1 ? buttons.find((element) => element.label === label) : undefined;
		if (before.observationKey === undefined) throw new Error("buddy-action has no current AX observation to act");
		const action = await prepareAction(computer, before, { ...request, button });
		computer.assertObservationCurrent(pid, before.observationKey);
		assertNotStopped(stop);
		await runInInputScope(
			{ target: { pid, windowId: before.windowId }, interruption: () => stopReason(stop) },
			action.send,
		);

		for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
			await pause(READBACK_INTERVAL_MS);
			const after = await observeWindow(computer, request, before.windowId);
			if (action.verified(after)) {
				return {
					ok: true,
					mode,
					verified: true,
					bundleId,
					buttonLabel: label,
					expectedVisibleText: expected,
					...(request.receiptWindow ? { windowId: before.windowId } : {}),
				};
			}
		}
		throw new Error(`buddy-action sent ${mode} once but could not verify the expected result; do not retry blindly`);
	} finally {
		await computer.close();
	}
}

async function prepareAction(
	computer: BuddyComputer,
	before: WindowObservation,
	{ mode, label, expected, pid, button }: AppIdentity & Replay & { readonly button: AXTreeElement | undefined },
): Promise<VerifiedAction> {
	if (mode === "press" || mode === "menu") {
		const target = mode === "press" ? button : semanticControls(before).get(`menu:${label}`)?.element;
		if (target === undefined) {
			const role = mode === "press" ? "AXButton" : "AXMenuItem";
			throw new Error(`buddy-action requires exactly one visible ${role} with that label and AXPress`);
		}
		if (containsText(before.elements, expected)) {
			throw new Error("buddy-action refused: expected text is already visible; no new appearance can be verified");
		}
		return {
			send: () => computer.performAction(pid, target.id, AX_PRESS_ACTION),
			verified: (after) => containsText(after.elements, expected),
		};
	}
	const controls = semanticControls(before);
	const source = controls.get(`${mode}:${label}`)?.element;
	if (source === undefined)
		throw new Error(`buddy-action requires exactly one eligible visible ${mode} with that label`);
	if (mode === "field") {
		// Native single-line setValue can begin editing by setting AXFocused. Its web path and text areas do not.
		if (source.role !== "AXTextArea" && !(await computer.isWebElement(pid, source.id))) {
			throw new Error("buddy-action cannot set this field without changing focus");
		}
		if (source.value === expected) throw new Error("buddy-action refused: field already has the expected value");
		return {
			send: () => computer.setValue(pid, source.id, expected),
			verified: (after) => {
				const field = semanticControls(after).get(`field:${label}`)?.element;
				return field?.role === source.role && field.value === expected;
			},
		};
	}
	const destination = controls.get(`drag:${expected}`)?.element;
	if (
		!DRAG_ITEM_ROLES.has(source.role) ||
		destination === undefined ||
		source.id === destination.id ||
		hasAncestor(before.parents, source.id, (item) => item.id === destination.id) ||
		hasAncestor(before.parents, destination.id, (item) => item.id === source.id)
	) {
		throw new Error("buddy-action refused: drag requires distinct source and destination with a verifiable AX move");
	}
	const from = dragPoint(before, source);
	const to = dragPoint(before, destination);
	if (
		(from.x === to.x && from.y === to.y) ||
		(await computer.elementHitAt(pid, source.id, from)).hit !== "target" ||
		(await computer.elementHitAt(pid, destination.id, to)).hit !== "target"
	) {
		throw new Error("buddy-action refused: drag endpoints do not hit both labelled targets in the observed window");
	}
	return {
		send: () => computer.drag({ from, to }),
		verified: (after) => {
			const observed = semanticControls(after);
			const moved = observed.get(`drag:${label}`)?.element;
			const parent = observed.get(`drag:${expected}`)?.element;
			return (
				moved?.role === source.role &&
				parent?.role === destination.role &&
				hasAncestor(after.parents, moved.id, (item) => item.id === parent.id)
			);
		},
	};
}

function semanticControls(view: WindowObservation) {
	const controls = new Map<string, { readonly kind: ControlKind; readonly element: LabeledElement }>();
	const labels = new Set<string>();
	for (const element of view.elements) {
		const { role, label, actions } = element;
		if (!hasText(label) || !safeLabel(label)) continue;
		const kind = FIELD_ROLES.has(role)
			? "field"
			: role === "AXMenuItem"
				? "menu"
				: DRAG_ITEM_ROLES.has(role) || DROP_CONTAINER_ROLES.has(role)
					? "drag"
					: undefined;
		if (kind === undefined) continue;
		const key = `${kind}:${label}`;
		// Count a duplicate even if it does not expose the required action.
		if (labels.has(key)) {
			controls.delete(key);
			continue;
		}
		labels.add(key);
		if (
			kind === "field" &&
			role !== "AXTextArea" &&
			!hasAncestor(view.parents, element.id, (item) => item.role === "AXWebArea")
		) {
			continue;
		}
		if (
			kind === "menu" &&
			(!actions.includes(AX_PRESS_ACTION) ||
				element.children.length > 0 ||
				hasAncestor(view.parents, element.id, (item) => item.role === "AXMenuBar" || item.role === "AXMenuBarItem"))
		) {
			continue;
		}
		controls.set(key, { kind, element: { ...element, label } });
	}
	return controls;
}

function hasAncestor(
	parents: ReadonlyMap<number, AXTreeElement>,
	id: number,
	matches: (element: AXTreeElement) => boolean,
): boolean {
	for (const parent of ancestors(parents, id)) {
		if (matches(parent)) return true;
	}
	return false;
}

function* ancestors(parents: ReadonlyMap<number, AXTreeElement>, id: number) {
	const seen = new Set([id]);
	for (let parent = parents.get(id); parent !== undefined && !seen.has(parent.id); parent = parents.get(parent.id)) {
		yield parent;
		seen.add(parent.id);
	}
}

function globalFrame(view: WindowObservation, frame: AXTreeElement["frame"]): AXTreeElement["frame"] {
	const { origin, scaleX, scaleY } = view;
	return {
		x: origin.x + frame.x * scaleX,
		y: origin.y + frame.y * scaleY,
		width: frame.width * scaleX,
		height: frame.height * scaleY,
	};
}

function dragPoint(view: WindowObservation, element: AXTreeElement) {
	const bounds = view.windowBounds;
	const frame = globalFrame(view, element.frame);
	const x = frame.x + frame.width / 2;
	const y = frame.y + frame.height / 2;
	if (
		bounds === undefined ||
		!(x >= bounds.x && y >= bounds.y && x < bounds.x + bounds.width && y < bounds.y + bounds.height)
	) {
		throw new Error("buddy-action refused: drag endpoint has no usable point in the observed window");
	}
	return { x, y };
}

async function observeWindow(computer: BuddyComputer, app: AppIdentity, windowId?: number) {
	const state = await computer.getAppState(app.pid, {
		...OBSERVATION,
		...(windowId === undefined ? {} : { windowId }),
	});
	if (state.pid !== app.pid || state.bundleId !== app.bundleId) {
		throw new Error("buddy-action target app changed");
	}
	if (state.windowId === undefined || state.windowless || state.appOnly) {
		throw new Error("buddy-action missing target window");
	}
	if (windowId !== undefined && state.windowId !== windowId) {
		throw new Error("buddy-action target window changed");
	}
	if (state.windowOffscreen !== undefined && state.windowOffscreen !== "other-space") {
		throw new Error(`buddy-action target window is not visible (${state.windowOffscreen})`);
	}
	if (state.readTimedOut) {
		throw new Error("buddy-action AX tree read timed out; observation is incomplete");
	}
	if (state.elementsTruncated) {
		throw new Error(`buddy-action AX tree truncated (element limit ${MAX_AX_ELEMENTS} or core depth limit)`);
	}
	if (!state.axAvailable || state.windowContentUnavailable || state.treeSkipped || state.treeOmitted) {
		throw new Error(
			`buddy-action AX window content unavailable (${state.axUnavailable ?? "no complete window tree"})`,
		);
	}
	if (!(state.screenshotWidth > 0 && state.screenshotHeight > 0)) {
		throw new Error("buddy-action target window has no usable viewport");
	}
	const parents = new Map<number, AXTreeElement>();
	for (const element of state.elements) {
		for (const child of element.children) parents.set(child, element);
	}
	return {
		windowId: state.windowId,
		windowBounds: state.windowBounds,
		origin: state.windowBounds ?? { x: 0, y: 0 },
		scaleX: state.windowBounds ? state.windowBounds.width / state.screenshotWidth : 1,
		scaleY: state.windowBounds ? state.windowBounds.height / state.screenshotHeight : 1,
		observationKey: state.observationKey,
		parents,
		elements: state.elements.filter(
			(element) =>
				!secureElement(element) &&
				intersectsWindow(element.frame, state) &&
				!hasAncestor(parents, element.id, secureElement),
		),
	};
}

function intersectsWindow({ x, y, width, height }: AXTreeElement["frame"], state: AppState): boolean {
	return (
		[x, y, width, height].every(Number.isFinite) &&
		width > 0 &&
		height > 0 &&
		x < state.screenshotWidth &&
		y < state.screenshotHeight &&
		x + width > 0 &&
		y + height > 0
	);
}

function secureElement(element: AXTreeElement): boolean {
	return element.secure === true || element.role === "AXSecureTextField";
}

function safeLabel(label: string): boolean {
	return label.length <= MAX_LABEL_LENGTH && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(label);
}

function hasText(text: string | null | undefined): text is string {
	return text !== null && text !== undefined && text.trim().length > 0;
}

function containsText(elements: readonly AXTreeElement[], text: string): boolean {
	return elements.some(({ label, value }) => label === text || value === text);
}

function assertNotStopped(stop: StopStatusSource): void {
	const reason = stopReason(stop);
	if (reason !== undefined) throw new Error(reason);
}

function stopReason(stop: StopStatusSource): string | undefined {
	const status = stop.status();
	return status.stopped ? describeUserStop(status) : undefined;
}
