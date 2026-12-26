import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	AX_PRESS_ACTION,
	CursorKeyedObservations,
	HandsCoordinator,
	HotFrameSource,
	InputInterrupted,
	SPOT_CACHE_TTL_MS,
	ToolFailure,
	UrlBlockedError,
	appWindowsSettled,
	axErrorAfterActing,
	clipboardUseOfMenuPath,
	currentCursorIdentity,
	dateTimeValueMatches,
	describeQuery,
	describeUserStop,
	findMatchingApp,
	hasCursorLanes,
	hasElementMatch,
	incompleteWindowTree,
	isAxMessagingTimeout,
	isDateTimePickerRole,
	locateControl,
	matchElements,
	measureOverlapMs,
	normalizeModifiers,
	openApplication,
	parseElementIndex,
	raisedOverPerson,
	resolveAppPid,
	runInInputScope,
	setElementValue,
	spaceOfWindow,
	splitAppByWindow,
	stillNamesApp,
	suggestNearMisses,
	systemUiTargetOf,
	userPresentWouldRaise,
	windowLeased,
	withCursorIdentity,
	withCursorPurpose,
	withoutSecret,
} from "@opencua/core";
import type {
	AXTreeElement,
	ActedStep,
	AppKnowledge,
	AppOpenLauncher,
	AppState,
	ControlStateSource,
	DetectedVm,
	DisplaySpaces,
	ElementMatch,
	ElementQuery,
	GuardedComputerInterface,
	HandResource,
	HandTask,
	HandsPolicy,
	HandsRunResult,
	InputObservation,
	InputTurnKeeper,
	KnowledgeApp,
	KnownTarget,
	LearnableStep,
	Point,
	Rect,
	ScreenStack,
	SeenControl,
	StopStatusSource,
	SystemPrompt,
	ToolFailureFields,
	TopLevelWindow,
	WindowClaimVia,
	WindowClaims,
	WindowProbe,
} from "@opencua/core";
import { type KnowledgeRecall, buildActionMap } from "./action-map.js";
import { cleanupDeps, cleanupLedger } from "./cleanup-ledger.js";
import { settleDeferredOutcome } from "./deferred-settle.js";
import {
	FINDER_BUNDLE_ID,
	commitsFinderRename,
	draggedFinderItems,
	finderDragFrom,
	finderDropTarget,
	finderItemNames,
	finderItemOf,
	finderNameFieldRefusal,
	finderRenameEditorId,
	finderRenameValue,
	finderSelectionRefusal,
	hasCommandChord,
	opensFinderNameEditor,
	selectedFinderItems,
	selectionCommandOfKeys,
	selectionCommandOfMenu,
} from "./finder-items.js";
import type { ResolvedTargetClick } from "./mutation-actions.js";
import type { AppRules } from "./rules-profile.js";
import {
	type FindEvidence,
	type ScrollFindChain,
	type ScrollFindResult,
	type StepFind,
	findByScrolling,
} from "./scroll-find.js";
import { staleRef } from "./snapshot-refs.js";
import { type SpacesAccess, spacesListing } from "./spaces-access.js";
import { failurePayload } from "./tool-errors.js";
import {
	type ActionDispatch,
	type BoundWindowClosed,
	type ElementFormat,
	type FollowedWindow,
	type OutcomeState,
	type PartialRead,
	type RaiseReport,
	type RunHandsChunkReport,
	type RunHandsLaneReport,
	type RunHandsReport,
	type RunHandsVisionReport,
	type RunStepReport,
	type RunStepsReport,
	SYSTEM_PROMPT_NOTE,
	type SetFieldStepReport,
	type SetFieldsReport,
	type StepDispatch,
	type ToolContent,
	type ToolResult,
	type Verification,
	type VerificationCheck,
	type WindowEvent,
	appNotRunningResult,
	compactElement,
	compactElementMatch,
	deferredHandsResult,
	describeElement,
	describeSystemPrompt,
	lockRefusalResult,
	observedActionResult,
	observedHandsResult,
	observedRunStepsResult,
	observedSetFieldsResult,
	openAppResult,
	partialRead,
	partialReadMiss,
	postActionErrorResult,
	refusalResult,
	setFieldsDelivery,
	stateResult,
	targetStateResult,
	textResult,
	verificationResult,
	withAnswerFields,
} from "./tool-result.js";
import { elementQueryFromInput, keySequenceEntries } from "./tool-schemas.js";
import type { ElementQueryInput, RunStep } from "./tool-schemas.js";
import { pollVerification, waitForVerificationChange } from "./verification-poll.js";
import { VM_NOTE, vmListing } from "./vm-report.js";
import { explainBlockedRead, unlistedOccluders } from "./window-occlusion.js";
import { windowRef } from "./window-refs.js";
import { appOwnedByWorker } from "./worker-registry.js";

/** How long the vision lane waits for the refresher's next frame before a live capture. */
const HOT_FRAME_WAIT_BUDGET_MS = 250;
/** A refresher that has not delivered its first frame yet is starting a worker and its first capture. */
const HOT_FRAME_FIRST_FRAME_BUDGET_MS = 1_500;
/** How long one targeting attempt waits before re-observing while it looks for its element. */
const TARGET_POLL_INTERVAL_MILLISECONDS = 200;
/** How long a window the app has already let go of may stay in the WindowServer's listing before the read moves on. */
const CLOSING_WINDOW_GRACE_MILLISECONDS = 800;
const MAX_REMEMBERED_TOKENS = 4096;
const CLOSING_WINDOW_POLL_MILLISECONDS = 40;
/** How long Finder may keep listing dragged files where they were after the drag returned (~0.5 s). */
const DRAG_SETTLE_POLLS = 8;
const DRAG_SETTLE_POLL_MILLISECONDS = 60;
const LANE_TURN_MILLISECONDS = 1_500;
/** How long, at most, the windows an action opened or closed are given to settle before raised_over_user is read. */
const RAISE_SETTLE_MILLISECONDS = 600;
const RAISE_SETTLE_POLL_MILLISECONDS = 60;
/** How long a shortcut that left the read unchanged is given to show the sheet or window it opens. */
const SHORTCUT_WINDOW_GRACE_MILLISECONDS = 900;
/** How long the documents an Open panel opened are waited for once it closed (read live: they came about 3 s later). */
const OPENED_DOCUMENTS_WAIT_MILLISECONDS = 5_000;
/** How long open_app with a file waits for the document's window, unless the call sets timeout_ms (launch default). */
const OPEN_DOCUMENT_WINDOW_WAIT_MILLISECONDS = 10_000;
const DEFAULT_FIND_RESULTS = 5;
const MAX_NEAR_MISSES = 5;
const MAX_ALTERNATIVES = 3;

function timingEnabled(): boolean {
	return process.env["OPENCUA_TIMING"] === "1";
}
async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
	if (!timingEnabled()) {
		return await run();
	}
	const startedAt = performance.now();
	try {
		return await run();
	} finally {
		process.stderr.write(`[timing] ${label} ${(performance.now() - startedAt).toFixed(1)}\n`);
	}
}

function delayMilliseconds(milliseconds: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, milliseconds);
	});
}

const STRICT_STATE_OPTIONS = { requireWindow: true } as const;
const STRICT_DIFF_STATE_OPTIONS = { diffOnly: true, requireWindow: true } as const;
/** A new window narrower or shorter than this is a helper surface (a 734x16 strip), not a window to bind to. */
const MIN_NEW_WINDOW_EDGE = 50;
// A baseline read only needs element facts; capturing the window image here cost a screen grab
// per element step for pixels nothing looked at.
const FIELD_VERIFY_STATE_OPTIONS = { requireWindow: true, settleMs: 80, includeScreenshot: false } as const;
/**
 * The element maps that came from a read of the target window's whole tree (no truncation, skipped subtree, timeout
 * or unavailable content): only such a read can prove a control is the one of its kind.
 */
const WHOLE_TREES = new WeakSet<ReadonlyMap<number, AXTreeElement>>();
/** The outcome is only a token/diff, so cap the walk well below the full-tree budget. */
const FAST_OUTCOME_MAX_ELEMENTS = 250;
/**
 * How long a token's own read may stand in for a new one when a targeting call names a control the app is known to
 * keep: about a model turn. Past it, or once anything else was observed, the window is read again.
 */
const FRESH_TOKEN_MILLISECONDS = 10_000;

export interface MutationOptions {
	/** Read back a single field from the post-action tree, without another accessibility walk. */
	readonly valueCheck?: { readonly elementIndex: number; readonly value: string };
	/** Return the whole accessibility tree in the post-action observation instead of only the diff. */
	readonly fullState?: boolean;
	/**
	 * Attach the post-action window image. The default answer is text-only so a verified step costs
	 * about a kilobyte instead of a hundred, and callers ask for pixels only when pixels decide the
	 * next step.
	 */
	readonly includeScreenshot?: boolean;
	/**
	 * The action maps observed screenshot coordinates onto the screen, so the window must not have
	 * moved or resized since the observation. Element, keyboard and menu actions leave this unset.
	 */
	readonly screenPoints?: boolean;
	/** The action is a menu command: it acts on the app, so an observation of an app with no window may authorize it. */
	readonly appLevel?: boolean;
	/**
	 * Read the whole tree after the action and keep it, so the next action on this app (a script's next
	 * step) can resolve its target against it instead of walking the UI again. The answer is still the
	 * diff-only state a plain read would have produced.
	 */
	readonly retainTree?: boolean;
	/**
	 * The action's effect can land anywhere in the window (a drag, a menu command's new row): its outcome is read whole,
	 * comparable with the observation, and a read that shows nothing changed is reported as no_change.
	 */
	readonly definiteNoChange?: boolean;
	/**
	 * A Finder command that ends with a name edited in place (File > New Folder): the answer says whether that editor
	 * is open, since text typed without it selects files by name instead of naming the new folder.
	 */
	readonly opensNameEditor?: boolean;
	/**
	 * A Finder command that acts on the selection (Return, File > Rename): refused, with nothing sent, when the selection
	 * is no longer the one the last read showed (an Escape or a click can move it to another row).
	 */
	readonly selectionCommand?: string;
	/**
	 * The keys hold a Command chord. A shortcut can open a sheet or window the app shows a moment after it answered the
	 * key (Go to Folder on a Save sheet comes from the panel service), so a read that shows nothing waits for one, bounded.
	 */
	readonly shortcut?: boolean;
	/** A drag in Finder: the files it carries are read before it and looked for after it, so a drag that moved none says so. */
	readonly finderDrag?: FinderDrag;
	/**
	 * The input answers a dialog with its Cancel (Escape, Command-period): an Open panel it closes opened no documents,
	 * so the read returns to where the panel came from without waiting for any.
	 */
	readonly dismissesDialog?: boolean;
	/** The observed element the input goes to, by id: what it is (a Cancel or New Folder button) tells what to expect of it. */
	readonly targetElement?: number;
	/**
	 * The app a menu command hands the selected documents to (Finder's File > Open With), by the name its windows are
	 * listed under: the windows it opens for them are this action's too.
	 */
	readonly opensIn?: string;
	/**
	 * The action as a run_steps step, for what the session learns from it (see AppKnowledge). An action that gives none
	 * is learned from as one no route can hold.
	 */
	readonly learn?: LearnableStep;
}

/** Where a drag starts, in observation coordinates, and whether Option makes it a copy (the files then stay). */
interface FinderDrag {
	readonly from_x: number;
	readonly from_y: number;
	readonly to_x: number;
	readonly to_y: number;
	readonly modifiers?: readonly string[] | undefined;
}

export interface ObservationOptions {
	/** Omit the image: the cheapest way to re-index elements before an element action. */
	readonly includeScreenshot?: boolean;
	/**
	 * Skip the accessibility walk and the settle wait, and answer with the capture only: the
	 * cheapest observation, for previews and for callers that already hold the tree. No element
	 * ids are produced, so no observation token is issued for it.
	 */
	readonly includeAccessibilityTree?: boolean;
	/** Cap the settle wait before capture; 0 skips the wait for a UI the caller knows is still. */
	readonly settleMs?: number;
	/** Cap the accessibility elements returned for this observation. */
	readonly maxElements?: number;
	/** Return only elements fully visible in the observed window. */
	readonly visibleOnly?: boolean;
	/** Include the application menu bar, which is app chrome rather than window content. */
	readonly includeMenuBar?: boolean;
	/**
	 * Observe only the subtree rooted at this element id from the previous observation of the
	 * same app. Ids restart at 0 inside the subtree, which is how a capped or truncated tree is
	 * explored a branch at a time instead of raising max_elements.
	 */
	readonly subtreeOf?: number;
	/**
	 * Observe this WindowServer window id instead of the app's focused window. Use a candidate
	 * from `windowCandidates` when an app has several windows.
	 */
	readonly windowId?: number;
	readonly elementFormat?: ElementFormat;
}

export interface ObserveRequest extends ObservationOptions {
	readonly app: string;
	readonly diffOnly: boolean;
	/**
	 * Observe the app itself, bound to none of its windows (its menu bar): the token runs app-level menu commands
	 * (File > New, Open…, the app menu), so no token is ever taken from a window the person or another agent works in.
	 */
	readonly appOnly?: boolean;
	/** Answer with an action map ranked for this goal as well (see action-map.ts); nothing more is read for it. */
	readonly actionGoal?: string;
}

/**
 * Called with a verify_state's final read, only when its app, token and window checks held and a next token is issued
 * for it; `recall` is that read's privacy-filtered live facts and, apart from them, what earlier runs learned.
 */
export type FreshStateCallback = (state: AppState, recall?: KnowledgeRecall) => void;

/** One expectation about an element, named by its observed id or by a description (see verifyCheckSchema). */
export interface VerifyCheckRequest {
	readonly element_index?: string | undefined;
	readonly target?: ElementQueryInput | undefined;
	readonly exists?: boolean | undefined;
	readonly value?: string | undefined;
	readonly label?: string | undefined;
}

export interface VerifyRequest {
	readonly probeValueSettable?: boolean;
	readonly checks?: readonly VerifyCheckRequest[] | undefined;
	readonly windowTitle?: string | undefined;
	readonly timeoutMs?: number | undefined;
	/**
	 * Asked of every read the checks would be judged on, in order. True leaves them uncompared, reported as not verified,
	 * and ends the wait at that read, so nothing told or learned depends on what a secure field in it holds.
	 */
	readonly undecidable?: (state: AppState) => boolean;
}

export interface SetFieldUpdate {
	readonly element_index: string;
	readonly value: string;
}

/** Dispatches one click on a control the session resolved by description. */
export type ResolvedTargetDispatcher = (
	targetPid: number,
	observation: InputObservation,
	target: ResolvedTargetClick,
) => Promise<ActionDispatch>;

export interface FindElementsRequest {
	readonly app: string;
	readonly query: ElementQuery;
	readonly windowId?: number;
	readonly maxResults?: number;
	readonly maxElements?: number;
	readonly includeScreenshot?: boolean;
}

export interface ClickTargetRequest {
	readonly app: string;
	readonly query: ElementQuery;
	readonly index?: number;
	/** How long to keep looking for the element before giving up; 0 acts on what is there now. */
	readonly timeoutMs?: number;
	readonly press?: "auto" | "accessibility" | "pointer";
	readonly hoverFirst?: boolean;
	readonly clickCount?: number;
	readonly mouseButton?: "left" | "right" | "middle";
	readonly expect?: VerifyRequest;
	readonly fullState?: boolean;
	readonly includeScreenshot?: boolean;
	readonly windowId?: number;
}

export interface OpenAppRequest {
	readonly name: string;
	readonly timeoutMs?: number;
	/** An absolute document path to open in the app (a folder for Finder); the answer names the window it opened. */
	readonly file?: string;
	/** Quit the app instead, without activating it; refused unless this session launched it. */
	readonly quit?: boolean;
}

/**
 * Step-type knowledge the session needs to run a batch: which observed element a step
 * targets (if any), how to validate it against the token observation, and how to dispatch it.
 */
export interface StepTarget {
	readonly query: ElementQuery;
	/** Which match to use, best first. */
	readonly index: number;
	/** Look past the edge of the window for it: scroll the area a page at a time, and read the pixels too. */
	readonly find?: StepFind;
	/** The step named a known control: matched by what was learned of it first, and waited for when its window opens. */
	readonly control?: string;
}

export interface StepWait {
	readonly query?: ElementQuery;
	/** Wait for the query to stop matching instead of to start matching. */
	readonly gone: boolean;
	readonly windowTitle?: string;
	readonly timeoutMs: number;
}

/** Lets the caller watch a batch progress and stop it between steps. */
export type RunPace = "verified" | "fast";

export interface RunControl {
	/**
	 * `verified` (default) reads the UI before every step that names an element. `fast` resolves the targets
	 * known up front against one read and runs only cheap guards between steps, for a person-like chain.
	 */
	readonly pace?: RunPace;
	readonly signal?: AbortSignal;
	readonly onProgress?: (completed: number, total: number, message: string) => void;
	/**
	 * The input turns the caller keeps across its calls (a script, for its whole run): the batch runs in the turn kept
	 * for its app instead of taking and letting go of one of its own.
	 */
	readonly turns?: InputTurnKeeper;
	/**
	 * Set by a caller that must prove each step's control on the read it is sent on (run_goals): every described target,
	 * including the re-match after a stale control, is resolved by this judge alone, on that read, right before input.
	 * A refusal stops the batch at that step with nothing sent for it. A step that names no described target (an id, a
	 * point, a search) is refused, and the batch reads at verified pace.
	 */
	readonly admit?: StepAdmission;
	/**
	 * Told the whole read `expect` was judged on, when it is of the window the batch acted in and earned the next token.
	 * A caller with checks of its own then needs no second read of the same state.
	 */
	readonly onOutcome?: FreshStateCallback;
}

/** The read a run_steps step resolves its control in: its elements and whether it covered the whole window tree. */
export interface StepAdmissionRead {
	readonly elements: readonly AXTreeElement[];
	readonly whole: boolean;
}

/** The one element a step may act on in that read, or a fixed code saying why none may be. */
export type StepAdmission = (
	step: RunStep,
	position: number,
	read: StepAdmissionRead,
) => { readonly element: AXTreeElement } | { readonly refused: string };

export interface RunHandsVisionOptions {
	readonly includeScreenshot?: boolean;
	readonly settleMs?: number;
	readonly maxElements?: number;
}

type HandsLaneValue = readonly RunStepReport[] | HandsVisionCapture;

/** A chunk's expect on the read after its input: the verification, or why the read failed. */
type HandsChunkCheck = { readonly verification: Verification } | { readonly error: string };

/**
 * The lanes a chunked hands call started: every task in start order, its chunk, each chunk's scheduler run, and the
 * result of each chunk's expect.
 */
interface HandsChunkRun {
	readonly tasks: HandTask<HandsLaneValue>[];
	readonly taskChunk: number[];
	readonly runs: { readonly offset: number; readonly result: Promise<HandsRunResult<HandsLaneValue>> }[];
	readonly checks: Map<number, HandsChunkCheck>;
	started: number;
}

/**
 * One guarded two-handed batch sharing a single observation token. Keyboard and pointer lanes
 * are explicit sequences; vision is an optional concurrent capture. The overlap policy is a
 * resource decision, not a promise: attended focus conflicts always serialize.
 */
export interface RunHandsChunk {
	readonly keyboard: readonly RunStep[];
	readonly pointer: readonly RunStep[];
	readonly vision?: RunHandsVisionOptions | undefined;
	/** What each hand means to do: its cursor's purpose while it runs, echoed in its lane report. */
	readonly intent?: { readonly [lane in RunHandsLaneReport["lane"]]?: string | undefined } | undefined;
	/** Checked on a fresh read once this chunk's input ends; a miss sends no later chunk. */
	readonly expect?: VerifyRequest | undefined;
}

export interface RunHandsRequest {
	readonly app: string;
	readonly token: string;
	/** Run in order; the lanes inside one chunk overlap. A plain run_hands call is one chunk. */
	readonly chunks: readonly RunHandsChunk[];
	readonly overlap: HandsPolicy;
	readonly expect?: VerifyRequest | undefined;
	/** Undefined takes the deferred outcome for eligible input-only calls; "live" always reads. */
	readonly outcomeMode?: "live" | "deferred" | undefined;
	readonly fullState: boolean;
	readonly includeScreenshot: boolean;
}

interface HandsVisionImage {
	readonly base64: string;
	readonly mimeType: "image/png" | "image/jpeg";
	readonly width: number;
	readonly height: number;
}

interface HandsVisionCapture {
	readonly image: HandsVisionImage | undefined;
	readonly unavailable?: string;
	readonly durationMs: number;
	readonly frameAgeMs?: number;
	readonly hot?: boolean;
}

export interface StepDispatchOptions {
	/** The final type_text is covered by the outcome read; earlier writes keep their fence. */
	readonly settleWrite?: boolean;
}

/**
 * Why the current caller may not use app `pid`: a refusal naming the worker that holds it, or undefined when the app
 * is free or the caller is that worker (the cursor identity in scope says which).
 */
export type AppOwnershipProbe = (pid: number) => string | undefined;

export interface RunStepDriver {
	readonly elementIndex: (step: RunStep) => number | undefined;
	/** The described element a step acts on, resolved against a fresh read right before it runs. */
	readonly target: (step: RunStep) => StepTarget | undefined;
	readonly wait: (step: RunStep) => StepWait | undefined;
	/** The same step naming the element its target resolved to. */
	readonly resolve: (step: RunStep, elementIndex: number) => RunStep;
	/** The same step aimed at a screen point (global logical points) where text was read from the window's pixels. */
	readonly resolveAtPoint: (step: RunStep, observation: InputObservation, point: Point) => RunStep;
	readonly validate: (step: RunStep, observation: InputObservation) => void;
	readonly dispatch: (
		step: RunStep,
		targetPid: number,
		observation: InputObservation,
		actions?: readonly string[],
		options?: StepDispatchOptions,
	) => Promise<StepDispatch>;
}

type Mutation = (
	targetPid: number,
	observation: InputObservation,
	elements: ObservedElementIdentity | undefined,
	// biome-ignore lint/suspicious/noConfusingVoidType: a mutation may report how it dispatched input, or report nothing when its route is not known to it
) => Promise<ActionDispatch | void>;
type Validation = (observation: InputObservation, elements: ObservedElementIdentity | undefined) => void;
type ObservedElementIdentity = ReadonlyMap<
	number,
	{
		readonly role: string;
		readonly label: string | null;
		readonly value: string | null;
		readonly y: number;
		readonly actions: readonly string[];
		/** Where it was observed, in the observation's frame space: where the drawn cursor heads before it is pressed. */
		readonly frame: Rect;
		readonly secure?: true;
	}
>;

type TargetLookup<T> = { readonly found: T } | { readonly missing: string };
type ElementFinder<T> = (elements: ReadonlyMap<number, AXTreeElement>) => TargetLookup<T>;

/** What a run_steps chain resolves its element targets against, and whether to keep that read between steps. */
type ChainTree = ScrollFindChain;

function findQueryTarget(target: StepTarget): ElementFinder<ReturnType<typeof matchElements>[number]> {
	return (elements) => {
		const match = matchElements([...elements.values()], target.query)[target.index];
		return match === undefined
			? {
					missing: `no element in the current window matches ${describeQuery(target.query)}${target.index > 0 ? ` at position ${target.index}` : ""}`,
				}
			: { found: match };
	};
}

/** The element a verify check is about, in the read it checks: by observed id, or by description, best match first. */
function checkedElement(
	check: VerifyCheckRequest,
	elements: readonly AXTreeElement[],
	byId: ReadonlyMap<number, AXTreeElement>,
): { readonly subject: string; readonly element: AXTreeElement | undefined; readonly described: boolean } {
	if (check.target === undefined) {
		if (check.element_index === undefined) {
			throw new Error("a verify check names its element by element_index or target");
		}
		const index = parseElementIndex(check.element_index);
		return { subject: `element ${index}`, element: byId.get(index), described: false };
	}
	const query = elementQueryFromInput(check.target);
	return { subject: describeQuery(query), element: matchElements(elements, query)[0]?.element, described: true };
}

function findObservedElement(
	elementIndex: number,
	observedIdentity: ReturnType<ObservedElementIdentity["get"]>,
): ElementFinder<AXTreeElement> {
	return (elements) => {
		const element = elements.get(elementIndex);
		if (element !== undefined && (observedIdentity === undefined || sameElementIdentity(observedIdentity, element))) {
			return { found: element };
		}
		// A fresh read numbers controls anew: a slow control that answered in one read and not the other (its subtree
		// read or skipped) shifts every later id. The observed control, still the only one of its kind, keeps its place.
		const moved =
			observedIdentity === undefined
				? []
				: [...elements.values()].filter((candidate) => sameElementIdentity(observedIdentity, candidate));
		if (moved.length === 1 && moved[0] !== undefined) {
			return { found: moved[0] };
		}
		return element === undefined
			? { missing: `element ${elementIndex} is not present in the latest observation` }
			: {
					missing: `element ${elementIndex} is now ${element.role} "${withoutSecret(element).label ?? ""}", not the observed control; re-observe`,
				};
	};
}

/** The control a step report names. */
function resolvedAs(element: AXTreeElement): NonNullable<RunStepReport["resolved_element"]> {
	return { id: element.id, role: element.role, label: withoutSecret(element).label };
}

/** A step's control as the caller's judge picks it from the read it is resolved in; nothing else is matched. */
function findAdmittedTarget(admit: StepAdmission, step: RunStep, position: number): ElementFinder<ElementMatch> {
	return (elements) => {
		const verdict = admit(step, position, { elements: [...elements.values()], whole: WHOLE_TREES.has(elements) });
		return "refused" in verdict
			? {
					missing: `the control this step names was refused on the read before input (${verdict.refused}); nothing was sent for it`,
				}
			: { found: { element: verdict.element, score: 0, matchedBy: ["admitted"] } };
	};
}

/** A known control as a step target: what was learned of it first, then its name as a plain description. */
function findKnownControl(target: StepTarget, known: KnownTarget): ElementFinder<ElementMatch> {
	return (elements) => {
		const live = [...elements.values()];
		const element = locateControl(live, known.candidates) ?? matchElements(live, target.query)[target.index]?.element;
		return element === undefined
			? { missing: `known control ${JSON.stringify(target.control)} is not in the current window; nothing was sent` }
			: { found: { element, score: 0, matchedBy: ["control"] } };
	};
}

/** A step as learning reads it: its keys as the combos they are pressed as. */
function learnableStep(step: RunStep): LearnableStep {
	return step.type === "press_keys" ? { ...step, keys: keySequenceEntries(step.keys) } : step;
}

/** What an action that does not describe itself is learned as: a step no route can hold. */
const UNLEARNABLE_STEP: LearnableStep = { type: "other" };

/** The core's refusal when an id now names another control than the read it came from. */
function isStaleControlError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("not the observed control");
}

/** A refusal to dispatch input: nothing was sent, and the caller must be told why. */
class InputRefusal extends Error {
	constructor(
		readonly reason: string,
		detail?: string,
		/** The refusal's own code, retry rule, hint and evidence, when its reason alone would lose them. */
		readonly failure?: ToolFailureFields,
	) {
		super(detail ?? `input refused: ${reason}`);
	}
}

/** Roles whose AXValue is text a person reads, never text a person edits. */
const READ_ONLY_VALUE_ROLES: ReadonlySet<string> = new Set(["AXStaticText", "AXImage"]);

/**
 * Why a value must not be written to this element, or undefined when it may be. A label, an image, or a group with no
 * value of its own takes a write as a relabel (a Save sheet's "Save As:" text) instead of filling a field.
 */
export function notEditableReason(
	index: number,
	element:
		| { readonly role: string; readonly label: string | null; readonly value: string | null; readonly secure?: true }
		| undefined,
): string | undefined {
	if (
		element === undefined ||
		!(READ_ONLY_VALUE_ROLES.has(element.role) || (element.role === "AXGroup" && element.value === null))
	) {
		return undefined;
	}
	return `element ${index} is ${element.role} "${withoutSecret(element).label ?? ""}", which holds no editable value; nothing was sent`;
}

/**
 * Whether the value read back from an element is the one that was asked for. A date picker reads its value in one
 * form whatever form the request was written in ("15 January 2027" reads back as 2027-01-15), so it is compared as
 * the date or time it is; every other value is compared as its text.
 */
function readsBackAs(
	element: { readonly role: string; readonly value: string | null } | undefined,
	requested: string,
): boolean {
	return (
		element !== undefined &&
		(element.value === requested ||
			(isDateTimePickerRole(element.role) && dateTimeValueMatches(element.value, requested)))
	);
}

export function assertEditableElement(index: number, element: Parameters<typeof notEditableReason>[1]): void {
	const reason = notEditableReason(index, element);
	if (reason !== undefined) {
		throw new InputRefusal("element-not-editable", reason);
	}
}

/**
 * How long the tree read after an action may stand in for the next action's pre-dispatch read. The
 * outcome read already waited for the UI to settle, so only a script's own glue code runs in between;
 * anything slower falls back to a fresh read.
 */
const READ_REUSE_MILLISECONDS = 300;

/** Steps that act on screen points, so a moved or resized window must stop a fast-paced chain. */
export const POINTER_STEP_TYPES: ReadonlySet<RunStep["type"]> = new Set(["click", "drag", "scroll", "hover", "pinch"]);

function needsSameBounds(step: RunStep): boolean {
	if (step.type === "window_state") return true;
	if (step.type === "drag" || step.type === "hover" || step.type === "pinch") return true;
	return step.type === "click" && !step.element_index && !step.target && !step.control;
}

/** Steps that need no window: a batch of only these may run on a windowless (menu bar) observation. */
const APP_LEVEL_STEP_TYPES: ReadonlySet<string> = new Set(["invoke_menu", "wait_for"]);

const FAST_PACE_NOTE =
	"pace: fast - the steps ran back to back without reading the UI between them (the stop switch and the window were still checked before each step); intermediate states were not individually read, only the final outcome was.";

/** A settled, complete tree read that is still the app's latest observation. */
interface ReusableRead {
	readonly observation: InputObservation;
	readonly elements: ReadonlyMap<number, AXTreeElement>;
	readonly at: number;
}

/**
 * Where an app's token, reusable read and input queue live: the pid, or for an opencua-owned surface the pid plus the
 * acting cursor, so several workers can hold tokens for one shared window and act on it at the same time.
 */
type LaneKey = number | string;

/** Whitespace and zero-width characters: a model copying a token can put one inside it (a zero-width space was). */
const TOKEN_NOISE = /(?:\s|\u200B|\u200C|\u200D|\u2060|\uFEFF)+/g;

/** A token as it was issued, from one that arrived with stray invisible characters. */
function asIssued(token: string): string {
	return token.replace(TOKEN_NOISE, "");
}

interface LiveToken {
	readonly token: string;
	readonly key: LaneKey;
	readonly observation: InputObservation;
	readonly elements: ObservedElementIdentity | undefined;
	/** True when the token answers a deferred outcome: its element ids predate the action. */
	readonly deferred: boolean;
	/** The whole read the token was issued for, kept so a known control can be resolved in it without a new read. */
	readonly read?: { readonly state: AppState; readonly elements: readonly AXTreeElement[]; readonly at: number };
}

/** What reaches a window parked on another Space, so an agent plans its route instead of learning by refusal. */
const OFF_SPACE_NOTE =
	'space "other": observe by window_id in place. Accessible controls can be pressed in the background. Keys require the app’s focused window. If WINDOW_NOT_ACCESSIBLE, check list_windows for the exact id; do not switch Spaces or substitute another document.';

/** Why a window on the current Space can still be out of reach: its app is hidden. */
const HIDDEN_NOTE =
	"hidden: the app is hidden (Cmd-H). Try get_app_state by window_id without raising it. Read exposed controls in place; do not send keys or unhide it.";

/**
 * The windows in front of a listed window, as `{app: [window ids]}` in the order the apps first cover it. Naming each
 * app once instead of once per window halves the listing of a window under a stack of one app's windows.
 */
function coversByApp(covers: readonly { readonly id: number; readonly app: string }[]): Record<string, number[]> {
	const grouped = new Map<string, number[]>();
	for (const cover of covers) {
		const ids = grouped.get(cover.app) ?? [];
		ids.push(cover.id);
		grouped.set(cover.app, ids);
	}
	return Object.fromEntries(grouped);
}

export class GuardedSession {
	private readonly tokens = new Map<string, LiveToken>();
	private readonly tokenByPid = new Map<LaneKey, string>();
	/** The tokens this process issued, newest last and bounded: what tells a used token from one of an earlier process. */
	private readonly issuedTokens = new Set<string>();
	private readonly reusableReads = new Map<LaneKey, ReusableRead>();
	/**
	 * Each lane's latest whole read of Finder, and the files it showed selected when it showed a file list: what Return or
	 * File > Rename is expected to act on.
	 */
	private readonly finderReads = new Map<
		LaneKey,
		{
			readonly observation: InputObservation;
			readonly elements: ReadonlyMap<number, AXTreeElement>;
			readonly selected: readonly string[] | undefined;
		}
	>();
	private readonly resolvedAppPids = new Map<string, number>();
	private readonly laneTurns = new Map<
		number,
		{ readonly turns: InputTurnKeeper; readonly since: number; users: number }
	>();
	private readonly resolvingApps = new Map<string, Promise<number>>();
	/** The windows behind each pre-action baseline of window ids, kept as long as the baseline: what can have closed. */
	private readonly baselineWindows = new WeakMap<readonly number[], readonly TopLevelWindow[]>();
	/** The newest listing read after the action that started from each baseline. */
	private readonly listingsAfter = new WeakMap<readonly number[], readonly TopLevelWindow[]>();
	/** Every window drawn, front to back, when each baseline was read (see raisedOverUser). */
	private readonly baselineStacks = new WeakMap<readonly number[], ScreenStack>();
	/** The window each app's latest observation named (window_id, a script's bound window), by lane like tokens. */
	private readonly boundWindows = new CursorKeyedObservations<number>(hasCursorLanes);
	/** The window each followed sheet or dialog belongs to, by its window id: where reads return when it closes. */
	private readonly dialogOwners = new Map<number, number>();
	/**
	 * Popovers and menus this session's actions opened, by window id, with the window each belongs to. The WindowServer
	 * lists one as a window of the app; accessibility names no such window, so a read of its id finds nothing (a recorded
	 * run spent four calls on one). Its controls are in its owner's tree, which is read instead.
	 */
	private readonly helperOwners = new Map<number, number>();
	/**
	 * Each window this session's actions opened, with the window the session was working in then: where reads return when
	 * it closes, as a sheet's return to its document. A pop-up list or a date picker is no dialog and has no owner in
	 * accessibility, yet it belongs to the window whose control opened it (a recorded run lost its place in Reminders when
	 * the date suggestions it had observed closed on its pick). Kept for the session: an app shows a pop-up it kept again
	 * under the same window id, which is then no new window.
	 */
	private readonly openers = new Map<number, number>();
	/** Every window a read reported as the app's focused sheet or dialog, so its close is told as a dialog's. */
	private readonly dialogWindows = new Set<number>();
	private readonly filePanels = new Map<number, "open" | "save">();
	/** The lane each reported new window went to, so two lanes of one app that see it appear never both claim it. */
	private readonly windowClaims = new Map<number, LaneKey>();
	/** The windows a call named by window_id: chosen on purpose, so a read that names none may return to them. */
	private readonly namedWindows = new Set<number>();
	/** The app of each lane running an operation now. */
	private readonly runningLanes = new Map<LaneKey, number>();
	private readonly tails = new Map<LaneKey, Promise<void>>();
	private globalTail: Promise<void> = Promise.resolve();
	private closed = false;
	private closePromise: Promise<void> | undefined;
	private appOwnership: AppOwnershipProbe = () => undefined;
	/** What earlier sessions learned about the apps driven here, and what this one learns; none unless given. */
	private knowledge: AppKnowledge | undefined;
	/** Each observed app as knowledge names it, by pid. */
	private readonly knownApps = new Map<number, KnowledgeApp>();
	/** Last seen stop-switch timestamp, to detect pause/takeover and resume transitions. */
	private lastStopStamp: string | undefined;
	/** Last seen control.json mode@updatedAt stamp, to catch pause/takeover/handback even between MCP calls. */
	private lastControlStamp: string | undefined;
	/** Tokens invalidated specifically by a user pause or takeover handoff (bounded to MAX_REMEMBERED_TOKENS). */
	private readonly handoffInvalidatedTokens = new Set<string>();
	/** Pre-handoff window target per lane, compared on the first post-handback observation. */
	private readonly preHandoffWindows = new Map<
		LaneKey,
		{
			readonly pid: number;
			readonly windowId: number;
			readonly windowTitle: string | undefined;
			readonly bundleId: string;
		}
	>();

	constructor(
		private readonly computer: GuardedComputerInterface,
		private readonly windowProbe?: WindowProbe,
		private readonly appLauncher?: AppOpenLauncher,
		private readonly systemPromptProbe?: () => readonly SystemPrompt[],
		private readonly stopSwitch?: StopStatusSource,
		private readonly hotFrames: HotFrameSource = new HotFrameSource(),
		private readonly controlState?: ControlStateSource,
	) {}

	/**
	 * Every running app. `usage` adds each app's last-used date and use count, which Spotlight answers for every app on
	 * each call (about 35 ms, and 120 ms on a process's first); a reply that leaves them out does not ask for them.
	 */
	listApps(options: { readonly usage?: boolean } = {}): Promise<ToolResult> {
		return this.enqueue(undefined, async () =>
			textResult(
				JSON.stringify(
					// Every listed app runs; only the one in front says so, which keeps the list a third smaller.
					(options.usage === false && this.computer.listAppIdentities !== undefined
						? await this.computer.listAppIdentities()
						: await this.computer.listApps()
					).map(({ isRunning: _running, isFrontmost, ...app }) =>
						isFrontmost === true ? { ...app, isFrontmost } : app,
					),
				),
			),
		);
	}

	/**
	 * Every on-screen top-level window, or only `app`'s. Titles the WindowServer withholds (from a process
	 * without Screen Recording) are filled in from the apps themselves.
	 */
	listWindows(options: { readonly app?: string } = {}): Promise<ToolResult> {
		return this.enqueue(undefined, async () => {
			const pid = options.app === undefined ? undefined : await this.resolvePid(options.app);
			const windows =
				this.windowProbe === undefined
					? []
					: // Every Space in either mode: attended input brings an off-Space window forward itself, so it is a target too.
						(
							await this.windowProbe({
								titlesFor: pid === undefined ? "all" : [pid],
								includeOffscreen: true,
								withSpaces: true,
								withStacking: true,
								withDisplays: true,
								...(pid === undefined ? {} : { ownerPid: pid, privacyFor: [pid], focusFor: [pid] }),
							})
						).filter((window) => pid === undefined || window.ownerPid === pid);
			const prompts = this.systemPromptProbe === undefined ? [] : this.systemPromptProbe();
			const spaces = this.spaces?.layout(windows) ?? [];
			const vms = this.virtualMachines?.(windows) ?? [];
			const vmOfWindow = new Map(vms.flatMap((vm) => vm.windows.map((id) => [id, vm.tool] as const)));
			return textResult(
				JSON.stringify({
					windows: windows.map((window) => ({
						window_id: window.id,
						window_ref: windowRef(window.ownerPid, window.id),
						pid: window.ownerPid,
						app: window.ownerName,
						title: window.title,
						...(vmOfWindow.has(window.id) ? { vm: vmOfWindow.get(window.id) } : {}),
						...leasedTo(this.claims, window.id),
						...(window.private === true ? { private: true } : {}),
						...(window.masked === true ? { masked: true } : {}),
						...(window.hidden === true ? { hidden: true } : {}),
						...(window.minimized === true ? { minimized: true } : {}),
						bounds: window.bounds,
						...(window.focused === true ? { focused: true } : {}),
						...(window.displayId === undefined ? {} : { display_id: window.displayId }),
						...(window.scaleFactor === undefined ? {} : { scale_factor: window.scaleFactor }),
						...(window.space === undefined
							? {}
							: {
									space: window.space.current ? "current" : "other",
									space_ids: window.space.spaceIds,
									...(window.space.display === undefined ? {} : { display: window.space.display }),
								}),
						...(window.stacking === undefined
							? {}
							: {
									z: window.stacking.z,
									occluded_by: coversByApp(window.stacking.occludedBy),
									visible_fraction: window.stacking.visibleFraction,
									...(window.stacking.frontmost === true ? { frontmost: true } : {}),
								}),
					})),
					...unlistedOccluders(windows),
					...(spaces.length === 0 ? {} : { spaces: spacesListing(spaces) }),
					...(vms.length === 0 ? {} : { vms: vms.map(vmListing), vm_note: VM_NOTE }),
					...(windows.some((window) => window.space?.current === false) ? { space_note: OFF_SPACE_NOTE } : {}),
					...(windows.some((window) => window.hidden === true) ? { hidden_note: HIDDEN_NOTE } : {}),
					...(prompts.length > 0
						? { system_prompts: prompts.map(describeSystemPrompt), system_prompt_note: SYSTEM_PROMPT_NOTE }
						: {}),
				}),
			);
		});
	}

	private spaces: SpacesAccess | undefined;
	private virtualMachines: ((windows: readonly TopLevelWindow[]) => readonly DetectedVm[]) | undefined;

	/** Where Spaces are read and switched; undefined (a computer with no Spaces) leaves them out of every answer. */
	useSpaces(spaces: SpacesAccess | undefined): void {
		this.spaces = spaces;
	}

	/** What tells which listed windows show a virtual machine's display; undefined leaves that out. */
	useVirtualMachines(probe: ((windows: readonly TopLevelWindow[]) => readonly DetectedVm[]) | undefined): void {
		this.virtualMachines = probe;
	}

	private async windowsWithSpaces(): Promise<readonly TopLevelWindow[]> {
		return this.windowProbe === undefined ? [] : await this.windowProbe({ includeOffscreen: true, withSpaces: true });
	}

	/** Every display's Spaces with the open windows on them; none on a computer with no Spaces. */
	async spacesLayout(): Promise<readonly DisplaySpaces[]> {
		this.assertOpen();
		return this.spaces?.layout(await this.windowsWithSpaces()) ?? [];
	}

	/** The virtual machines running now, with the open windows that show them. */
	async runningVirtualMachines(): Promise<readonly DetectedVm[]> {
		this.assertOpen();
		return this.virtualMachines?.(await this.windowsWithSpaces()) ?? [];
	}

	/**
	 * Moves the person's display to the Space `windowId` is on. That changes what they look at, so background delivery
	 * does it only while they are away and refuses otherwise with nothing done (USER_PRESENT_WOULD_RAISE); attended
	 * delivery always may. A window already on a Space shown needs no switch.
	 */
	async showSpaceOf(windowId: number): Promise<Record<string, unknown>> {
		this.assertOpen();
		const stopped = this.userStopped();
		if (stopped !== undefined) throw stopped;
		const spaces = this.spaces;
		if (spaces === undefined) throw new Error("Spaces are not available on this computer");
		const windows = await this.windowsWithSpaces();
		const window = windows.find((candidate) => candidate.id === windowId);
		if (window === undefined) {
			throw new Error(`window ${windowId} is not an open window; list_windows names the open ones`);
		}
		const place = spaceOfWindow(spaces.layout(windows), windowId);
		if (
			!window.space ||
			place?.displayId === undefined ||
			place.space.current !== window.space.current ||
			!window.space.spaceIds.includes(place.space.id) ||
			(window.space.display && window.space.display.toUpperCase() !== place.display.toUpperCase())
		) {
			throw new Error(`Space membership of window ${windowId} is missing or changed; list_windows again`);
		}
		const answer = {
			window_id: windowId,
			app: window.ownerName,
			space: place.space.name,
		};
		if (place.space.current) {
			return { shown: true, already: true, ...answer };
		}
		const away = this.computer.delivery !== "attended";
		if (away) {
			const presence = spaces.presence();
			if (presence.present) throw userPresentWouldRaise("Switching to the window's Space", presence, "space");
		}
		const shown = await spaces.show(window.ownerPid, windowId);
		return { shown, ...answer, ...(away ? { user_away: true } : {}) };
	}

	/** `app`'s open windows, titled, for binding a script handle to one of them by its title. */
	private appRules: ((app: { readonly name?: string; readonly bundleId?: string }) => AppRules) | undefined;

	/** Per-app rules from the rules profile (pace of batches); undefined leaves every default in force. */
	useAppRules(rules: ((app: { readonly name?: string; readonly bundleId?: string }) => AppRules) | undefined): void {
		this.appRules = rules;
	}

	/** Give this session what earlier ones learned about the apps it drives, and let it learn (see AppKnowledge). */
	useKnowledge(knowledge: AppKnowledge | undefined): void {
		this.knowledge = knowledge;
	}

	async windowsOf(app: string): Promise<{ readonly pid: number; readonly windows: readonly TopLevelWindow[] }> {
		this.assertOpen();
		const pid = await this.resolvePid(app);
		return { pid, windows: await this.windowsForPid(pid) };
	}

	async inScriptWindow<T>(app: string, windowId: number, work: () => Promise<T>): Promise<T> {
		const pid = await this.resolvePid(app, windowId);
		const release = splitAppByWindow(pid);
		try {
			return await withCursorIdentity(`script:${pid}:${windowId}`, work);
		} finally {
			release();
		}
	}

	/**
	 * The window an observation of `app` would be scoped to (`windowId` when given), for a tool that reads that window
	 * outside an observation, like a recording. It passes the observation guard (app lane, screen lock, host app
	 * restriction, browser URL block list) and the user's stop switch, reads no tree and no pixels, issues no token, and
	 * never brings the window forward: only background delivery looks past the current Space, as get_app_state does.
	 */
	observedWindow(
		app: string,
		windowId: number | undefined,
		use: (window: {
			readonly pid: number;
			readonly app: string;
			readonly bundleId: string;
			readonly windowId: number;
		}) => Promise<ToolResult>,
	): Promise<ToolResult> {
		return this.lookupApp(app, async (targetPid) =>
			this.enqueue(targetPid, async () => {
				const stopped = this.userStopped();
				if (stopped !== undefined) return refusalResult(stopped.reason, stopped.message);
				const state = await this.computer.getAppState(targetPid, {
					includeScreenshot: false,
					includeAccessibilityTree: false,
					settleMs: 0,
					probe: true,
					...(this.computer.delivery === "background" ? { requireWindow: true } : {}),
					...(windowId === undefined ? {} : { windowId }),
				});
				if (state.windowId === undefined || (windowId !== undefined && state.windowId !== windowId)) {
					throw new Error(
						windowId === undefined
							? `${state.app} has no window to read`
							: `window ${windowId} is not an open window of ${state.app}; list_windows names its windows`,
					);
				}
				return await use({
					pid: state.pid,
					app: state.app,
					bundleId: state.bundleId,
					windowId: state.windowId,
				});
			}),
		);
	}

	async observe(request: ObserveRequest): Promise<ToolResult> {
		const targetPid = await this.resolvePid(request.app, request.windowId);
		const viaOwner = await this.throughOwner(request.appOnly === true ? undefined : request.windowId, (windowId) =>
			this.observe({ ...request, windowId }),
		);
		if (viaOwner !== undefined) {
			return viaOwner;
		}
		return this.enqueue(targetPid, async () => {
			const { stopped } = this.syncControlEpoch();
			if (request.includeAccessibilityTree !== false && request.appOnly !== true) {
				this.refuseHeldWindow(targetPid, request.windowId, request.app);
			}
			const startedAt = timingEnabled() ? performance.now() : undefined;
			const stateOptions = {
				...(request.diffOnly ? STRICT_DIFF_STATE_OPTIONS : STRICT_STATE_OPTIONS),
				...(request.actionGoal === undefined ? {} : { probeValueSettable: true }),
				...(request.appOnly === true ? { appOnly: true } : {}),
				...(request.includeScreenshot === undefined ? {} : { includeScreenshot: request.includeScreenshot }),
				...(request.includeAccessibilityTree === undefined
					? {}
					: { includeAccessibilityTree: request.includeAccessibilityTree }),
				...(request.settleMs === undefined ? {} : { settleMs: request.settleMs }),
				...(request.windowId === undefined ? {} : { windowId: request.windowId }),
				...(request.maxElements === undefined ? {} : { maxElements: request.maxElements }),
				...(request.visibleOnly === undefined ? {} : { visibleOnly: request.visibleOnly }),
				...(request.includeMenuBar === undefined ? {} : { includeMenuBar: request.includeMenuBar }),
				...(request.subtreeOf === undefined ? {} : { subtreeOf: request.subtreeOf }),
			};
			let state: OutcomeState = await this.firstRead(
				targetPid,
				request.appOnly === true ? undefined : request.windowId,
				() => this.computer.getAppState(targetPid, stateOptions),
			);
			if (request.windowId === undefined && request.appOnly !== true && request.subtreeOf === undefined) {
				state = await this.defaultScope(targetPid, state, (scope) =>
					this.computer.getAppState(targetPid, { ...stateOptions, ...scope }),
				);
			}
			const follow = await this.followDialog(
				targetPid,
				state,
				request.windowId,
				() => false,
				(windowId) => this.computer.getAppState(targetPid, { ...stateOptions, diffOnly: false, windowId }),
			);
			if (follow !== undefined) {
				state = { ...follow.state, followed_window: follow.followed };
			}
			const own = this.claimObserved(targetPid, state, request.windowId);
			if (own !== undefined) {
				this.bindWindow(targetPid, own);
				state = await this.computer.getAppState(targetPid, { ...stateOptions, diffOnly: false, windowId: own });
				this.claimObserved(targetPid, state, own);
			}
			const timing = startedAt === undefined ? undefined : { capture: Math.round(performance.now() - startedAt) };
			this.assertOpen();
			const observation = this.computer.getInputObservation(targetPid);
			const token = this.issueForObservation(observation, state);
			// A read scoped to a named window is reusable too: the reads after it stay on that window (bindWindow).
			if (
				token !== undefined &&
				request.maxElements === undefined &&
				request.includeMenuBar === undefined &&
				request.subtreeOf === undefined
			) {
				this.rememberRead(targetPid, observation, state);
			}
			const observed = stateResult(
				state,
				token,
				request.elementFormat,
				timing,
				request.maxElements === undefined && request.subtreeOf === undefined,
				this.knowledge?.observe(state, observation),
			);
			const result =
				request.actionGoal === undefined
					? observed
					: withAnswerFields(observed, {
							action_map: buildActionMap({
								goal: request.actionGoal,
								state,
								recall: this.knowledge?.recall(state, observation),
								partial:
									request.maxElements !== undefined ||
									request.subtreeOf !== undefined ||
									request.visibleOnly === true,
							}),
						});
			const handoffChange = stopped ? undefined : this.takeHandoffChange(targetPid, state, observation?.windowId);
			return handoffChange === undefined
				? result
				: withAnswerFields(result, { changed_since_handoff: handoffChange });
		});
	}

	/**
	 * A plain observation of `app` for an answer that would leave its caller with no live token: of `windowId` when the
	 * call named one, else of the window the app's reads are bound to, and of the app's default scope when that window
	 * cannot be read (it closed). It is the observation the caller would ask for next, through the same guard.
	 */
	async observeAgain(app: string, windowId?: number): Promise<ToolResult> {
		const request = { app, diffOnly: false, includeScreenshot: false, elementFormat: "table" as const };
		const window = windowId ?? this.boundWindows.get(await this.resolvePid(app));
		if (window !== undefined) {
			try {
				return await this.observe({ ...request, windowId: window });
			} catch {
				// That window is gone or unreadable: the read below names the window the app's work goes on in.
			}
		}
		return await this.observe(request);
	}

	/**
	 * Answer "what is this thing I am describing?" without spreading the whole tree: one
	 * accessibility walk (no pixels unless asked), the ranked matches with their ids, and the
	 * one-use token for those ids. A miss is an honest answer that names near misses.
	 */
	findElements(request: FindElementsRequest): Promise<ToolResult> {
		return this.lookupApp(request.app, async (targetPid) => {
			const viaOwner = await this.throughOwner(request.windowId, (windowId) =>
				this.findElements({ ...request, windowId }),
			);
			if (viaOwner !== undefined) {
				return viaOwner;
			}
			return this.enqueue(targetPid, async () => {
				this.refuseHeldWindow(targetPid, request.windowId, request.app);
				const query = describeQuery(request.query);
				// A control the app is known to keep is answered from the read the caller's fresh token came from: the ids are
				// that token's, which stays the one to act with. Anything else, or a miss in that read, is read anew.
				const fresh =
					request.includeScreenshot === true || request.maxElements !== undefined
						? undefined
						: this.freshKnownRead(targetPid, request.windowId, request.query);
				const known = fresh === undefined ? [] : matchElements(fresh.read.elements, request.query);
				if (fresh !== undefined && known.length > 0) {
					return targetStateResult(
						fresh.read.state,
						{
							found: true,
							query,
							matchCount: known.length,
							matches: known
								.slice(0, request.maxResults ?? DEFAULT_FIND_RESULTS)
								.map((match) => compactElementMatch(match)),
							reused_observation: true,
						},
						{ token: fresh.token },
					);
				}
				const observed = await this.firstRead(targetPid, request.windowId, () =>
					this.observeApp(targetPid, {
						includeScreenshot: request.includeScreenshot === true,
						...(request.windowId === undefined ? {} : { windowId: request.windowId }),
						...(request.maxElements === undefined ? {} : { maxElements: request.maxElements }),
					}),
				);
				const matches = matchElements(observed.state.elements, request.query);
				const found = matches.length > 0;
				// The best match is where the agent looks next: it is outlined in the window's border.
				this.showReadingRegion(targetPid, observed.observation, matches[0]?.element.frame);
				return targetStateResult(
					observed.state,
					{
						found,
						query,
						matchCount: matches.length,
						matches: matches
							.slice(0, request.maxResults ?? DEFAULT_FIND_RESULTS)
							.map((match) => compactElementMatch(match)),
						...(found
							? {}
							: {
									nearMisses: suggestNearMisses(observed.state.elements, request.query, MAX_NEAR_MISSES).map(
										(element) => compactElement(element),
									),
									message: `no element matched ${query}; nothing was clicked or changed. The near misses name what this screen offers.`,
									...partialReadMiss(observed.state, query),
								}),
					},
					{
						token: this.issueForObservation(observed.observation, observed.state),
						includeScreenshot: request.includeScreenshot === true,
					},
				);
			});
		});
	}

	/**
	 * Act on a described element in one call: resolve it, wait for it to appear when the caller
	 * gave patience, dispatch through the route the control supports, and answer with the fresh
	 * outcome. A miss dispatches nothing and names what the screen did offer.
	 */
	clickTarget(request: ClickTargetRequest, dispatchTarget: ResolvedTargetDispatcher): Promise<ToolResult> {
		return this.lookupApp(request.app, async (targetPid) => {
			const viaOwner = await this.throughOwner(request.windowId, (windowId) =>
				this.clickTarget({ ...request, windowId }, dispatchTarget),
			);
			if (viaOwner !== undefined) {
				return viaOwner;
			}
			const pressedKnown = await this.clickKnownTarget(targetPid, request, dispatchTarget);
			if (pressedKnown !== undefined) {
				return pressedKnown;
			}
			return this.enqueue(targetPid, async () => {
				this.refuseHeldWindow(targetPid, request.windowId, request.app);
				const startedAt = Date.now();
				const deadline = startedAt + (request.timeoutMs ?? 0);
				const includeScreenshot = request.includeScreenshot === true;
				const observationOptions = {
					includeScreenshot,
					...(request.windowId === undefined ? {} : { windowId: request.windowId }),
				};
				const index = request.index ?? 0;
				this.taintExpect(request.expect);
				let attempts = 1;
				let observed = await this.firstRead(targetPid, request.windowId, () =>
					this.observeApp(targetPid, observationOptions),
				);
				let matches = matchElements(observed.state.elements, request.query);
				let match: ElementMatch | undefined = matches[index];
				while (match === undefined && Date.now() < deadline) {
					await delayMilliseconds(Math.min(TARGET_POLL_INTERVAL_MILLISECONDS, Math.max(1, deadline - Date.now())));
					this.assertOpen();
					observed = await this.observeApp(targetPid, observationOptions);
					attempts += 1;
					matches = matchElements(observed.state.elements, request.query);
					match = matches[index];
				}
				const query = describeQuery(request.query);
				const waitedMs = Date.now() - startedAt;
				if (match === undefined) {
					return targetStateResult(
						observed.state,
						{
							found: false,
							actionDispatched: false,
							query,
							attempts,
							waitedMs,
							matchCount: matches.length,
							alternatives: matches
								.slice(0, MAX_ALTERNATIVES)
								.map((candidate) => compactElement(candidate.element)),
							nearMisses:
								matches.length > 0
									? []
									: suggestNearMisses(observed.state.elements, request.query, MAX_NEAR_MISSES).map((element) =>
											compactElement(element),
										),
							message:
								matches.length > 0
									? `no match at index ${index}; the alternatives are the matches that do exist. Nothing was dispatched.`
									: `no element matched ${query} after ${attempts} observation(s); nothing was dispatched. The near misses name what this screen offers.`,
							...(matches.length > 0 ? {} : partialReadMiss(observed.state, query)),
						},
						{
							token: this.issueForObservation(observed.observation, observed.state),
							includeScreenshot,
							includeElements: request.fullState === true,
						},
					);
				}
				const target = match.element;
				const observation = observed.observation;
				if (observation === undefined) {
					return refusalResult(
						"no-observation",
						"the accessibility walk produced no observation to act on; retry",
					);
				}
				this.noteRead(observed.state, observation);
				const stopped = this.userStopped();
				if (stopped !== undefined) {
					return refusalResult(stopped.reason, stopped.message);
				}
				// Hand and eyes together: the cursor heads for the target while the window listing and preflight run.
				this.aimAt(targetPid, observation, target.frame);
				// A path an earlier action took while the person was away is that action's to report, not this one's.
				this.computer.takeUserAway?.(targetPid);
				const beforeActionPromise = this.captureWindowBaseline(targetPid);
				const preflight = await this.computer.preflightInput(
					observation,
					observation.minimized ? { minimizedPress: target.id } : undefined,
				);
				if (!preflight.ok) {
					this.clearTokenFor(targetPid);
					return preflight.failure === undefined
						? refusalResult(preflight.reason)
						: refusalResult(preflight.reason, preflight.detail, preflight.failure);
				}
				this.assertOpen();
				const beforeAction = await beforeActionPromise;
				// Read again right before the input goes out: the preflight and the window baseline both awaited.
				const halted = this.inputHalt(undefined);
				if (halted !== undefined) {
					return refusalResult(halted.reason, halted.message);
				}
				const sentAt = performance.now();
				let dispatch: ActionDispatch;
				try {
					dispatch = await this.inInputScope(targetPid, observation, undefined, () =>
						dispatchTarget(targetPid, observation, {
							elementIndex: target.id,
							actions: isTitleBarButton(observed.state.elements, target)
								? [...new Set([...target.actions, AX_PRESS_ACTION])]
								: target.actions,
							frame: target.frame,
							...(request.press === undefined ? {} : { press: request.press }),
							...(request.hoverFirst === undefined ? {} : { hoverFirst: request.hoverFirst }),
							...(request.clickCount === undefined ? {} : { clickCount: request.clickCount }),
							...(request.mouseButton === undefined ? {} : { mouseButton: request.mouseButton }),
						}),
					);
				} catch (error: unknown) {
					const interrupted = this.interruptedResult(targetPid, error, {
						found: true,
						query,
						target: compactElementMatch(match),
					});
					if (interrupted !== undefined) {
						return interrupted;
					}
					throw error;
				}
				try {
					const checked =
						request.expect === undefined ? undefined : await this.pollVerification(targetPid, request.expect);
					const verification = checked?.verification;
					const verifiedRead =
						checked?.verification.verified &&
						!includeScreenshot &&
						checked.state.windowId === observation.windowId &&
						checked.state.pid === observation.pid &&
						checked.state.bundleId === observation.bundleId &&
						checked.state.axChangeSummary !== undefined &&
						incompleteWindowTree(checked.state) === undefined
							? checked.state
							: undefined;
					// The post-action listing and the AX outcome are independent; overlap them.
					const windowEventsPromise = this.describeWindowSideEffects(beforeAction, targetPid);
					const outcome = await this.readOutcome(
						targetPid,
						observation,
						{ fullState: request.fullState === true, includeScreenshot },
						undefined,
						beforeAction,
						verifiedRead,
					);
					const windowEvents = await windowEventsPromise;
					this.learnOutcome(
						observation,
						[
							{
								step: { type: "click", mouse_button: request.mouseButton, click_count: request.clickCount },
								control: this.knowledge?.controlOf(observation, target.id),
								status: "dispatched",
							},
						],
						outcome,
						{
							windowEvents,
							verified: verification?.verified,
							confirmed: dispatch.confirmed !== undefined,
							sentAt,
						},
					);
					const shown =
						(await this.inOpenedWindow(targetPid, outcome.state, windowEvents, includeScreenshot)) ?? outcome;
					return observedActionResult(
						shown.state,
						shown.contextUnchanged,
						shown.nextToken,
						windowEvents,
						dispatch,
						{
							found: true,
							query,
							attempts,
							waitedMs,
							target: compactElementMatch(match),
							matchCount: matches.length,
							...(matches.length > 1
								? {
										alternatives: matches
											.filter((candidate) => candidate.element.id !== target.id)
											.slice(0, MAX_ALTERNATIVES)
											.map((candidate) => compactElement(candidate.element)),
									}
								: {}),
							...(verification === undefined ? {} : { verification }),
						},
						outcome.timing,
					);
				} catch (error: unknown) {
					this.clearTokenFor(targetPid);
					return postActionErrorResult(error, {
						found: true,
						query,
						attempts,
						target: compactElementMatch(match),
						...(await this.raisedOverUser(targetPid, beforeAction)),
					});
				}
			});
		});
	}

	/**
	 * click_target for a control the app is known to keep, pressed in the read the caller's fresh token came from: no
	 * read of its own, and from there on the same guarded press an element id gets. Undefined when it does not apply or
	 * when nothing was sent (the token went stale, the window guard refused, the id names another control now): the
	 * full read then decides, so the live tree wins. A call with an expect or an image takes the full read.
	 */
	private async clickKnownTarget(
		targetPid: number,
		request: ClickTargetRequest,
		dispatchTarget: ResolvedTargetDispatcher,
	): Promise<ToolResult | undefined> {
		if (request.expect !== undefined || request.includeScreenshot === true) {
			return undefined;
		}
		const fresh = this.freshKnownRead(targetPid, request.windowId, request.query);
		const matches = fresh === undefined ? [] : matchElements(fresh.read.elements, request.query);
		const match = matches[request.index ?? 0];
		if (fresh === undefined || match === undefined) {
			return undefined;
		}
		const target = match.element;
		let sent = false;
		let result: ToolResult;
		try {
			result = await this.mutate(
				fresh.token,
				request.app,
				() => undefined,
				async (pid, observation) => {
					const dispatch = await dispatchTarget(pid, observation, {
						elementIndex: target.id,
						actions: isTitleBarButton(fresh.read.elements, target)
							? [...new Set([...target.actions, AX_PRESS_ACTION])]
							: target.actions,
						frame: target.frame,
						...(request.press === undefined ? {} : { press: request.press }),
						...(request.hoverFirst === undefined ? {} : { hoverFirst: request.hoverFirst }),
						...(request.clickCount === undefined ? {} : { clickCount: request.clickCount }),
						...(request.mouseButton === undefined ? {} : { mouseButton: request.mouseButton }),
					});
					sent = true;
					return dispatch;
				},
				{
					fullState: request.fullState === true,
					targetElement: target.id,
					learn: {
						type: "click",
						element_index: String(target.id),
						mouse_button: request.mouseButton,
						click_count: request.clickCount,
					},
				},
			);
		} catch (error: unknown) {
			if (isStaleControlError(error)) {
				return undefined;
			}
			throw error;
		}
		if (!sent) {
			return undefined;
		}
		return withAnswerFields(result, {
			found: true,
			query: describeQuery(request.query),
			attempts: 0,
			waitedMs: 0,
			reused_observation: true,
			target: compactElementMatch(match),
			matchCount: matches.length,
		});
	}

	/**
	 * Open an app using the configured launcher's delivery policy and wait until it is observable.
	 * Background launch does not bring it forward. Opening authorizes no observation or input.
	 * With a file, the document is opened in the app the same way and the answer names the window it opened.
	 */
	openApp(request: OpenAppRequest): Promise<ToolResult> {
		return this.enqueue(undefined, async () => {
			if (request.quit === true) {
				return await this.quitLaunchedApp(request.name);
			}
			this.knowledge?.taintPath(request.file);
			const launcher = this.appLauncher;
			if (launcher === undefined) {
				return openAppResult({ opened: false, name: request.name }, "this session has no app launcher");
			}
			try {
				const deadline = Date.now() + (request.timeoutMs ?? OPEN_DOCUMENT_WINDOW_WAIT_MILLISECONDS);
				const baseline = request.file === undefined ? undefined : await this.captureWindowBaseline();
				const stackBefore = this.stackBeforeAction();
				const result = await openApplication(this.computer, request.name, {
					launcher,
					...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
					...(request.file === undefined ? {} : { file: request.file }),
				});
				if (result.launched && launcher.background === true) {
					cleanupLedger.noteLaunched({ pid: result.pid, name: result.name, bundleId: result.bundleId });
				}
				const window =
					request.file === undefined ? undefined : await this.awaitOpenedWindow(baseline, result.pid, deadline);
				// The windows a launch, a reopen or a document brought onto the screen are read once they are there: an app
				// opened in the background still orders them over every window of the person's but the front one.
				const raised = await this.raisedSince(stackBefore, new Set([result.pid]));
				return openAppResult(
					{
						opened: true,
						...result,
						...(request.file === undefined
							? {}
							: { window: window === undefined ? null : { window_id: window.id, title: window.title } }),
						...raised,
					},
					undefined,
				);
			} catch (error: unknown) {
				return openAppResult(
					{ opened: false, name: request.name },
					error instanceof Error ? error.message : String(error),
				);
			}
		});
	}

	/** Quit an app this session launched (see CleanupLedger.quitLaunched); any other app is refused. */
	private async quitLaunchedApp(name: string): Promise<ToolResult> {
		const app = findMatchingApp(await this.computer.listApps(), name);
		if (app === undefined) {
			return openAppResult({ quit: false, name }, `${name} is not running`);
		}
		const quit = cleanupLedger.quitLaunched(cleanupDeps(), app.pid);
		return openAppResult(
			{ quit: quit.ok, name: quit.app, pid: app.pid },
			quit.refused ?? (quit.ok ? undefined : `${quit.app} did not quit`),
		);
	}

	/** Resolve an app name to a pid, or answer honestly that it is not running. */
	private async lookupApp(app: string, run: (targetPid: number) => Promise<ToolResult>): Promise<ToolResult> {
		let targetPid: number;
		try {
			targetPid = await this.resolvePid(app);
		} catch (error: unknown) {
			// A system UI target is no app that open_app could start: its refusal stands as it is.
			if (systemUiTargetOf(app) !== undefined) throw error;
			return appNotRunningResult(app, error instanceof Error ? error.message : String(error));
		}
		return await run(targetPid);
	}

	/**
	 * One accessibility walk for a targeting call, without taking the app's lane, so a caller that
	 * already holds it can poll with it. Pixels are captured only when the caller asked for them.
	 */
	private async observeApp(
		targetPid: number,
		options: { readonly includeScreenshot: boolean; readonly windowId?: number; readonly maxElements?: number },
	): Promise<{ readonly state: AppState; readonly observation: InputObservation | undefined }> {
		const stateOptions = {
			...STRICT_STATE_OPTIONS,
			includeScreenshot: options.includeScreenshot,
			...(options.windowId === undefined ? {} : { windowId: options.windowId }),
			...(options.maxElements === undefined ? {} : { maxElements: options.maxElements }),
		};
		let state = await this.computer.getAppState(targetPid, stateOptions);
		if (options.windowId === undefined) {
			state = await this.defaultScope(targetPid, state, (scope) =>
				this.computer.getAppState(targetPid, { ...stateOptions, ...scope }),
			);
		}
		const own = this.claimObserved(targetPid, state, options.windowId);
		if (own !== undefined) {
			this.bindWindow(targetPid, own);
			state = await this.computer.getAppState(targetPid, { ...stateOptions, windowId: own });
			this.claimObserved(targetPid, state, own);
		}
		this.assertOpen();
		return { state, observation: this.computer.getInputObservation(targetPid) };
	}

	/** The window claims this session shares with every other opencua process, when its computer carries them. */
	private get claims(): WindowClaims | undefined {
		return this.computer.windowClaims;
	}

	/**
	 * Refuse, before anything is read, a token-issuing observation that names a window another session holds: no read
	 * of it replaces this session's own observation of the app, and nothing of this session's is drawn on it.
	 */
	private refuseHeldWindow(pid: number, windowId: number | undefined, app: string): void {
		const holder = windowId === undefined ? undefined : this.claims?.holderOf(windowId);
		if (windowId !== undefined && holder !== undefined) {
			throw windowLeased({ appPid: pid, windowId, app }, holder, "observation");
		}
	}

	/**
	 * Take the window a read is about to issue a token for (see WindowClaims): a token is what lets a session act on a
	 * window, so issuing one binds the window to this session. Returns undefined once the window is this session's, or
	 * when the read issues no token and so binds nothing. When another session holds the window and the read named none
	 * (it found the app's focused one), the answer is the window of this session's own to read instead; with none of its
	 * own, and for a window it named, the read is refused (WINDOW_LEASED).
	 */
	private claimObserved(pid: number, state: AppState, requested: number | undefined): number | undefined {
		const claims = this.claims;
		const observation = this.computer.getInputObservation(pid);
		if (
			claims === undefined ||
			observation === undefined ||
			state.treeSkipped === true ||
			!observationMatchesState(observation, state)
		) {
			return undefined;
		}
		const holder = claims.claim({ appPid: pid, windowId: observation.windowId }, "observed");
		if (holder === undefined) {
			return undefined;
		}
		const open = state.windowCandidates?.map((window) => window.id) ?? [];
		const own = requested === undefined ? claims.own(pid).find((windowId) => open.includes(windowId)) : undefined;
		if (own !== undefined) {
			return own;
		}
		throw windowLeased(
			{ appPid: pid, windowId: observation.windowId, app: state.app, title: state.windowTitle },
			holder,
			"observation",
		);
	}

	/**
	 * Take a window this session's own action opened, or one of its own it follows into: true once it is this session's.
	 * False when another session holds it, which is then not this session's window to follow, list or bind.
	 */
	private claimOwn(pid: number, windowId: number, via: WindowClaimVia): boolean {
		return this.claims?.claim({ appPid: pid, windowId }, via) === undefined;
	}

	/** The one-use token for an observation whose element ids are current, or nothing when they are not. */
	private issueForObservation(observation: InputObservation | undefined, state: AppState): string | undefined {
		if (observation === undefined || state.treeSkipped === true || !observationMatchesState(observation, state)) {
			return undefined;
		}
		this.rememberFinderRead(observation.pid, observation, state);
		this.noteRead(state, observation);
		const whole = state.treeOmitted !== true && partialRead(state) === undefined;
		return this.issue(observation, observedElementIdentity(state), false, whole ? state : undefined);
	}

	/** Remember the app a read was of, and let the session learn what the read shows (`tree`: see AppKnowledge.sight). */
	private noteRead(state: AppState, observation: InputObservation | undefined, tree?: readonly AXTreeElement[]): void {
		if (state.bundleId.length > 0) {
			this.knownApps.set(state.pid, { bundleId: state.bundleId, pid: state.pid, name: state.app });
		}
		this.knowledge?.sight(state, observation, tree);
	}

	/**
	 * The lane's live token with the read it came from, when a targeting call may be answered from that read instead of
	 * a new one: the query names, by its whole label, a control the app is known to keep; the token is fresh; nothing was
	 * observed since; and the call names no other window.
	 */
	private freshKnownRead(
		pid: number,
		windowId: number | undefined,
		query: ElementQuery,
	): (LiveToken & { readonly read: NonNullable<LiveToken["read"]> }) | undefined {
		const app = this.knownApps.get(pid);
		const token = this.tokenByPid.get(this.laneKey(pid));
		const live = token === undefined ? undefined : this.tokens.get(token);
		const read = live?.read;
		const cachedSpot =
			app === undefined
				? undefined
				: this.knowledge?.lookupSpot(app, {
						role: query.role,
						label: query.label,
						labelContains: query.labelContains,
						text: query.text,
					});
		const maxAge = cachedSpot !== undefined ? SPOT_CACHE_TTL_MS : FRESH_TOKEN_MILLISECONDS;
		if (
			app === undefined ||
			live === undefined ||
			read === undefined ||
			query.label === undefined ||
			query.labelContains !== undefined ||
			query.valueContains !== undefined ||
			query.text !== undefined ||
			Date.now() - read.at > maxAge ||
			this.computer.getInputObservation(pid) !== live.observation ||
			(windowId ?? this.boundWindows.get(pid) ?? live.observation.windowId) !== live.observation.windowId ||
			(cachedSpot === undefined && this.knowledge?.stable(app, { label: query.label, role: query.role }) !== true)
		) {
			return undefined;
		}
		return { ...live, read };
	}

	/** The control an action's step is on, as the read behind its token saw it; undefined for a step that names no id. */
	private controlOfStep(observation: InputObservation, step: LearnableStep): SeenControl | "secure" | undefined {
		if (step.element_index === undefined) {
			return undefined;
		}
		let id: number;
		try {
			id = parseElementIndex(step.element_index);
		} catch {
			// A malformed id names no element; validation refuses the action itself.
			return undefined;
		}
		return this.knowledge?.controlOf(observation, id);
	}

	/** What knowledge holds for the control a step names; undefined for any other step and for a name it does not hold. */
	private knownControl(pid: number, target: StepTarget): KnownTarget | undefined {
		const app = this.knownApps.get(pid);
		return target.control === undefined || app === undefined
			? undefined
			: this.knowledge?.target(app, target.control);
	}

	/**
	 * Look again for a known control whose window has to open first (a sheet's button, right after the command that opens
	 * the sheet), until it shows or the time its window is known to take runs out. Nothing is sent while it is looked for.
	 */
	private async awaitControl<T>(
		chain: ChainTree,
		find: ElementFinder<T>,
		patienceMs: number,
		signal: AbortSignal | undefined,
	): Promise<TargetLookup<T>> {
		const deadline = Date.now() + patienceMs;
		let located: TargetLookup<T>;
		do {
			await delayMilliseconds(TARGET_POLL_INTERVAL_MILLISECONDS);
			this.assertOpen();
			chain.elements = undefined;
			located = await this.resolveStepTarget(chain, find);
		} while ("missing" in located && Date.now() < deadline && this.inputHalt(signal) === undefined);
		return located;
	}

	/** The control a step's element is in the tree the step was resolved against (the chain's kept read or its latest). */
	private controlInTrees(
		pid: number,
		element: AXTreeElement,
		trees: readonly (ReadonlyMap<number, AXTreeElement> | undefined)[],
	): SeenControl | "secure" | undefined {
		const app = this.knownApps.get(pid);
		const tree = trees.find((candidate) => candidate?.get(element.id) === element);
		return app === undefined || tree === undefined ? undefined : this.knowledge?.controlIn(app, tree, element.id);
	}

	/** Text a verification expects to read back is the person's content: no label that repeats it is learned. */
	taintExpect(expect: VerifyRequest | undefined): void {
		const knowledge = this.knowledge;
		if (knowledge === undefined || expect === undefined) {
			return;
		}
		knowledge.taintText(expect.windowTitle);
		for (const check of expect.checks ?? []) {
			knowledge.taintText(check.value);
			knowledge.taintText(check.target?.value_contains);
		}
	}

	/**
	 * Hand a call's steps and the read after them to what the session learns (see AppKnowledge): the read's own tree, or
	 * the elements its diff added, and then which control did what.
	 */
	private learnOutcome(
		observation: InputObservation,
		steps: readonly ActedStep[],
		outcome: { readonly state: OutcomeState; readonly elements: readonly AXTreeElement[] },
		facts: {
			readonly windowEvents: readonly WindowEvent[];
			readonly closed?: number;
			readonly valueVerified?: boolean;
			readonly verified?: boolean | undefined;
			readonly confirmed?: boolean;
			/** performance.now() just before the input went out, for an action whose outcome times a dialog's opening. */
			readonly sentAt?: number;
		},
	): void {
		const knowledge = this.knowledge;
		if (knowledge === undefined) {
			return;
		}
		const state = outcome.state;
		// A retained read answers with a diff while it walked the whole tree: the tree is what there is to learn from.
		this.noteRead(state, this.computer.getInputObservation(observation.pid), outcome.elements);
		const followed = state.followed_window;
		const reason = followed?.reason;
		const dialog = state.focusedDialog;
		knowledge.act({ bundleId: observation.bundleId, pid: observation.pid, name: state.app }, steps, {
			// A window the action opened counts as opened, also when the reply went on in it (see inOpenedWindow).
			...(followed === undefined || reason === undefined || reason === "window_opened"
				? {}
				: {
						followed: {
							reason,
							role: followed.role,
							title: followed.title,
							panel: dialog?.windowId === followed.window_id ? dialog.filePanel : undefined,
						},
					}),
			boundClosed: state.bound_window_closed?.reason,
			opened: facts.windowEvents
				.filter((event) => reason === "window_opened" || event.id !== followed?.window_id)
				.map((event) => ({ helper: event.ownerWindowId !== undefined })),
			closed: facts.closed ?? 0,
			valueVerified: facts.valueVerified === true,
			changed: hasAxChange(state),
			verified: facts.verified,
			confirmed: facts.confirmed === true,
			...(facts.sentAt === undefined ? {} : { elapsedMs: performance.now() - facts.sentAt }),
		});
	}

	mutate(
		token: string,
		app: string,
		validate: Validation,
		action: Mutation,
		options: MutationOptions = {},
	): Promise<ToolResult> {
		return this.enqueueInput(this.laneForRequestedToken(token), {}, async () => {
			// This is read-only and independent of the token/preflight work; start it now so the
			// action never waits for a second listing after the safety gate has already passed.
			const beforeActionPromise = this.captureWindowBaseline(this.laneForRequestedToken(token));
			const learn = options.learn ?? UNLEARNABLE_STEP;
			this.knowledge?.taintStep(learn);
			let expected: Awaited<ReturnType<typeof this.beginMutation>>;
			try {
				expected = await this.beginMutation(
					token,
					app,
					validate,
					options.screenPoints === true,
					options.appLevel === true,
					options.targetElement,
					false,
					options.targetElement !== undefined && learn.type === "click",
				);
			} catch (error: unknown) {
				const refused = this.refusalFrom(error);
				if (refused !== undefined) {
					return refused;
				}
				throw error;
			}
			const beforeAction = await beforeActionPromise;
			this.forgetClosedBoundWindow(expected.pid, beforeAction);
			const finder = await this.finderPreflight(expected, options);
			if ("refusal" in finder) {
				return refusalResult(finder.refusal.reason, finder.refusal.message);
			}
			const target = options.targetElement === undefined ? undefined : expected.elements?.get(options.targetElement);
			// Return on a name being edited: the outcome read keeps its tree, to say when the editor is still open after it.
			// Finder's New Folder button makes a folder as File > New Folder does, and is answered the same way.
			const namesNewItem =
				expected.observation.bundleId === FINDER_BUNDLE_ID &&
				(options.opensNameEditor === true || (target?.role === "AXButton" && target.label === "New Folder"));
			const dismisses =
				options.dismissesDialog === true || (target?.role === "AXButton" && target.label === "Cancel");
			const outcomeOptions = {
				...options,
				...(finder.renaming === undefined && !namesNewItem ? {} : { retainTree: true }),
				...(dismisses ? { dismissesDialog: true } : {}),
			};
			// A menu item that copies (a context menu's Copy) changes nothing a window shows: the pasteboard's change count
			// moving is its evidence, as it is for invoke_menu's Edit > Copy.
			const pasteboard: GuardedComputerInterface & { clipboardChangeCount?(): number } = this.computer;
			const copiedFrom =
				target?.role === "AXMenuItem" && target.label !== null && clipboardUseOfMenuPath([target.label]) === "write"
					? pasteboard.clipboardChangeCount?.()
					: undefined;
			// Read again right before the input goes out: the preflight and the window baseline both awaited.
			const halted = this.inputHalt(undefined);
			if (halted !== undefined) {
				return refusalResult(halted.reason, halted.message);
			}
			const sentAt = performance.now();
			let dispatch: Awaited<ReturnType<Mutation>>;
			let lateAnswer: unknown;
			let overruled: number | undefined;
			try {
				dispatch = await this.inInputScope(expected.pid, expected.observation, undefined, () =>
					action(expected.pid, expected.observation, expected.elements),
				);
			} catch (error: unknown) {
				const interrupted = this.interruptedResult(expected.pid, error);
				if (interrupted !== undefined) {
					return interrupted;
				}
				overruled = axErrorAfterActing(error);
				// A failure that says nothing went out (the app did not answer before anything was pressed) has no outcome to read.
				const notSent = error instanceof ToolFailure && error.delivery === "not_sent";
				if (notSent) {
					this.reinstate(expected.token);
				}
				if (notSent || (!isAxMessagingTimeout(error) && overruled === undefined)) {
					throw error;
				}
				// A busy app can take the input and answer after the messaging timeout, and an action can be carried out yet
				// answered with an error code (an Open panel's AXOpen, -25205): the outcome read decides.
				lateAnswer = error;
				dispatch = { route: "accessibility", delivery: "background" };
			}
			try {
				if (namesNewItem) {
					await this.awaitHelperWindow(beforeAction, expected.pid, Date.now() + NAME_EDITOR_GRACE_MILLISECONDS);
				}
				let outcome = await this.readOutcome(
					expected.pid,
					expected.observation,
					outcomeOptions,
					expected.elements,
					beforeAction,
				);
				// Listed after the outcome read, not beside it: an app answers a menu press or a key before the window it
				// opens reaches the WindowServer (TextEdit's File > New did), and a listing taken at once misses that window.
				let windowEvents = await this.describeWindowSideEffects(beforeAction, expected.pid, options.opensIn);
				// The outcome read looked for windows left over the person's before these were listed, and only among the
				// driven app's own: a window that came after it, or that another app opened for the action, is looked for again.
				let openedSinceOutcome = windowEvents.some((window) => window.ownerPid !== expected.pid);
				// The app documents are handed to opens their windows after the command answered, launching first if it must.
				if (
					options.opensIn !== undefined &&
					windowEvents.length === 0 &&
					(await this.awaitOpenedWindow(
						beforeAction,
						expected.pid,
						Date.now() + OPENED_DOCUMENTS_WAIT_MILLISECONDS,
						options.opensIn,
					))
				) {
					windowEvents = await this.describeWindowSideEffects(beforeAction, expected.pid, options.opensIn);
					openedSinceOutcome = true;
				}
				if (
					options.shortcut === true &&
					lateAnswer === undefined &&
					this.showsNothing(outcome.state, windowEvents) &&
					(await this.awaitOpenedWindow(
						beforeAction,
						expected.pid,
						Date.now() + SHORTCUT_WINDOW_GRACE_MILLISECONDS,
					))
				) {
					windowEvents = await this.describeWindowSideEffects(beforeAction, expected.pid);
					openedSinceOutcome = true;
				}
				// The same lag can leave an Open panel the action opened without the app's focus at the read: once it has it,
				// the outcome is read again, and the panel is followed instead of only listed.
				if (
					outcome.state.followed_window === undefined &&
					(await this.focusedDialogAmong(expected.pid, expected.observation, windowEvents))
				) {
					outcome = await this.readOutcome(
						expected.pid,
						expected.observation,
						outcomeOptions,
						expected.elements,
						beforeAction,
					);
				}
				if (openedSinceOutcome) {
					const raised = await this.raisedOverUser(expected.pid, beforeAction, windowEvents);
					// A path the action took because the person was away stays told, whatever this later read of them says.
					const away = outcome.state.user_away === true ? { user_away: true as const } : {};
					outcome = { ...outcome, state: { ...outcome.state, ...raised, ...away } };
				}
				const closedWindows = this.closedWindowsSince(beforeAction, expected.pid);
				const landed =
					outcome.setValue === undefined
						? windowEvents.length > 0 || closedWindows.length > 0 || hasAxChange(outcome.state)
						: outcome.setValue.verified;
				const dragged = finder.dragged;
				const draggedReport =
					dragged === undefined
						? undefined
						: await this.settledDragReport(
								expected.pid,
								expected.observation.windowId,
								dragged,
								outcome.elements,
								{ from: outcome.state.windowTitle, onto: finder.droppedOn },
								async () => [...(await this.readFieldBaseline(expected.pid)).elements.values()],
							);
				const copied = copiedFrom !== undefined && pasteboard.clipboardChangeCount?.() !== copiedFrom;
				if (lateAnswer === undefined || landed) {
					this.learnOutcome(
						expected.observation,
						[
							{
								step: learn,
								control: this.controlOfStep(expected.observation, learn),
								status: "dispatched",
								shortcut: dispatch === undefined ? undefined : dispatch.shortcut,
							},
						],
						outcome,
						{
							windowEvents,
							closed: closedWindows.length,
							valueVerified: outcome.setValue?.verified === true,
							// A command that proved its own effect (a file saved, the clipboard changed) ends a sequence; a value read
							// back is one step of filling a form, not the form's outcome.
							confirmed: copied || (dispatch !== undefined && dispatch.confirmed !== undefined),
							sentAt,
						},
					);
					const shown =
						(await this.inOpenedWindow(
							expected.pid,
							outcome.state,
							windowEvents,
							options.includeScreenshot === true,
						)) ?? outcome;
					return observedActionResult(
						shown.state,
						shown.contextUnchanged,
						shown.nextToken,
						windowEvents,
						dispatch === undefined
							? undefined
							: copied
								? { ...dispatch, confirmed: "clipboard_change" as const }
								: dispatch,
						{
							...(outcome.setValue === undefined ? {} : { setValue: outcome.setValue }),
							...(closedWindows.length === 0 ? {} : { closed_windows: closedWindows }),
							...(draggedReport === undefined ? {} : { dragged_items: draggedReport }),
							...(finder.renaming === undefined
								? {}
								: renamePending(outcome.elements, outcome.state.focusedDialog)),
							...(outcome.setValue?.commit_needed === true
								? renamePending(outcome.elements, undefined, COMMIT_NEEDED_HINT)
								: {}),
							...(namesNewItem
								? nameEditorReport(
										outcome.elements,
										options.selectionCommand === undefined ? "new-folder" : "rename",
									)
								: {}),
							...(lateAnswer === undefined
								? {}
								: overruled === undefined
									? { answeredLate: true }
									: { axErrorOverruled: overruled }),
						},
						outcome.timing,
						options.appLevel === true || options.definiteNoChange === true,
					);
				}
			} catch (error: unknown) {
				this.clearTokenFor(expected.pid);
				return postActionErrorResult(error, await this.raisedOverUser(expected.pid, beforeAction));
			}
			// The read shows no sign of the input, so the late answer keeps its unknown delivery.
			this.clearTokenFor(expected.pid);
			throw lateAnswer;
		});
	}

	setFields(
		token: string,
		app: string,
		updates: readonly SetFieldUpdate[],
		options: MutationOptions = {},
	): Promise<ToolResult> {
		return this.enqueueInput(this.laneForRequestedToken(token), {}, async () => {
			let expected: Awaited<ReturnType<typeof this.beginMutation>>;
			try {
				expected = await this.beginMutation(token, app, () => undefined, false);
			} catch (error: unknown) {
				const refused = this.refusalFrom(error);
				if (refused !== undefined) {
					return refused;
				}
				throw error;
			}
			const targets = updates.map((update) => ({ update, index: parseFieldIndex(update.element_index) }));
			for (const target of targets) {
				validateElement(expected.observation, target.index);
				this.knowledge?.taintText(target.update.value);
			}

			const steps: SetFieldStepReport[] = [];
			let baseline = await this.readFieldBaseline(expected.pid);
			let uiChanged = false;
			let stoppedEarly = false;
			let refused: string | undefined;

			for (const { update, index } of targets) {
				const stopped = this.userStopped();
				if (stopped !== undefined) {
					steps.push(skippedStep(index, update.value, stopped.message));
					stoppedEarly = true;
					refused = stopped.reason;
					break;
				}
				const element = baseline.elements.get(index);
				if (element === undefined) {
					steps.push(skippedStep(index, update.value, "element index is not present in the latest observation"));
					stoppedEarly = true;
					break;
				}
				const observedIdentity = expected.elements?.get(index);
				if (observedIdentity !== undefined && !sameElementIdentity(observedIdentity, element)) {
					steps.push(
						skippedStep(
							index,
							update.value,
							`element ${index} is now ${element.role} "${withoutSecret(element).label ?? ""}", not the observed control; re-observe`,
						),
					);
					stoppedEarly = true;
					break;
				}
				const notEditable =
					notEditableReason(index, element) ??
					(expected.observation.bundleId === FINDER_BUNDLE_ID
						? finderNameFieldRefusal(baseline.elements, element)
						: undefined);
				if (notEditable !== undefined) {
					steps.push(skippedStep(index, update.value, notEditable));
					stoppedEarly = true;
					break;
				}

				try {
					await setElementValue(this.computer, expected.pid, index, update.value);
				} catch (error: unknown) {
					steps.push({
						element_index: index,
						requested_value: update.value,
						...failedDelivery(error, {}),
						status: "unverified",
						reason: error instanceof Error ? error.message : String(error),
					});
					stoppedEarly = true;
					break;
				}

				const written = baseline.elements.get(index);
				try {
					baseline = await this.readFieldBaseline(expected.pid);
				} catch (error: unknown) {
					steps.push({
						element_index: index,
						requested_value: update.value,
						input_dispatched: true,
						status: "unverified",
						reason: "the value was written, but the field could not be read back",
					});
					this.clearTokenFor(expected.pid);
					return postActionErrorResult(error, { setFields: summarize(steps, updates.length, true, uiChanged) });
				}
				uiChanged = uiChanged || baseline.changed;
				const readBack = relocatedElement(
					baseline.elements.values(),
					index,
					written === undefined ? undefined : { ...written, y: Math.round(written.frame.y) },
				);
				const observedValue = readBack === undefined ? null : withoutSecret(readBack).value;
				const verified = readsBackAs(readBack, update.value);
				steps.push({
					element_index: index,
					requested_value: update.value,
					input_dispatched: true,
					observed_value: observedValue,
					status: verified ? "verified" : "unverified",
					...(verified ? {} : { reason: "value read back from the app does not match the requested value" }),
				});
				if (!verified) {
					stoppedEarly = true;
					break;
				}
			}

			const report = {
				...summarize(steps, updates.length, stoppedEarly, uiChanged),
				...(refused === undefined ? {} : { refused }),
			};
			try {
				const outcome = await this.readOutcome(expected.pid, expected.observation, options);
				this.learnOutcome(
					expected.observation,
					targets.map(({ update, index }): ActedStep => {
						const written = steps.find((entry) => entry.element_index === index);
						return {
							step: { type: "set_value", element_index: String(index), value: update.value },
							control: this.knowledge?.controlOf(expected.observation, index),
							status:
								written === undefined || written.status === "skipped"
									? "skipped"
									: written.status === "verified"
										? "dispatched"
										: "failed",
						};
					}),
					outcome,
					{ windowEvents: [], valueVerified: report.outcomeVerified, confirmed: report.outcomeVerified },
				);
				return observedSetFieldsResult(
					outcome.state,
					report,
					outcome.contextUnchanged,
					outcome.nextToken,
					outcome.timing,
				);
			} catch (error: unknown) {
				this.clearTokenFor(expected.pid);
				return postActionErrorResult(error, { ...setFieldsDelivery(report), setFields: report });
			}
		});
	}

	runSteps(
		token: string,
		app: string,
		steps: readonly RunStep[],
		expect: VerifyRequest | undefined,
		driver: RunStepDriver,
		options: MutationOptions = {},
		control: RunControl = {},
	): Promise<ToolResult> {
		// A batch that only waits sends nothing, so it holds no turn other agents would wait for.
		const sendsInput = steps.some((step) => driver.wait(step) === undefined);
		return this.enqueueInput(this.laneForRequestedToken(token), { control, sendsInput }, async () => {
			const beforeActionPromise = this.captureWindowBaseline(this.laneForRequestedToken(token));
			for (const step of steps) {
				this.knowledge?.taintStep(learnableStep(step));
			}
			this.taintExpect(expect);
			let expected: Awaited<ReturnType<typeof this.beginMutation>>;
			try {
				expected = await this.beginMutation(
					token,
					app,
					(observation) => {
						if (steps.length !== 1 && steps.some((step) => step.type === "window_state")) {
							throw new Error("window_state must run alone; observe the window again before further input");
						}
						for (const step of steps) {
							driver.validate(step, observation);
						}
					},
					steps.some(needsSameBounds),
					steps.every((step) => APP_LEVEL_STEP_TYPES.has(step.type)),
					control.admit === undefined ? firstClickAim(steps[0], driver) : undefined,
					steps[0]?.type === "window_state" && steps[0].action === "restore",
					steps.length === 1 && steps[0]?.type === "click" && !steps[0].context,
				);
			} catch (error: unknown) {
				const refused = this.refusalFrom(error);
				if (refused !== undefined) {
					return refused;
				}
				throw error;
			}
			const beforeAction = await beforeActionPromise;
			this.forgetClosedBoundWindow(expected.pid, beforeAction);
			const reports: RunStepReport[] = [];
			let stoppedEarly = false;
			let refused: string | undefined;
			// What the session learns from the batch, by step: the known control each step's element was, the key
			// equivalent of a menu item it pressed, and the steps that named a control the live tree did not have.
			const stepControls = new Map<number, SeenControl | "secure">();
			const stepShortcuts = new Map<number, string>();
			const missingControls = new Set<number>();
			// The settled read behind the token can answer the first pre-dispatch read, but only until this
			// batch waits or dispatches: from then on the UI is what the batch itself made of it.
			let canReuseRead = true;
			let treeReads = 0;
			const probeWrites = control.admit !== undefined && steps.some((step) => step.type === "set_value");
			// The last tree this batch read, kept so the cursor can head for a step's target before its fresh read.
			let lastSeen: Awaited<ReturnType<GuardedSession["readFieldBaseline"]>>["elements"] | undefined;
			const readBaseline = async (): ReturnType<GuardedSession["readFieldBaseline"]> => {
				const reusable = canReuseRead ? this.takeReusableRead(expected.observation) : undefined;
				canReuseRead = false;
				if (reusable !== undefined) {
					lastSeen = reusable;
					return { elements: reusable, changed: false };
				}
				treeReads += 1;
				const read = await this.readFieldBaseline(expected.pid, probeWrites);
				lastSeen = read.elements;
				return read;
			};
			// Fast pace keeps the chain's one read until a wait or a miss makes it stale. Either pace runs the window
			// guard before every step once something has run: a verified read of the tree proves the element, not that
			// the window, its bounds or the app's approval still hold.
			const fast =
				control.admit === undefined &&
				(control.pace ?? this.appRules?.({ name: app, bundleId: expected.observation.bundleId }).pace) === "fast";
			const chain: ChainTree = {
				keep: fast,
				elements: undefined,
				changed: false,
				framesStale: false,
				idsRebased: false,
				read: readBaseline,
			};
			let guardNeeded = false;
			const finder = expected.observation.bundleId === FINDER_BUNDLE_ID;
			// The Finder rows this batch itself made the selection (a click on a row, a select or select_add of one, a name
			// its Return committed): a command on the selection after them must act on those rows, not on what was selected
			// when the batch's observation was taken.
			let targetedItems: readonly string[] | undefined;
			// A Return of this batch went to Finder's open name editor: the final read says when the editor is still open.
			let renameReturned = false;
			// A step of this batch ran File > New Folder: the text typed next is the folder's name only while Finder's
			// name editor is open; without it the same letters select a file by name.
			let nameEditorExpected = false;
			// The stop switch and the client's cancel end the batch at the step at `position`, with it and every later
			// step reported skipped: checked before the step's reads and again right before its input goes out.
			const halted = (position: number): boolean => {
				const halt = this.inputHalt(control.signal);
				if (halt === undefined) {
					return false;
				}
				for (const [remaining, skipped] of steps.entries()) {
					if (remaining >= position) {
						reports.push(skippedRunStep(remaining, skipped.type, halt.message));
					}
				}
				stoppedEarly = true;
				if (halt.reason === "user-stopped") {
					refused = halt.reason;
				}
				return true;
			};

			for (const [position, step] of steps.entries()) {
				if (halted(position)) {
					break;
				}

				const wait = driver.wait(step);
				if (wait !== undefined) {
					canReuseRead = false;
					chain.elements = undefined;
					guardNeeded = true;
					const waited = await this.waitForStep(expected.pid, wait, control.signal);
					chain.changed = chain.changed || waited.changed;
					if (!waited.satisfied) {
						reports.push({
							step: position,
							type: step.type,
							input_dispatched: false,
							status: "failed",
							reason: waited.reason,
						});
						stoppedEarly = true;
						break;
					}
					reports.push({
						step: position,
						type: step.type,
						input_dispatched: false,
						status: "satisfied",
						detail: { waited_ms: waited.waitedMs },
					});
					control.onProgress?.(position + 1, steps.length, `${step.type} satisfied`);
					continue;
				}

				let runnable = step;
				let targetActions: readonly string[] | undefined;
				let resolvedElement:
					| { readonly id: number; readonly role: string; readonly label: string | null }
					| undefined;
				let foundEvidence: FindEvidence | undefined;
				let aimFrame: Rect | undefined;
				let stepElement: AXTreeElement | undefined;
				let findTarget: ElementFinder<ElementMatch> | undefined;
				const target = driver.target(step);
				if (control.admit !== undefined && (target === undefined || target.find !== undefined)) {
					reports.push(
						skippedRunStep(position, step.type, "this step names no described control to prove before input"),
					);
					stoppedEarly = true;
					break;
				}
				// Eyes and hand together: while this step's fresh read runs, the cursor already heads for where its
				// target was in the last read, and turns if the fresh read finds it elsewhere.
				if (step.type === "click" && lastSeen !== undefined && target?.find === undefined) {
					this.aimAt(
						expected.pid,
						expected.observation,
						lastSeenFrame(lastSeen, step, target, driver, expected.elements),
					);
				}
				if (target?.find !== undefined) {
					const searched = await this.searchByScrolling(chain, expected, step, target, target.find, control);
					if ("missing" in searched) {
						reports.push({ ...skippedRunStep(position, step.type, searched.missing), found: searched.evidence });
						stoppedEarly = true;
						if (searched.refused !== undefined) {
							refused = searched.refused;
						}
						break;
					}
					foundEvidence = searched.evidence;
					if (searched.found.kind === "element") {
						const element = searched.found.element;
						stepElement = element;
						aimFrame = element.frame;
						targetActions = element.actions;
						resolvedElement = resolvedAs(element);
						// A control that does not advertise AXPress (a Finder row's name field) takes no accessibility
						// press, so its click goes to the centre the search just measured, through the pointer route.
						const pointerClick =
							step.type === "click" &&
							!element.actions.includes(AX_PRESS_ACTION) &&
							!(step.mouse_button === "right" && element.actions.includes("AXShowMenu"));
						runnable = pointerClick
							? driver.resolveAtPoint(step, expected.observation, searched.found.centre)
							: driver.resolve(step, element.id);
					} else {
						try {
							runnable = driver.resolveAtPoint(step, expected.observation, searched.found.point);
						} catch (error: unknown) {
							reports.push({
								...skippedRunStep(position, step.type, error instanceof Error ? error.message : String(error)),
								found: searched.evidence,
							});
							stoppedEarly = true;
							break;
						}
					}
				} else if (target !== undefined) {
					// A step that names a known control is matched by what was learned of it, and waits for it when its window
					// has to open first; a name knowledge does not hold is matched as the description it is.
					const known = this.knownControl(expected.pid, target);
					findTarget =
						control.admit !== undefined
							? findAdmittedTarget(control.admit, step, position)
							: known === undefined
								? findQueryTarget(target)
								: findKnownControl(target, known);
					let located = await this.resolveStepTarget(chain, findTarget);
					if ("missing" in located && known !== undefined && known.patienceMs > 0) {
						located = await this.awaitControl(chain, findTarget, known.patienceMs, control.signal);
					}
					if ("missing" in located) {
						if (target.control !== undefined) {
							missingControls.add(position);
						}
						reports.push(skippedRunStep(position, step.type, located.missing));
						stoppedEarly = true;
						break;
					}
					const match = located.found;
					stepElement = match.element;
					aimFrame = match.element.frame;
					targetActions = match.element.actions;
					resolvedElement = resolvedAs(match.element);
					runnable = driver.resolve(step, match.element.id);
				}

				const elementIndex = target === undefined ? driver.elementIndex(step) : undefined;
				if (elementIndex !== undefined && chain.idsRebased && chain.elements !== undefined) {
					reports.push(
						skippedRunStep(
							position,
							step.type,
							"element ids were renumbered by an earlier scroll-find in this chain; name this step's element with target",
						),
					);
					stoppedEarly = true;
					break;
				}
				if (elementIndex !== undefined) {
					const located = await this.resolveStepTarget(
						chain,
						findObservedElement(elementIndex, expected.elements?.get(elementIndex)),
					);
					if ("missing" in located) {
						reports.push(skippedRunStep(position, step.type, located.missing));
						stoppedEarly = true;
						break;
					}
					targetActions = located.found.actions;
					aimFrame = located.found.frame;
					stepElement = located.found;
					if (located.found.id !== elementIndex) {
						runnable = driver.resolve(step, located.found.id);
						resolvedElement = resolvedAs(located.found);
					}
				}

				const notEditable =
					step.type === "set_value" && stepElement !== undefined
						? (notEditableReason(stepElement.id, stepElement) ??
							(finder && lastSeen !== undefined ? finderNameFieldRefusal(lastSeen, stepElement) : undefined))
						: undefined;
				if (notEditable !== undefined) {
					reports.push(skippedRunStep(position, step.type, notEditable));
					stoppedEarly = true;
					break;
				}

				// The hand starts toward the target while the guard below still checks the window.
				if (step.type === "click") {
					this.aimAt(expected.pid, expected.observation, aimFrame);
				}

				if (guardNeeded) {
					const blocked = await this.chainGuard(expected.pid, expected.observation, step);
					if (blocked !== undefined) {
						const reason = `the window guard refused this step (${blocked}); nothing further was dispatched`;
						for (const [remaining, skipped] of steps.entries()) {
							if (remaining >= position) {
								reports.push(skippedRunStep(remaining, skipped.type, reason));
							}
						}
						stoppedEarly = true;
						refused = blocked;
						break;
					}
				}

				// Read again right before the input goes out: target reads and the window guard all awaited.
				if (halted(position)) {
					break;
				}
				if (nameEditorExpected && step.type === "type_text") {
					let editing = false;
					for (let poll = 0; poll < NAME_EDITOR_POLLS && !editing; poll += 1) {
						if (poll > 0) await delayMilliseconds(TARGET_POLL_INTERVAL_MILLISECONDS);
						canReuseRead = false;
						editing = finderRenameValue((await readBaseline()).elements) !== undefined;
					}
					if (!editing) {
						reports.push(skippedRunStep(position, step.type, NAME_EDITOR_CLOSED));
						stoppedEarly = true;
						refused = "finder-name-editor-closed";
						break;
					}
				}
				const selectionCommand = finder ? finderSelectionCommandOf(step) : undefined;
				const latestFinderRead = finder ? this.finderReads.get(this.laneKey(expected.pid)) : undefined;
				const finderRead = latestFinderRead?.observation === expected.observation ? latestFinderRead : undefined;
				const expectedSelection = targetedItems ?? finderRead?.selected;
				let committedName: string | undefined;
				if (selectionCommand !== undefined && expectedSelection !== undefined) {
					canReuseRead = false;
					const { elements } = await readBaseline();
					committedName = commitsFinderRename(selectionCommand, elements)
						? finderRenameValue(elements)
						: undefined;
					const moved =
						committedName !== undefined
							? undefined
							: finderSelectionRefusal(
									selectionCommand,
									selectedFinderItems(elements),
									expectedSelection,
									targetedItems === undefined ? "observed selected" : "targeted",
								);
					if (moved !== undefined) {
						reports.push(skippedRunStep(position, step.type, moved));
						stoppedEarly = true;
						refused = "finder-selection-moved";
						break;
					}
				}
				const dragFrom = finder && step.type === "drag" ? finderDragFrom(step) : undefined;
				const dragTree =
					lastSeen ?? (finderRead?.observation === expected.observation ? finderRead.elements : undefined);
				const dragged =
					dragFrom === undefined || dragTree === undefined ? [] : draggedFinderItems(dragTree, dragFrom);
				const droppedOn =
					dragged.length === 0 || dragTree === undefined || step.type !== "drag"
						? undefined
						: dropTargetOf(dragTree, step, dragged);
				const seenControl =
					stepElement === undefined
						? undefined
						: this.controlInTrees(expected.pid, stepElement, [chain.elements, lastSeen]);
				if (seenControl !== undefined) {
					stepControls.set(position, seenControl);
				}
				canReuseRead = false;
				guardNeeded = true;
				try {
					const finalReadCoversWrite =
						position === steps.length - 1 && step.type === "type_text" && expect === undefined;
					const send = (resolved: RunStep, actions: readonly string[] | undefined) =>
						timed("dispatch", () =>
							this.inInputScope(expected.pid, expected.observation, control.signal, () =>
								driver.dispatch(resolved, expected.pid, expected.observation, actions, {
									settleWrite: !finalReadCoversWrite,
								}),
							),
						);
					let dispatch: StepDispatch;
					try {
						dispatch = await send(runnable, targetActions);
					} catch (error: unknown) {
						// A described control can be relabelled between the read that found it and the press (Calculator's Clear
						// turns into All Clear), so its description is matched once more on a fresh read. An id names one observed
						// control and keeps refusing.
						if (target === undefined || !isStaleControlError(error)) {
							throw error;
						}
						chain.elements = undefined;
						const located = await this.resolveStepTarget(chain, findTarget ?? findQueryTarget(target));
						if ("missing" in located) {
							throw error;
						}
						const element = located.found.element;
						resolvedElement = resolvedAs(element);
						dispatch = await send(driver.resolve(step, element.id), element.actions);
					}
					if (dispatch.shortcut !== undefined) {
						stepShortcuts.set(position, dispatch.shortcut);
					}
					const draggedItems =
						dragged.length === 0
							? undefined
							: await this.settledDragReport(
									expected.pid,
									expected.observation.windowId,
									dragged,
									[...(await readBaseline()).elements.values()],
									{ onto: droppedOn },
									async () => [...(await readBaseline()).elements.values()],
								);
					// A command-click adds to the selection: one that dropped a row selected before replaced it instead, which is no
					// change to report as made (read live: Finder took a background command-click by id as a plain click).
					const commandClick =
						finder && step.type === "click" && normalizeModifiers(step.modifiers).includes("command");
					let deselected: readonly string[] = [];
					if (commandClick && expectedSelection !== undefined && expectedSelection.length > 0) {
						const selectedNow = selectedFinderItems((await readBaseline()).elements);
						deselected = expectedSelection.filter((name) => !selectedNow.includes(name));
					}
					const failure =
						dispatch.unconfirmed ??
						(draggedItems?.moved === false
							? `the drag was sent but Finder still lists ${dragged.join(", ")} here: nothing moved`
							: deselected.length > 0
								? `the command-click replaced the selection instead of adding to it: ${deselected.join(", ")} ${deselected.length === 1 ? "is" : "are"} no longer selected. Add a row with perform_secondary_action select_add instead`
								: undefined);
					reports.push({
						step: position,
						type: step.type,
						input_dispatched: dispatch.alreadySatisfied !== true,
						status: failure !== undefined ? "failed" : dispatch.alreadySatisfied ? "satisfied" : "dispatched",
						...(failure === undefined ? {} : { reason: failure }),
						route: dispatch.route,
						delivery: dispatch.delivery,
						...(dispatch.fallback === undefined ? {} : { fallback: dispatch.fallback }),
						...(dispatch.clipboard === undefined ? {} : { clipboard: dispatch.clipboard }),
						...(dispatch.stroke === true ? { stroke: true as const } : {}),
						...(dispatch.confirmed === undefined ? {} : { evidence: dispatch.confirmed }),
						...(resolvedElement === undefined ? {} : { resolved_element: resolvedElement }),
						...(foundEvidence === undefined ? {} : { found: foundEvidence }),
						...(dispatch.detail === undefined ? {} : { detail: dispatch.detail }),
						...(draggedItems === undefined ? {} : { detail: { dragged_items: draggedItems } }),
					});
					if (failure !== undefined) {
						stoppedEarly = true;
						break;
					}
					if (finder && stepElement !== undefined && lastSeen !== undefined) {
						const item = finderItemOf(lastSeen, stepElement.id);
						if (step.type === "click") {
							targetedItems =
								item === undefined
									? undefined
									: commandClick
										? [...new Set([...(expectedSelection ?? []), item])]
										: [item];
						} else if (step.type === "perform_secondary_action" && item !== undefined) {
							if (step.action === "select") {
								targetedItems = [item];
							} else if (step.action === "select_add") {
								targetedItems = [...new Set([...(expectedSelection ?? []), item])];
							}
						}
					}
					if (committedName !== undefined) {
						targetedItems = [committedName];
						renameReturned = true;
					}
					nameEditorExpected = finder && step.type === "invoke_menu" && opensFinderNameEditor(step.path);
					control.onProgress?.(position + 1, steps.length, `${step.type} dispatched`);
				} catch (error: unknown) {
					// An action the app carried out yet answered with an error code (Finder's AXOpen on a folder, -25205) counts
					// as dispatched when the read after it shows the UI changed, and the batch goes on.
					const overruled = axErrorAfterActing(error);
					if (overruled !== undefined) {
						// What it changed can show a moment later (a folder AXOpen opened lists its items after the answer): the
						// UI is read again, bounded, each read compared with the one before it.
						const settleBy = Date.now() + AX_ERROR_SETTLE_MILLISECONDS;
						let after = await readBaseline();
						let windows = await this.describeWindowSideEffects(beforeAction, expected.pid);
						while (!after.changed && windows.length === 0 && Date.now() < settleBy) {
							await delayMilliseconds(TARGET_POLL_INTERVAL_MILLISECONDS);
							after = await readBaseline();
							windows = await this.describeWindowSideEffects(beforeAction, expected.pid);
						}
						if (after.changed || windows.length > 0) {
							chain.elements = undefined;
							chain.changed = true;
							reports.push({
								step: position,
								type: step.type,
								input_dispatched: true,
								status: "dispatched",
								ax_error_overruled: overruled,
								...(resolvedElement === undefined ? {} : { resolved_element: resolvedElement }),
							});
							control.onProgress?.(position + 1, steps.length, `${step.type} dispatched`);
							continue;
						}
					}
					reports.push({
						step: position,
						type: step.type,
						...failedDelivery(error),
						status: "failed",
						...(error instanceof ToolFailure && error.delivery === "not_sent"
							? { refusal: { code: error.code, hint: error.hint } }
							: {}),
						reason:
							error instanceof InputInterrupted
								? `stopped while this step was sending input; nothing more was sent. ${error.message}`
								: error instanceof Error
									? error.message
									: String(error),
					});
					stoppedEarly = true;
					if (error instanceof InputInterrupted) {
						halted(position + 1);
					}
					break;
				}
			}

			const report = {
				...summarizeRunSteps(reports, steps.length, stoppedEarly, chain.changed),
				...(refused === undefined ? {} : { refused }),
				...(fast
					? {
							pace: "fast",
							pace_note: FAST_PACE_NOTE,
							tree_reads: treeReads,
						}
					: {}),
			};
			try {
				const verificationStartedAt = Date.now();
				const outcomeOptions =
					expect?.checks !== undefined && expect.checks.length > 0
						? { ...options, fullState: true }
						: renameReturned
							? { ...options, retainTree: true }
							: options;
				let outcome = await this.readOutcome(
					expected.pid,
					expected.observation,
					outcomeOptions,
					undefined,
					beforeAction,
				);
				// A batch that ends on a shortcut waits for the sheet or window it opens, as press_keys does.
				const last = stoppedEarly ? undefined : steps.at(-1);
				if (
					last?.type === "press_keys" &&
					hasCommandChord(last.keys) &&
					!chain.changed &&
					this.showsNothing(outcome.state, []) &&
					(await this.awaitOpenedWindow(
						beforeAction,
						expected.pid,
						Date.now() + SHORTCUT_WINDOW_GRACE_MILLISECONDS,
					))
				) {
					outcome = await this.readOutcome(
						expected.pid,
						expected.observation,
						outcomeOptions,
						undefined,
						beforeAction,
					);
				}
				// After the outcome read, as in mutate: a window a step opens can reach the WindowServer after the step returns.
				const windowEventsPromise = this.describeWindowSideEffects(beforeAction, expected.pid);
				let verification =
					expect === undefined ? undefined : await this.runChecks(expected.pid, outcome.state, expect);
				let finalOutcome = outcome;
				if (
					expect !== undefined &&
					verification !== undefined &&
					!verification.verified &&
					expect.timeoutMs !== undefined
				) {
					const polled = await this.pollVerification(expected.pid, expect, this.boundWindows.get(expected.pid), {
						state: outcome.state,
						verification,
						startedAt: verificationStartedAt,
					});
					verification = polled.verification;
					finalOutcome = this.outcomeFromState(expected.pid, expected.observation, polled.state, {
						...outcome.timing,
						verificationPoll: Math.round(performance.now() - verificationStartedAt),
					});
				}
				const windowEvents = await windowEventsPromise;
				const closedWindows = this.closedWindowsSince(beforeAction, expected.pid);
				const sentReports = reports.filter((entry) => entry.input_dispatched);
				this.learnOutcome(
					expected.observation,
					steps.map(
						(step, position): ActedStep => ({
							step: learnableStep(step),
							control: stepControls.get(position),
							status: missingControls.has(position)
								? "missing"
								: (reports.find((entry) => entry.step === position)?.status ?? "skipped"),
							shortcut: stepShortcuts.get(position),
						}),
					),
					finalOutcome,
					{
						windowEvents,
						closed: closedWindows.length,
						verified: verification?.verified,
						// Every step that sent input read its own effect back, as observedRunStepsResult counts a batch confirmed.
						confirmed:
							!stoppedEarly &&
							sentReports.length > 0 &&
							sentReports.every((entry) => entry.evidence !== undefined),
					},
				);
				const answered = closedWindows.length === 0 ? report : { ...report, closed_windows: closedWindows };
				const shown =
					(await this.inOpenedWindow(
						expected.pid,
						finalOutcome.state,
						windowEvents,
						options.includeScreenshot === true,
					)) ?? finalOutcome;
				if (
					verification !== undefined &&
					shown === finalOutcome &&
					finalOutcome.contextUnchanged &&
					finalOutcome.nextToken !== undefined
				) {
					const read = { ...finalOutcome.state, elements: [...finalOutcome.elements] };
					control.onOutcome?.(read, this.knowledge?.recall(read));
				}
				return observedRunStepsResult(
					shown.state,
					renameReturned
						? { ...answered, ...renamePending(finalOutcome.elements, finalOutcome.state.focusedDialog) }
						: answered,
					verification,
					shown.contextUnchanged,
					shown.nextToken,
					windowEvents,
				);
			} catch (error: unknown) {
				this.clearTokenFor(expected.pid);
				return postActionErrorResult(error, { runSteps: report, ...batchDelivery(report.steps) });
			}
		});
	}

	/**
	 * Run keyboard and pointer lanes against one observation, with an optional capture watching
	 * while they work. The whole batch holds the app's lane once, so the scheduler can overlap
	 * lanes the native driver keeps independent; only the final read and verification run after
	 * every lane has settled. A lane failure is reported per lane, never silently retried.
	 */
	runHands(request: RunHandsRequest, driver: RunStepDriver, control: RunControl = {}): Promise<ToolResult> {
		return this.enqueueInput(this.laneForRequestedToken(request.token), { control }, async () => {
			const allSteps = request.chunks.flatMap((chunk) => [...chunk.keyboard, ...chunk.pointer]);
			// A text write cannot open or close a window; pointer input and key sequences can.
			const trackWindowSideEffects = request.chunks.some(
				(chunk) => chunk.pointer.length > 0 || chunk.keyboard.some((step) => step.type !== "type_text"),
			);
			const beforeActionPromise = trackWindowSideEffects
				? this.captureWindowBaseline(this.laneForRequestedToken(request.token))
				: Promise.resolve(undefined);
			let expected: Awaited<ReturnType<typeof this.beginMutation>>;
			try {
				expected = await this.beginMutation(
					request.token,
					request.app,
					(observation) => {
						for (const step of allSteps) {
							if (step.type === "window_state") throw new Error("window_state requires a separate run_steps");
							driver.validate(step, observation);
						}
					},
					allSteps.some(needsSameBounds),
					false,
					firstClickAim(request.chunks[0]?.pointer[0], driver),
					false,
					allSteps.length === 1 && allSteps[0]?.type === "click" && !allSteps[0].context,
				);
			} catch (error: unknown) {
				const refused = this.refusalFrom(error);
				if (refused !== undefined) {
					return refused;
				}
				throw error;
			}
			const beforeAction = await beforeActionPromise;
			if (beforeAction !== undefined) {
				this.forgetClosedBoundWindow(expected.pid, beforeAction);
			}
			const allowWarm = expected.observation.mayShowSecrets !== true;
			if (!allowWarm) {
				this.hotFrames.drop();
			} else {
				this.hotFrames.start(expected.pid, expected.observation.windowId, expected.observation.windowBounds);
			}
			const halted = this.inputHalt(control.signal);
			if (halted !== undefined) {
				return refusalResult(halted.reason, halted.message);
			}
			// Two hands at once are no sequence a route can hold: what they type is kept out of knowledge, and the steps
			// learned so far for this app end here.
			const handsApp = this.knownApps.get(expected.pid);
			if (handsApp !== undefined) {
				this.knowledge?.act(
					handsApp,
					allSteps.map((step) => ({ step: { ...learnableStep(step), type: "hands" }, status: "dispatched" })),
					{},
				);
			}

			const delivery = this.computer.delivery === "background" ? "background" : "attended";
			const focusResources: readonly HandResource[] = delivery === "attended" ? ["focus"] : [];
			const lastChunk = request.chunks.length - 1;
			const runLane = async (
				kind: "keyboard" | "pointer",
				steps: readonly RunStep[],
				chunkIndex: number,
			): Promise<readonly RunStepReport[]> => {
				const reports: RunStepReport[] = [];
				const progressPrefix = lastChunk > 0 ? `chunk ${chunkIndex} ` : "";
				try {
					for (const [index, step] of steps.entries()) {
						const stop = this.inputHalt(control.signal);
						if (stop !== undefined) {
							throw stop;
						}
						// beginMutation already ran the one preflight for this call. The first step of the first chunk
						// only has to prove that the observation still names the same window; every later step retains
						// the full preflight because earlier input may have moved or replaced it.
						const guard = await this.chainGuard(expected.pid, expected.observation, step, {
							preflight: chunkIndex > 0 || index > 0,
						});
						if (guard !== undefined) {
							throw new Error(`window guard refused the ${kind} lane: ${guard}`);
						}
						const elementIndex = driver.elementIndex(step);
						const actions =
							elementIndex === undefined ? undefined : expected.elements?.get(elementIndex)?.actions;
						const finalReadCoversWrite =
							chunkIndex === lastChunk &&
							index === steps.length - 1 &&
							step.type === "type_text" &&
							request.expect === undefined;
						const dispatch = await timed(`hands.${kind}.dispatch`, () =>
							this.inInputScope(expected.pid, expected.observation, control.signal, () =>
								driver.dispatch(step, expected.pid, expected.observation, actions, {
									settleWrite: !finalReadCoversWrite,
								}),
							),
						);
						reports.push({
							step: index,
							type: step.type,
							input_dispatched: true,
							status: "dispatched",
							...dispatch,
						});
						control.onProgress?.(
							reports.length,
							steps.length,
							`${progressPrefix}${kind} ${step.type} dispatched`,
						);
					}
					return reports;
				} catch (error: unknown) {
					const step = steps[reports.length];
					const delivery = failedDelivery(error);
					if (step && delivery.failure) {
						reports.push({
							step: reports.length,
							type: step.type,
							status: "failed",
							reason: handsErrorText(error),
							...delivery,
						});
					}
					throw new HandsLaneError(reports, error);
				}
			};

			// Chunks run in order and the lanes inside one chunk overlap. The next chunk starts as soon as this
			// chunk's input lanes finish (with overlap=never, once every lane has finished), so a chunk's capture
			// can still be running while the next chunk types and points. A failed or stopped chunk ends the call, and so
			// does a chunk whose expect does not hold on the read taken once its input ends.
			const run: HandsChunkRun = { tasks: [], taskChunk: [], runs: [], checks: new Map(), started: 0 };
			const coordinator = new HandsCoordinator();
			let stopChunks = false;
			const startChunks = async (): Promise<void> => {
				for (const [chunkIndex, chunk] of request.chunks.entries()) {
					if (stopChunks || this.inputHalt(control.signal) !== undefined) {
						return;
					}
					const tasks: HandTask<HandsLaneValue>[] = [];
					let remainingInputLanes = 0;
					let settleInputs = (): void => {};
					const inputsSettled = new Promise<void>((resolve) => {
						settleInputs = resolve;
					});
					const inputLane = (
						hand: "left" | "right",
						kind: "keyboard" | "pointer",
						steps: readonly RunStep[],
						resource: HandResource,
					): void => {
						if (steps.length === 0) {
							return;
						}
						remainingInputLanes += 1;
						tasks.push({
							hand,
							resources: [resource, ...focusResources],
							run: async () => {
								try {
									return await underIntent(chunk.intent?.[kind], () => runLane(kind, steps, chunkIndex));
								} catch (error: unknown) {
									stopChunks = true;
									throw error;
								} finally {
									remainingInputLanes -= 1;
									if (remainingInputLanes === 0) {
										settleInputs();
									}
								}
							},
						});
					};
					inputLane("right", "keyboard", chunk.keyboard, "keyboard");
					inputLane("left", "pointer", chunk.pointer, "pointer");
					const vision = chunk.vision;
					if (vision !== undefined) {
						tasks.push({
							hand: "vision",
							resources: ["capture"],
							run: async () =>
								await underIntent(chunk.intent?.vision, () =>
									timed("hands.vision.capture", () =>
										this.captureVisionLane(
											expected.pid,
											vision,
											// The hot-frame refresher started above captures this same window; naming it lets the lane
											// take the refresher's frame instead of racing it for the window's one native capture slot.
											this.boundWindows.get(expected.pid) ?? expected.observation.windowId,
											allowWarm,
										),
									),
								),
						});
					}
					if (remainingInputLanes === 0) {
						settleInputs();
					}
					const offset = run.tasks.length;
					run.tasks.push(...tasks);
					run.taskChunk.push(...tasks.map(() => chunkIndex));
					const chunkRun = coordinator.run(tasks, {
						policy: request.overlap,
						...(control.signal === undefined ? {} : { signal: control.signal }),
					});
					run.runs.push({ offset, result: chunkRun });
					run.started = chunkIndex + 1;
					const chunkDone = chunkRun.then(
						() => undefined,
						() => {
							stopChunks = true;
						},
					);
					void chunkDone.then(settleInputs);
					await (request.overlap === "never" ? chunkDone : inputsSettled);
					const chunkExpect = chunk.expect;
					if (chunkExpect !== undefined && !stopChunks) {
						const check = await timed("hands.chunk.verify", () => this.checkChunk(expected.pid, chunkExpect));
						run.checks.set(chunkIndex, check);
						stopChunks = !chunkCheckHeld(check);
					}
				}
			};
			const inputsSettled = startChunks();
			const handsPromise = timed("hands.coordinator", async () => {
				await inputsSettled;
				const results = await Promise.all(run.runs.map((chunkRun) => chunkRun.result));
				return mergeHandsChunks(
					request.overlap,
					run.runs.map((chunkRun) => chunkRun.offset),
					results,
					run.started < request.chunks.length && control.signal?.aborted === true,
				);
			});
			void handsPromise.catch(() => undefined);
			await inputsSettled;
			const deferredOutcome =
				(request.outcomeMode ?? "deferred") === "deferred" &&
				request.expect === undefined &&
				request.fullState !== true &&
				request.includeScreenshot !== true;
			if (deferredOutcome) {
				return await this.deferredHandsTail(handsPromise, run, expected, beforeAction, request);
			}
			const windowEventsPromise = trackWindowSideEffects
				? this.describeWindowSideEffects(beforeAction, expected.pid)
				: Promise.resolve<readonly WindowEvent[]>([]);
			void windowEventsPromise.catch(() => undefined);
			const verificationStartedAt = Date.now();
			const outcomePromise = this.readOutcome(
				expected.pid,
				expected.observation,
				{
					fullState:
						request.expect?.checks !== undefined && request.expect.checks.length > 0 ? true : request.fullState,
					includeScreenshot: request.includeScreenshot,
				},
				expected.elements,
				beforeAction,
			);
			void outcomePromise.catch(() => undefined);

			let hands: HandsRunResult<HandsLaneValue>;
			try {
				hands = await handsPromise;
			} catch (error: unknown) {
				this.clearTokenFor(expected.pid);
				throw error;
			}

			try {
				const outcome = await outcomePromise;
				let verification =
					request.expect === undefined
						? undefined
						: await this.runChecks(expected.pid, outcome.state, request.expect);
				let finalOutcome = outcome;
				if (
					request.expect !== undefined &&
					verification !== undefined &&
					!verification.verified &&
					request.expect.timeoutMs !== undefined
				) {
					const polled = await this.pollVerification(
						expected.pid,
						request.expect,
						this.boundWindows.get(expected.pid),
						{ state: outcome.state, verification, startedAt: verificationStartedAt },
					);
					verification = polled.verification;
					finalOutcome = this.outcomeFromState(expected.pid, expected.observation, polled.state, {
						...outcome.timing,
						verificationPoll: Math.round(performance.now() - verificationStartedAt),
					});
				}
				const windowEvents = await windowEventsPromise;
				const { report, images } = this.handsReport(
					hands,
					run,
					request,
					finalOutcome.state.screenshotBase64.length > 0 ? 1 : 0,
				);
				return observedHandsResult(
					finalOutcome.state,
					report,
					verification,
					finalOutcome.contextUnchanged,
					finalOutcome.nextToken,
					windowEvents,
					handsDispatch(hands.lanes),
					finalOutcome.timing,
					images,
				);
			} catch (error: unknown) {
				this.clearTokenFor(expected.pid);
				const { report } = this.handsReport(hands, run, request, undefined);
				return postActionErrorResult(error, {
					...batchDelivery(report.lanes.flatMap((lane) => lane.steps)),
					hands: {
						policy: report.policy,
						overlap_ms: report.overlap_ms,
						sequential_estimate_ms: report.sequential_estimate_ms,
						aborted: report.aborted,
						lanes: report.lanes,
						...(report.stoppedEarly === undefined ? {} : { stoppedEarly: report.stoppedEarly }),
						...(report.chunks === undefined ? {} : { chunks: report.chunks }),
					},
				});
			}
		});
	}

	/**
	 * The deferred outcome for an input-only call: no result read at all. The app's own accessibility
	 * events (bounded settle) stand in for the read, and the next token carries the pre-action
	 * observation without element ids, so the window guard still protects every later call while
	 * element ids are honestly labeled as predating the action.
	 */
	private async deferredHandsTail(
		handsPromise: Promise<HandsRunResult<HandsLaneValue>>,
		run: HandsChunkRun,
		expected: {
			readonly pid: number;
			readonly observation: InputObservation;
			readonly elements: ObservedElementIdentity | undefined;
		},
		beforeAction: readonly number[] | undefined,
		request: Pick<RunHandsRequest, "chunks">,
	): Promise<ToolResult> {
		let hands: HandsRunResult<HandsLaneValue>;
		try {
			hands = await handsPromise;
		} catch (error: unknown) {
			this.clearTokenFor(expected.pid);
			throw error;
		}
		const checkMissed = [...run.checks.values()].some((check) => !chunkCheckHeld(check));
		if (hands.aborted || hands.lanes.some((lane) => !lane.ok) || checkMissed) {
			// Part of the input may have gone out with no dispatch report to trust, or the app is not where a chunk's
			// expect said it would be: read the result live instead of deferring it, exactly as a failed mutation would.
			const { report } = this.handsReport(hands, run, request, undefined);
			try {
				const outcome = await this.readOutcome(
					expected.pid,
					expected.observation,
					{ fullState: false, includeScreenshot: false },
					expected.elements,
					beforeAction,
				);
				const finalOutcome = this.outcomeFromState(
					expected.pid,
					expected.observation,
					outcome.state,
					outcome.timing,
				);
				const windowEvents = await this.describeWindowSideEffects(beforeAction, expected.pid);
				return observedHandsResult(
					finalOutcome.state,
					report,
					undefined,
					finalOutcome.contextUnchanged,
					finalOutcome.nextToken,
					windowEvents,
					handsDispatch(hands.lanes),
					finalOutcome.timing,
					[],
				);
			} catch (error) {
				this.clearTokenFor(expected.pid);
				return postActionErrorResult(error, {
					hands: report,
					...batchDelivery(report.lanes.flatMap((lane) => lane.steps)),
				});
			}
		}
		const inputDispatched = hands.lanes.some(
			(lane) => isStepReports(lane.value) && lane.value.some((step) => step.input_dispatched),
		);
		const settle = inputDispatched ? settleDeferredOutcome(expected.pid) : { events: 0, settleMs: 0 };
		const nextToken = this.issue(expected.observation, undefined, true);
		const { report, images } = this.handsReport(hands, run, request, 0);
		return deferredHandsResult(
			expected.observation,
			report,
			settle,
			nextToken,
			handsDispatch(hands.lanes),
			{
				settle: settle.settleMs,
			},
			images,
		);
	}

	/**
	 * The hands report for a finished call and its vision images, in chunk order. A one-chunk call keeps its flat
	 * shape; a chunked call tags each lane with its chunk and adds one summary per chunk. firstImageIndex is where
	 * the vision images start in the result content; undefined leaves vision out.
	 */
	private handsReport(
		hands: HandsRunResult<HandsLaneValue>,
		run: HandsChunkRun,
		request: Pick<RunHandsRequest, "chunks">,
		firstImageIndex: number | undefined,
	): { readonly report: RunHandsReport; readonly images: readonly ToolContent[] } {
		// A chunk with an expect reports per chunk even alone, since its verification belongs to that chunk.
		const chunked = request.chunks.length > 1 || request.chunks.some((chunk) => chunk.expect !== undefined);
		const lanes = hands.lanes.map((lane) => {
			const chunk = run.taskChunk[lane.index];
			return this.handsLaneReport(
				lane,
				run.tasks,
				chunked ? chunk : undefined,
				request.chunks[chunk ?? 0]?.intent?.[laneKind(lane.hand)],
			);
		});
		const images: ToolContent[] = [];
		const visionFor = (chunkIndex: number): RunHandsVisionReport | undefined => {
			const options = request.chunks[chunkIndex]?.vision;
			if (firstImageIndex === undefined || options === undefined) {
				return undefined;
			}
			const lane = hands.lanes.find(
				(candidate) => candidate.hand === "vision" && run.taskChunk[candidate.index] === chunkIndex,
			);
			const capture = lane?.ok === true && isVisionCapture(lane.value) ? lane.value : undefined;
			const report = handsVisionReport(options, lane, capture, firstImageIndex + images.length);
			if (capture?.image !== undefined) {
				images.push({ type: "image", data: capture.image.base64, mimeType: capture.image.mimeType });
			}
			return report;
		};
		const base = {
			policy: hands.policy,
			overlap_ms: Math.round(hands.overlapMs),
			sequential_estimate_ms: Math.round(hands.sequentialEstimateMs),
			aborted: hands.aborted,
			lanes,
			...(hands.notStarted.length === 0
				? {}
				: { unstarted: hands.notStarted.map((index) => run.tasks[index]?.hand ?? String(index)) }),
		};
		if (!chunked) {
			const vision = visionFor(0);
			return { report: { ...base, ...(vision === undefined ? {} : { vision }) }, images };
		}
		const chunks = request.chunks.map((_, chunkIndex): RunHandsChunkReport => {
			if (chunkIndex >= run.started) {
				return { chunk: chunkIndex, status: "skipped", lanes: [], overlap_ms: 0 };
			}
			const own = hands.lanes.filter((lane) => run.taskChunk[lane.index] === chunkIndex);
			const unstarted = hands.notStarted.some((index) => run.taskChunk[index] === chunkIndex);
			const vision = visionFor(chunkIndex);
			const check = run.checks.get(chunkIndex);
			const status =
				own.some((lane) => lane.aborted) || unstarted
					? "aborted"
					: own.some((lane) => !lane.ok) || (check !== undefined && !chunkCheckHeld(check))
						? "failed"
						: "completed";
			return {
				chunk: chunkIndex,
				status,
				lanes: own.map((lane) => laneKind(lane.hand)),
				overlap_ms: Math.round(measureOverlapMs(own)),
				...(vision === undefined ? {} : { vision }),
				...check,
			};
		});
		return {
			report: { ...base, stoppedEarly: chunks.some((chunk) => chunk.status === "failed"), chunks },
			images,
		};
	}

	private async captureVisionLane(
		pid: number,
		vision: RunHandsVisionOptions,
		windowId: number | undefined,
		allowWarm: boolean,
	): Promise<HandsVisionCapture> {
		const startedAt = performance.now();
		if (allowWarm && windowId !== undefined && vision.includeScreenshot !== false) {
			const warm = this.hotFrames.latestFor(pid, windowId);
			if (warm !== undefined) {
				return {
					image: {
						base64: warm.data.toString("base64"),
						mimeType: "image/jpeg",
						width: warm.width,
						height: warm.height,
					},
					durationMs: performance.now() - startedAt,
					frameAgeMs: Math.max(0, Date.now() - warm.capturedAt),
					hot: true,
				};
			}
			if (this.hotFrames.engaged(pid, windowId)) {
				const waited = await this.hotFrames.waitForFrame(
					pid,
					windowId,
					this.hotFrames.warming(pid, windowId) ? HOT_FRAME_FIRST_FRAME_BUDGET_MS : HOT_FRAME_WAIT_BUDGET_MS,
				);
				if (waited !== undefined) {
					return {
						image: {
							base64: waited.data.toString("base64"),
							mimeType: "image/jpeg",
							width: waited.width,
							height: waited.height,
						},
						durationMs: performance.now() - startedAt,
						frameAgeMs: Math.max(0, Date.now() - waited.capturedAt),
						hot: true,
					};
				}
				this.hotFrames.drop();
			}
		}
		const state = await this.computer.getAppState(pid, {
			...STRICT_STATE_OPTIONS,
			includeScreenshot: vision.includeScreenshot !== false,
			includeAccessibilityTree: false,
			settleMs: vision.settleMs ?? 0,
			...(vision.maxElements === undefined ? {} : { maxElements: vision.maxElements }),
			...(windowId === undefined ? {} : { windowId }),
		});
		const captured = state.screenshotBase64.length > 0;
		return {
			image: captured
				? {
						base64: state.screenshotBase64,
						mimeType: state.screenshotMimeType ?? "image/png",
						width: state.screenshotWidth,
						height: state.screenshotHeight,
					}
				: undefined,
			...(captured ? {} : { unavailable: state.screenshotUnavailable ?? "the capture returned no image" }),
			durationMs: performance.now() - startedAt,
			hot: false,
		};
	}

	/**
	 * A chunk's expect on a fresh read of the window, polled up to its timeout. The read is a probe, so the input
	 * observation and the baseline the call's outcome is diffed against stay the call's own; a failed read fails it.
	 */
	private async checkChunk(pid: number, expect: VerifyRequest): Promise<HandsChunkCheck> {
		try {
			const { verification } = await this.pollVerification(pid, expect, this.boundWindows.get(pid), undefined, {
				probe: true,
			});
			return { verification };
		} catch (error: unknown) {
			return { error: handsErrorText(error) };
		}
	}

	private handsLaneReport(
		lane: HandsRunResult<unknown>["lanes"][number],
		tasks: readonly HandTask<unknown>[],
		chunk: number | undefined,
		intent: string | undefined,
	): RunHandsLaneReport {
		const task = tasks[lane.index];
		const failure = lane.error instanceof HandsLaneError ? lane.error : undefined;
		return {
			hand: lane.hand,
			lane: laneKind(lane.hand),
			...(chunk === undefined ? {} : { chunk }),
			...(intent === undefined ? {} : { intent }),
			status: lane.ok ? "completed" : lane.aborted ? "aborted" : "failed",
			resources: task?.resources ?? [],
			steps: isStepReports(lane.value) ? lane.value : (failure?.reports ?? []),
			started_ms: lane.startedMs,
			finished_ms: lane.finishedMs,
			wait_ms: lane.waitMs,
			duration_ms: lane.durationMs,
			...(lane.error === undefined
				? {}
				: { error: handsErrorText(failure === undefined ? lane.error : failure.laneError) }),
		};
	}

	invalidate(): void {
		this.closed = true;
		this.tokens.clear();
		this.tokenByPid.clear();
		this.helperOwners.clear();
		this.openers.clear();
		// The session is over: every window it held is free for the next one at once.
		this.claims?.releaseProcess();
	}

	/**
	 * A worker coordinator tells this session which apps its workers hold. From then on a call on such an app that
	 * is not that worker's own is refused before it runs, so it can neither drive the worker's app nor replace the
	 * worker's live token with its own.
	 */
	setAppOwnership(probe: AppOwnershipProbe): void {
		this.appOwnership = probe;
	}

	/** Retire a released worker's context without disturbing another app's live token. */
	revokeToken(token: string): void {
		const live = this.tokens.get(token);
		if (live === undefined) return;
		this.tokens.delete(token);
		if (this.tokenByPid.get(live.key) === token) {
			this.tokenByPid.delete(live.key);
			this.reusableReads.delete(live.key);
		}
	}

	async close(): Promise<void> {
		this.invalidate();
		this.hotFrames.dispose();
		this.closePromise ??= Promise.all([this.globalTail, ...this.tails.values()]).then(async () =>
			this.computer.close(),
		);
		await this.closePromise;
	}

	private async readWritePlan(pid: number, request: VerifyRequest, windowId?: number) {
		this.assertOpen();
		const window = windowId === undefined ? await this.boundWindowOption(pid) : { windowId };
		this.assertOpen();
		const state = await this.computer.getAppState(pid, {
			...STRICT_STATE_OPTIONS,
			...window,
			includeScreenshot: false,
			allowOcrFallback: false,
			settleMs: 0,
			probeValueSettable: true,
		});
		this.assertOpen();
		return { state, verification: await this.runChecks(pid, state, request) };
	}

	verify(token: string, app: string, request: VerifyRequest, onFreshState?: FreshStateCallback): Promise<ToolResult> {
		return this.enqueue(this.laneForRequestedToken(token), async () => {
			const active = this.consume(token);
			const targetPid = await this.resolvePidForToken(app, active.observation.pid);
			if (targetPid !== active.observation.pid) {
				throw new Error("requested app does not match the token observation");
			}
			this.taintExpect(request);
			const { state, verification } =
				request.probeValueSettable && (request.timeoutMs ?? 0) === 0
					? await this.readWritePlan(targetPid, request, active.observation.windowId)
					: await this.pollVerification(targetPid, request, active.observation.windowId);
			const observation = this.computer.getInputObservation(targetPid);
			this.noteRead(state, observation);
			const sameContext =
				observation !== undefined &&
				observation.pid === active.observation.pid &&
				observation.bundleId === active.observation.bundleId &&
				observation.windowId === active.observation.windowId &&
				state.pid === active.observation.pid &&
				state.bundleId === active.observation.bundleId;
			if (onFreshState !== undefined && !sameContext) {
				throw new Error("the app context changed during verification; observe the app again");
			}
			const verifiedApp = verification.verified ? this.knownApps.get(targetPid) : undefined;
			if (verifiedApp !== undefined) {
				this.knowledge?.verified(verifiedApp);
			}
			// The checks are a read and stand either way; the next token is for a window this session still holds.
			const issuable =
				observation !== undefined &&
				observationMatchesState(observation, state) &&
				this.claimOwn(targetPid, observation.windowId, "observed");
			if (issuable && sameContext && onFreshState !== undefined) {
				onFreshState(structuredClone(state), this.knowledge?.recall(state, observation));
			}
			const nextToken = issuable ? this.issue(observation, observedElementIdentity(state)) : undefined;
			return verificationResult(verification, state, nextToken);
		});
	}

	private async waitForStep(
		targetPid: number,
		wait: StepWait,
		signal: AbortSignal | undefined,
	): Promise<{
		readonly satisfied: boolean;
		readonly changed: boolean;
		readonly waitedMs: number;
		readonly reason: string;
	}> {
		const startedAt = Date.now();
		const deadline = startedAt + wait.timeoutMs;
		// A zero timeout keeps its single-pass meaning; only a positive budget gates whether work may start.
		const budgeted = wait.timeoutMs > 0;
		let changed = false;
		let firstObservation = true;
		let retryWindowId: number | undefined;
		let lastUnmet = "wait condition is unmet";
		for (;;) {
			this.assertOpen();
			if (!firstObservation && !signal?.aborted) {
				const remaining = deadline - Date.now();
				if (remaining > 0) {
					await waitForVerificationChange(this.computer, targetPid, deadline);
					this.assertOpen();
				}
			}
			if (signal?.aborted === true) {
				const waitedMs = Date.now() - startedAt;
				return { satisfied: false, changed, waitedMs, reason: "cancelled by the client while waiting" };
			}
			if (!firstObservation && deadline - Date.now() <= 0) {
				const waitedMs = Date.now() - startedAt;
				return { satisfied: false, changed, waitedMs, reason: `after ${waitedMs} ms: ${lastUnmet}` };
			}
			// The bound-window listing is an inventory query like any other: an expired budget must not start it.
			const windowOption: { readonly windowId?: number } =
				retryWindowId === undefined ? await this.boundWindowOption(targetPid) : { windowId: retryWindowId };
			if (budgeted && deadline - Date.now() <= 0) {
				const waitedMs = Date.now() - startedAt;
				return { satisfied: false, changed, waitedMs, reason: `after ${waitedMs} ms: ${lastUnmet}` };
			}
			firstObservation = false;
			let state: AppState;
			try {
				state = await this.computer.getAppState(targetPid, {
					...STRICT_STATE_OPTIONS,
					includeScreenshot: false,
					allowOcrFallback: false,
					settleMs: 0,
					...windowOption,
				});
			} catch (error: unknown) {
				// "Safe to retry" belongs to this read, not to earlier steps that already sent input.
				if (
					!(error instanceof ToolFailure) ||
					error.delivery !== "not_sent" ||
					error.retry !== "safe" ||
					(error.code !== "APP_BUSY" && error.code !== "WINDOW_NOT_ACCESSIBLE")
				) {
					throw error;
				}
				retryWindowId = windowOption.windowId;
				lastUnmet = `could not observe the wait condition (${error.code})`;
				continue;
			}
			retryWindowId = undefined;
			this.assertOpen();
			changed = changed || hasAxChange(state);
			const unmet: string[] = [];
			if (wait.query !== undefined) {
				const present = hasElementMatch(state.elements, wait.query);
				const incomplete = present ? undefined : incompleteWindowTree(state);
				if (incomplete !== undefined) {
					unmet.push(`${describeQuery(wait.query)}: ${incomplete}`);
				} else if (present === wait.gone) {
					unmet.push(`${describeQuery(wait.query)} is ${wait.gone ? "still shown" : "not shown"}`);
				}
			}
			const wantedTitle = wait.windowTitle;
			if (wantedTitle !== undefined && !titleContains(state.windowTitle, wantedTitle)) {
				const remainingBeforeProbe = deadline - Date.now();
				const titles =
					remainingBeforeProbe > 0 ? (await this.windowsForPid(targetPid)).map((window) => window.title) : [];
				if (!titles.some((title) => titleContains(title, wantedTitle))) {
					unmet.push(`no open window's title contains ${JSON.stringify(wantedTitle)}`);
				}
			}
			const waitedMs = Date.now() - startedAt;
			if (unmet.length === 0) {
				return { satisfied: true, changed, waitedMs, reason: "" };
			}
			lastUnmet = unmet.join("; ");
		}
	}

	private async pollVerification(
		targetPid: number,
		request: VerifyRequest,
		windowId?: number,
		initial?: {
			readonly state: AppState;
			readonly verification: Verification;
			readonly startedAt: number;
		},
		{ probe }: { readonly probe?: boolean } = {},
	): Promise<{ readonly state: AppState; readonly verification: Verification }> {
		return pollVerification({
			computer: this.computer,
			pid: targetPid,
			initial,
			timeoutMs: request.timeoutMs ?? 0,
			probe: probe === true,
			undecidable: request.undecidable,
			assertOpen: () => this.assertOpen(),
			window: async () => (windowId === undefined ? this.boundWindowOption(targetPid) : { windowId }),
			check: (state, deadline) => this.runChecks(targetPid, state, request, deadline),
		});
	}

	private async runChecks(
		pid: number,
		state: AppState,
		request: VerifyRequest,
		deadline?: number,
	): Promise<Verification> {
		if (request.undecidable?.(state) === true) return { verified: false, checks: [] };
		const byId = new Map<number, AXTreeElement>();
		if (request.checks?.some((check) => check.target === undefined)) {
			for (const element of state.elements) byId.set(element.id, element);
		}
		const checks: VerificationCheck[] = [];
		for (const check of request.checks ?? []) {
			const { subject, element, described } = checkedElement(check, state.elements, byId);
			// A described element is found anew in this read, so its id there is part of the evidence.
			const found = (evidence: string): string =>
				described && element !== undefined ? `element ${element.id} ${evidence}` : evidence;
			const incomplete = element === undefined ? incompleteWindowTree(state) : undefined;
			if (check.exists === false) {
				checks.push({
					check: `${subject} is absent`,
					verified: element === undefined && incomplete === undefined,
					actual: element === undefined ? (incomplete ?? "absent") : found(describeElement(element)),
				});
				continue;
			}
			if (element === undefined) {
				checks.push({ check: `${subject} exists`, verified: false, actual: incomplete ?? "absent" });
				continue;
			}
			// AX null means the attribute was unavailable, not that it was read back as an empty string.
			if (check.value !== undefined) {
				checks.push({
					check: `${subject} value is ${JSON.stringify(check.value)}`,
					verified: element.value === check.value,
					actual: found(`value ${JSON.stringify(withoutSecret(element).value)}`),
				});
			}
			if (check.label !== undefined) {
				checks.push({
					check: `${subject} label is ${JSON.stringify(check.label)}`,
					verified: element.label === check.label,
					actual: found(`label ${JSON.stringify(withoutSecret(element).label)}`),
				});
			}
			if (check.value === undefined && check.label === undefined) {
				checks.push({ check: `${subject} exists`, verified: true, actual: found(describeElement(element)) });
			}
		}
		if (request.windowTitle !== undefined) {
			const check = `a window titled ${JSON.stringify(request.windowTitle)} is open`;
			if (deadline !== undefined && deadline - Date.now() <= 0) {
				// The budget is spent: keep the title the observation itself reported rather than starting a new query.
				checks.push({
					check,
					verified: state.windowTitle === request.windowTitle,
					actual:
						state.windowTitle === undefined
							? "window list not queried: deadline expired"
							: `observed window title ${JSON.stringify(state.windowTitle)}`,
				});
			} else if (state.windowTitle === request.windowTitle) {
				checks.push({ check, verified: true, actual: state.windowTitle });
			} else {
				const titles = (await this.windowsForPid(pid)).map((window) => window.title);
				if (state.windowTitle !== undefined && !titles.includes(state.windowTitle)) {
					titles.push(state.windowTitle);
				}
				checks.push({
					check,
					verified: titles.includes(request.windowTitle),
					actual: titles.length === 0 ? "window titles are unavailable" : titles.join(" | "),
				});
			}
		}
		if (checks.length === 0) {
			checks.push({ check: "verification condition", verified: false, actual: "provide checks or window_title" });
		}
		return { verified: checks.every((check) => check.verified), checks };
	}

	private async windowsForPid(pid: number): Promise<readonly TopLevelWindow[]> {
		if (this.windowProbe === undefined) {
			return [];
		}
		try {
			return (await this.windowProbe({ titlesFor: [pid] })).filter((window) => window.ownerPid === pid);
		} catch {
			return [];
		}
	}

	private async beginMutation(
		token: string,
		app: string,
		validate: Validation,
		screenPoints: boolean,
		appLevel = false,
		/** The observed element the action presses, when it names one: the drawn cursor heads for it at once. */
		aim?: number | StepTarget,
		restoreMinimized = false,
		allowMinimizedButton = false,
	): Promise<{
		readonly pid: number;
		readonly observation: InputObservation;
		readonly elements: ObservedElementIdentity | undefined;
		/** The token this consumed, for a caller whose action then sends nothing (see reinstate). */
		readonly token: LiveToken;
	}> {
		const stopped = this.userStopped();
		if (stopped !== undefined) {
			throw stopped;
		}
		let active: ReturnType<GuardedSession["consume"]>;
		try {
			active = this.consume(token);
		} catch (error: unknown) {
			if (error instanceof InputRefusal) {
				throw error;
			}
			throw new InputRefusal("stale-observation-token", error instanceof Error ? error.message : undefined);
		}
		const targetPid = await this.resolvePidForToken(app, active.observation.pid);
		if (targetPid !== active.observation.pid) {
			throw new InputRefusal("token-observation-mismatch", "requested app does not match the token observation");
		}
		try {
			validate(active.observation, active.elements);
		} catch (error: unknown) {
			if (error instanceof InputRefusal) {
				throw error;
			}
			if (error instanceof ToolFailure && error.delivery === "not_sent") {
				throw new InputRefusal(error.code, error.message, failurePayload(error).failure);
			}
			// A blocked URL is host policy a person must lift, not a stale observation to re-read.
			throw new InputRefusal(
				error instanceof UrlBlockedError ? "url-blocked" : "element-not-observed",
				error instanceof Error ? error.message : undefined,
			);
		}
		let minimizedPress: number | undefined;
		if (aim !== undefined && !active.deferred) {
			const id =
				typeof aim === "number"
					? aim
					: active.read && Date.now() - active.read.at <= FRESH_TOKEN_MILLISECONDS
						? matchElements(active.read.elements, aim.query)[aim.index]?.element.id
						: undefined;
			const target = id === undefined ? undefined : active.elements?.get(id);
			if (active.observation.minimized) {
				if (allowMinimizedButton && target?.role === "AXButton" && target.actions.includes(AX_PRESS_ACTION)) {
					minimizedPress = id;
				}
			} else this.aimAt(targetPid, active.observation, target?.frame);
		}
		const preflight = await timed("preflightInput", () =>
			this.computer.preflightInput(active.observation, {
				requireSameBounds: screenPoints,
				...(appLevel ? { appLevel } : {}),
				...(restoreMinimized ? { restoreMinimized } : {}),
				...(minimizedPress === undefined ? {} : { minimizedPress }),
			}),
		);
		if (!preflight.ok) {
			this.resolvedAppPids.delete(appKey(app));
			throw new InputRefusal(preflight.reason, preflight.detail, preflight.failure);
		}
		this.assertOpen();
		// A path an earlier action took while the person was away is that action's to report, not this one's.
		this.computer.takeUserAway?.(targetPid);
		return { pid: targetPid, observation: active.observation, elements: active.elements, token: active };
	}

	/**
	 * THE seam where a run_steps chain turns what a step names (a described target or an element id) into
	 * an element. Verified pace reads the UI first, every time. Fast pace tries the chain's one read first
	 * and reads again, for this step only, when the element is not in it (UI an earlier step created);
	 * the fresh read then becomes the chain's tree, because ids belong to the snapshot they came from.
	 * Anything that finds elements the plain read cannot (scrolling a list until the row exists, text
	 * recognition when no accessibility element matches) extends this function, not the chain loop.
	 */
	private async resolveStepTarget<T>(chain: ChainTree, find: ElementFinder<T>): Promise<TargetLookup<T>> {
		// Frames a scroll in this chain moved cannot be trusted to aim an action, so they force a fresh read.
		if (chain.elements !== undefined && !chain.framesStale) {
			const attempt = find(chain.elements);
			if ("found" in attempt) {
				return attempt;
			}
		}
		const baseline = await chain.read();
		chain.changed = chain.changed || baseline.changed;
		chain.framesStale = false;
		chain.idsRebased = false;
		chain.elements = chain.keep ? baseline.elements : undefined;
		return find(baseline.elements);
	}

	/**
	 * A step that names its target with `find`: look at what is shown (accessibility, then the window's pixels),
	 * scroll the area a page and look again, and stop at the first sighting. The stop switch, the cancel signal and
	 * the window guards are checked before every look, so a long search can be stopped between pages.
	 */
	private async searchByScrolling(
		chain: ChainTree,
		expected: { readonly pid: number; readonly observation: InputObservation },
		step: RunStep,
		target: StepTarget,
		find: StepFind,
		control: RunControl,
	): Promise<ScrollFindResult> {
		return await findByScrolling(
			{
				computer: this.computer,
				pid: expected.pid,
				observation: expected.observation,
				interrupted: async (scrolled) => {
					this.assertOpen();
					const stopped = this.userStopped();
					if (stopped !== undefined) {
						return { message: stopped.message, refused: stopped.reason };
					}
					if (control.signal?.aborted === true) {
						return { message: "cancelled by the client while looking for the target" };
					}
					if (!scrolled) {
						return undefined;
					}
					const blocked = await this.chainGuard(expected.pid, expected.observation, step);
					return blocked === undefined
						? undefined
						: {
								message: `the window guard refused the search (${blocked}); nothing further was dispatched`,
								refused: blocked,
							};
				},
			},
			chain,
			target.query,
			target.index,
			find,
		);
	}

	/**
	 * The check before every chain step after the first, in either pace: the window the chain was observed on is
	 * still the same window (and, for steps that aim at screen points, the same bounds), the app is still approved
	 * and running, and the observation was not replaced. A reason means refuse.
	 */
	/**
	 * Point the drawn cursor at a click target as soon as it is known; nothing is sent to the app. A target outside the
	 * observed viewport (a sheet wider than its window) is not aimed at: the route that presses it decides whether it
	 * needs a point at all.
	 */
	private aimAt(pid: number, observation: InputObservation, frame: Rect | undefined): void {
		if (observation.minimized || frame === undefined || !(frame.width > 0 && frame.height > 0)) {
			return;
		}
		const centre = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
		const { width, height } = observation.screenshotViewport;
		if (!(centre.x >= 0 && centre.y >= 0 && centre.x < width && centre.y < height)) {
			return;
		}
		this.showReadingRegion(pid, observation, frame);
		this.computer.aimPointer?.(pid, observedPointToScreen(observation, centre));
	}

	/** Outline an observed frame (screenshot pixels of `observation`) as the part of the window the agent reads. */
	private showReadingRegion(pid: number, observation: InputObservation | undefined, frame: Rect | undefined): void {
		if (this.computer.showReadingRegion === undefined || observation === undefined || frame === undefined) return;
		const region = observedRectToScreen(observation, frame);
		if (region !== undefined) this.computer.showReadingRegion(pid, region);
	}

	private async chainGuard(
		pid: number,
		observed: InputObservation,
		step: RunStep,
		options: { readonly preflight?: boolean } = {},
	): Promise<string | undefined> {
		const pointer = POINTER_STEP_TYPES.has(step.type);
		const current = this.computer.getInputObservation(pid);
		if (current === undefined) {
			return "observation-replaced";
		}
		if (current !== observed) {
			if (
				current.pid !== observed.pid ||
				current.bundleId !== observed.bundleId ||
				current.windowId !== observed.windowId
			) {
				return "window-changed";
			}
			if (pointer && !sameInputContext(observed, current)) {
				return "window-bounds-changed";
			}
		}
		if (options.preflight === false) {
			return undefined;
		}
		const result = await timed("chainGuard", () =>
			this.computer.preflightInput(current, {
				requireSameBounds: pointer,
				...(APP_LEVEL_STEP_TYPES.has(step.type) ? { appLevel: true } : {}),
			}),
		);
		return result.ok ? undefined : result.reason;
	}

	/**
	 * Why input must not go out now: the user's stop switch, or the client cancelling the request. Read right before
	 * every dispatch and, through the dispatch's input scope, before every event of one that is not a release.
	 */
	private inputHalt(signal: AbortSignal | undefined): InputRefusal | undefined {
		return (
			this.userStopped() ??
			(signal?.aborted === true
				? new InputRefusal("cancelled", "cancelled by the client before this step ran")
				: undefined)
		);
	}

	/**
	 * Send one validated action's input in an input scope naming the app and the observed window. Every event the
	 * driver posts for it is addressed from that scope, never from state another app's dispatch running meanwhile
	 * could change, and stops at the next event once {@link inputHalt} says so.
	 */
	private async inInputScope<T>(
		pid: number,
		observation: InputObservation,
		signal: AbortSignal | undefined,
		send: () => Promise<T>,
	): Promise<T> {
		return await this.inInputTurn(pid, signal === undefined ? {} : { signal }, () =>
			runInInputScope(
				{ target: { pid, windowId: observation.windowId }, interruption: () => this.inputHalt(signal)?.message },
				async () => {
					const halt = this.inputHalt(signal);
					if (halt) throw new InputInterrupted(halt.message);
					return await send();
				},
			),
		);
	}

	/**
	 * Run `work` as one input turn on app `pid` (see InputTurnKeeper): no other agent's input, from this server or from
	 * another opencua process, reaches the app meanwhile. An action inside a batch joins the batch's turn, and a call a
	 * script made runs in the turn the script keeps (`control.turns`). A computer that takes no turns just runs it.
	 */
	private async inInputTurn<T>(pid: number, control: RunControl, work: () => Promise<T>): Promise<T> {
		if (control.turns === undefined && hasCursorLanes(pid)) {
			return await this.inLaneTurn(pid, work, control.signal);
		}
		const turns = control.turns ?? this.computer.keepInputTurns?.();
		if (turns === undefined) {
			return await work();
		}
		try {
			return await turns.turn(pid, work, control.signal);
		} finally {
			if (control.turns === undefined) {
				await turns.release();
			}
		}
	}

	/**
	 * The turn on app `pid` shared by this session's callers in its different windows, so their work overlaps. One that
	 * has been held for LANE_TURN_MILLISECONDS takes no more of them: the next queues behind the agents already waiting.
	 */
	private async inLaneTurn<T>(pid: number, work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
		const turns = this.computer.keepInputTurns?.();
		if (turns === undefined) return await work();
		let shared = this.laneTurns.get(pid);
		if (shared === undefined || performance.now() - shared.since > LANE_TURN_MILLISECONDS) {
			shared = { turns, since: performance.now(), users: 0 };
			this.laneTurns.set(pid, shared);
		}
		shared.users += 1;
		try {
			return await shared.turns.turn(pid, work, signal);
		} finally {
			shared.users -= 1;
			if (shared.users === 0) {
				if (this.laneTurns.get(pid) === shared) this.laneTurns.delete(pid);
				await shared.turns.release();
			}
		}
	}

	/**
	 * The answer for input a stop or a cancel cut short: part of it may have gone out, so the app is in an unknown
	 * state and is observed again before anything else; undefined for any other error.
	 */
	private interruptedResult(pid: number, error: unknown, partial?: Record<string, unknown>): ToolResult | undefined {
		if (!(error instanceof InputInterrupted)) {
			return undefined;
		}
		this.clearTokenFor(pid);
		const halt = this.userStopped();
		return {
			...postActionErrorResult(error, {
				...partial,
				refused: halt?.reason ?? "interrupted",
				...(error.failure ? { failure: error.failure } : {}),
				...(error.delivery === "unknown" ? { actionDispatched: undefined } : {}),
			}),
			isError: true,
		};
	}

	/**
	 * Synchronizes pause/takeover/handback state from both stopSwitch and controlState.
	 * Any transition into or out of a pause/takeover invalidates every live observation token and
	 * reusable read so pre-handoff context can never drive input after control returns.
	 */
	private syncControlEpoch(): { readonly stopped: boolean } {
		const status = this.stopSwitch?.status();
		const stopped = status?.stopped === true;
		const stopStamp = stopped ? status.stoppedAt : undefined;
		const control = this.controlState?.read();
		const controlStamp = control === undefined ? undefined : `${control.mode}@${control.updatedAt}`;

		const stopTransitioned = stopStamp !== this.lastStopStamp;
		const controlTransitioned =
			controlStamp !== undefined && this.lastControlStamp !== undefined && controlStamp !== this.lastControlStamp;

		if (stopTransitioned || controlTransitioned) {
			this.invalidateForControlHandoff();
		}
		this.lastStopStamp = stopStamp;
		if (controlStamp !== undefined) {
			this.lastControlStamp = controlStamp;
		}
		return { stopped };
	}

	private invalidateForControlHandoff(): void {
		for (const [token, live] of this.tokens) {
			if (!this.preHandoffWindows.has(live.key)) {
				this.preHandoffWindows.set(live.key, {
					pid: live.observation.pid,
					windowId: live.observation.windowId,
					windowTitle: live.read?.state.windowTitle,
					bundleId: live.observation.bundleId,
				});
			}
			this.handoffInvalidatedTokens.add(token);
			if (this.handoffInvalidatedTokens.size > MAX_REMEMBERED_TOKENS) {
				for (const oldest of this.handoffInvalidatedTokens) {
					this.handoffInvalidatedTokens.delete(oldest);
					break;
				}
			}
		}
		this.tokens.clear();
		this.tokenByPid.clear();
		this.reusableReads.clear();
		this.boundWindows.clear();
	}

	private takeHandoffChange(
		pid: number,
		state: OutcomeState,
		observedWindowId?: number,
	):
		| {
				readonly reasons: readonly string[];
				readonly previous_window_id: number;
				readonly previous_window_title?: string;
				readonly current_window_id?: number;
				readonly current_window_title?: string;
				readonly advice: string;
		  }
		| undefined {
		const key = this.laneKey(pid);
		const prior = this.preHandoffWindows.get(key);
		if (prior === undefined) return undefined;
		this.preHandoffWindows.delete(key);
		const currentWindowId = state.windowId ?? observedWindowId;
		const reasons: string[] = [];
		if (prior.windowId > 0 && (state.windowless === true || currentWindowId === undefined || currentWindowId <= 0)) {
			reasons.push("window_closed");
		} else if (prior.windowId > 0 && currentWindowId !== undefined && currentWindowId !== prior.windowId) {
			reasons.push("window_changed");
		}
		if (
			prior.windowTitle !== undefined &&
			state.windowTitle !== undefined &&
			state.windowTitle !== prior.windowTitle
		) {
			reasons.push("title_changed");
		}
		if (
			state.focusedDialog !== undefined ||
			state.followed_window !== undefined ||
			(state.overlays?.some((overlay) => /sheet|dialog/i.test(overlay.role ?? "")) ?? false)
		) {
			reasons.push("sheet_appeared");
		}
		if ((state.systemPrompts?.length ?? 0) > 0) {
			reasons.push("system_prompt_appeared");
		}
		if (reasons.length === 0) return undefined;
		return {
			reasons,
			previous_window_id: prior.windowId,
			...(prior.windowTitle === undefined ? {} : { previous_window_title: prior.windowTitle }),
			...(currentWindowId === undefined ? {} : { current_window_id: currentWindowId }),
			...(state.windowTitle === undefined ? {} : { current_window_title: state.windowTitle }),
			advice:
				"The target window, document, or sheet changed during user control; stop and confirm with the user before acting.",
		};
	}

	/** The refusal to raise while the user's stop switch is on, or nothing while computer use is allowed. */
	private userStopped(): InputRefusal | undefined {
		this.syncControlEpoch();
		const status = this.stopSwitch?.status();
		return status?.stopped === true ? new InputRefusal("user-stopped", describeUserStop(status)) : undefined;
	}

	private refusalFrom(error: unknown): ToolResult | undefined {
		return error instanceof InputRefusal ? refusalResult(error.reason, error.message, error.failure) : undefined;
	}

	private async readOutcome(
		targetPid: number,
		expected: InputObservation,
		options: MutationOptions,
		observedElements?: ObservedElementIdentity,
		beforeAction?: readonly number[],
		verifiedRead?: AppState,
	): Promise<{
		readonly state: OutcomeState;
		/** The whole tree the outcome read walked, also where the answer itself is only a diff. */
		readonly elements: readonly AXTreeElement[];
		readonly contextUnchanged: boolean;
		readonly nextToken: string | undefined;
		readonly timing?: Readonly<Record<string, number>>;
		readonly setValue?: {
			readonly element_index: number;
			readonly requested_value: string;
			readonly observed_value: string | null;
			readonly verified: boolean;
			/** The field holds the value, but it takes effect only once confirmed (Finder renames on Return). */
			readonly commit_needed?: true;
			/** How the value takes effect, for a field whose own confirmation does not reach it in the background. */
			readonly commit_hint?: string;
			/** The write made the field the one being edited: the text is in the field and its app has yet to take it. */
			readonly pending_edit?: true;
		};
	}> {
		this.assertOpen();
		// A retained read asks for the whole tree and answers with the same diff-only state the walk would
		// have produced on its own.
		const retain =
			(options.retainTree === true ||
				options.valueCheck !== undefined ||
				options.appLevel === true ||
				options.definiteNoChange === true) &&
			options.fullState !== true;
		// A bound window is the one the observation named. The pre-action listing already validated
		// it and dropped it when closed, so the outcome read needs no second inventory probe. Unbound, the outcome is
		// still the observed window's while it was open before the action: the app's focus may have moved to a window the
		// action did not open (another agent's), and a window the action did open is named in new_windows or followed.
		const windowId =
			this.boundWindows.get(targetPid) ??
			(beforeAction?.includes(expected.windowId) === true ? expected.windowId : undefined);
		const startedAt = timingEnabled() ? performance.now() : undefined;
		// An app-level observation (bound to no window) is answered at app level again: the app's focused window may be the
		// person's or another agent's, and a window the action opened is named in new_windows or followed. So is the read
		// once the bound window closed and no window of this session's is left to follow.
		const readAppLevel = (): Promise<AppState> =>
			timed("readOutcome.getAppState", () =>
				this.computer.getAppState(targetPid, { ...STRICT_STATE_OPTIONS, includeScreenshot: false, appOnly: true }),
			);
		const readWindow = (id: number | undefined, whole: boolean): Promise<AppState> =>
			timed("readOutcome.getAppState", () =>
				this.computer.getAppState(targetPid, {
					...(whole || options.fullState === true || retain
						? STRICT_STATE_OPTIONS
						: { ...STRICT_DIFF_STATE_OPTIONS, maxElements: FAST_OUTCOME_MAX_ELEMENTS }),
					includeScreenshot: options.includeScreenshot === true,
					...(id === undefined ? {} : { windowId: id }),
					...(id === undefined && expected.windowless === true ? { appOnly: true } : {}),
				}),
			);
		let read: AppState | undefined;
		let readError: unknown;
		try {
			// Preserve the diff and the token of the very read that proved the action, including transient changes.
			read =
				verifiedRead !== undefined && (windowId === undefined || verifiedRead.windowId === windowId)
					? verifiedRead
					: await readWindow(windowId, false);
		} catch (error: unknown) {
			readError = error;
		}
		// The action closed the observed window (a Save sheet answered, a document closed) or opened a dialog of it: the
		// read follows to where the work goes on and names that window, instead of pausing on a window that is gone.
		// Accessibility lets go of a closed window before the WindowServer's listing does: the read then finds nothing of it,
		// or is refused as not-in-ax.
		const released =
			read === undefined
				? readError instanceof ToolFailure && readError.code === "WINDOW_NOT_ACCESSIBLE"
				: !read.axAvailable;
		let follow =
			read === undefined || !read.axAvailable || (read.windowId !== undefined && read.windowId !== expected.windowId)
				? await this.followClosedWindow(
						targetPid,
						expected.windowId,
						(id) => readWindow(id, true),
						readAppLevel,
						released,
						beforeAction,
						options.dismissesDialog !== true,
					)
				: undefined;
		// A window still listed open that accessibility did not expose for this one read (a Save sheet laying itself out
		// again after its name was written) is read once more, then through the window it is attached to: what the action
		// did is read back there instead of being reported as a read that failed.
		if (read === undefined && follow === undefined && released && windowId !== undefined) {
			const owner = this.dialogOwners.get(windowId);
			read =
				(await readWindow(windowId, true).catch(() => undefined)) ??
				(owner === undefined ? undefined : await readWindow(owner, true).catch(() => undefined));
		}
		if (follow === undefined && read !== undefined) {
			follow = await this.followDialog(
				targetPid,
				read,
				expected.windowless === true ? undefined : expected.windowId,
				(id) => beforeAction !== undefined && !beforeAction.includes(id),
				(id) => readWindow(id, true),
				true,
			);
		}
		const outcome = follow?.state ?? read;
		if (outcome === undefined) {
			throw readError;
		}
		const moved = follow?.moved === true;
		const state: OutcomeState = {
			...((retain || (outcome === verifiedRead && !options.fullState)) &&
			!moved &&
			outcome.axChangeSummary !== undefined &&
			outcome.treeSkipped !== true
				? { ...outcome, elements: [], treeOmitted: true }
				: outcome),
			...(follow?.followed === undefined ? {} : { followed_window: follow.followed }),
			...(follow?.closed === undefined ? {} : { bound_window_closed: follow.closed }),
			...(await this.raisedOverUser(targetPid, beforeAction)),
			...(this.computer.takeUserAway?.(targetPid) === true ? { user_away: true as const } : {}),
		};
		this.assertOpen();
		const current = this.computer.getInputObservation(targetPid);
		// Background delivery acts on a window that is deliberately not frontmost, so requiring focus
		// here withheld the next token after every background action and cost a full re-observation.
		// A post-action read that produced a comparable tree is itself a fresh observation, so it earns
		// a token whether or not the tree changed; only an unavailable tree still pauses.
		const focusSatisfied = state.frontmost || this.computer.delivery === "background";
		const contextUnchanged =
			!moved &&
			current !== undefined &&
			focusSatisfied &&
			observationMatchesState(current, state) &&
			sameInputContext(expected, current);
		// A followed window was read whole: that read is a fresh observation of it and earns its token. So is a read that
		// cannot be compared with the observation but answers with the whole window (a value write reads it whole): the
		// reply shows every id the token covers.
		const wholeWindowShown =
			contextUnchanged && state.treeOmitted !== true && state.treeSkipped !== true && state.elements.length > 0;
		const nextToken = moved
			? focusSatisfied
				? this.issueForObservation(current, outcome)
				: undefined
			: contextUnchanged && state.axChangeSummary !== undefined
				? this.issue(current, undefined)
				: wholeWindowShown
					? this.issueForObservation(current, outcome)
					: undefined;
		if (nextToken !== undefined) {
			this.rememberRead(targetPid, current, outcome);
		}
		const check = options.valueCheck;
		const identity = check === undefined ? undefined : observedElements?.get(check.elementIndex);
		const element =
			check === undefined ? undefined : relocatedElement(outcome.elements, check.elementIndex, identity);
		const infoName = element !== undefined && isFinderInfoNameField(outcome, element, identity?.value ?? null);
		const commitNeeded =
			element !== undefined &&
			(isFinderNameField(outcome, element) || isFinderRenameEditor(outcome, element) || infoName);
		return {
			state,
			elements: outcome.elements,
			contextUnchanged,
			nextToken,
			...(startedAt === undefined ? {} : { timing: { capture: Math.round(performance.now() - startedAt) } }),
			...(check === undefined
				? {}
				: {
						setValue: {
							element_index: check.elementIndex,
							requested_value: check.value,
							observed_value: element === undefined ? null : withoutSecret(element).value,
							verified:
								contextUnchanged &&
								element !== undefined &&
								!commitNeeded &&
								(identity === undefined || sameElementIdentity(identity, element)) &&
								readsBackAs(element, check.value),
							...(commitNeeded ? { commit_needed: true as const } : {}),
							...(infoName ? { commit_hint: INFO_NAME_COMMIT_HINT } : {}),
							...(!commitNeeded && this.computer.takeBegunEdit?.(targetPid) === check.elementIndex
								? { pending_edit: true as const, commit_hint: PENDING_EDIT_HINT }
								: {}),
						},
					}),
		};
	}

	/** Turn a fresh state into the next token/context answer without another read. */
	private outcomeFromState(
		targetPid: number,
		expected: InputObservation,
		state: AppState,
		timing?: Readonly<Record<string, number>>,
	): {
		readonly state: AppState;
		readonly elements: readonly AXTreeElement[];
		readonly contextUnchanged: boolean;
		readonly nextToken: string | undefined;
		readonly timing?: Readonly<Record<string, number>>;
	} {
		this.assertOpen();
		const current = this.computer.getInputObservation(targetPid);
		const focusSatisfied = state.frontmost || this.computer.delivery === "background";
		const contextUnchanged =
			current !== undefined &&
			focusSatisfied &&
			observationMatchesState(current, state) &&
			sameInputContext(expected, current);
		const nextToken =
			contextUnchanged && state.axChangeSummary !== undefined ? this.issue(current, undefined) : undefined;
		if (nextToken !== undefined) {
			this.rememberRead(targetPid, current, state);
		}
		return {
			state,
			elements: state.elements,
			contextUnchanged,
			nextToken,
			...(timing === undefined ? {} : { timing }),
		};
	}

	private async readFieldBaseline(
		targetPid: number,
		probeValueSettable = false,
	): Promise<{
		readonly elements: ReadonlyMap<number, AXTreeElement>;
		readonly changed: boolean;
		readonly partial?: PartialRead;
	}> {
		this.assertOpen();
		const bound = await this.boundWindowOption(targetPid);
		const state = await timed("readFieldBaseline.getAppState", () =>
			this.computer.getAppState(targetPid, {
				...FIELD_VERIFY_STATE_OPTIONS,
				...bound,
				...(probeValueSettable ? { probeValueSettable: true } : {}),
			}),
		);
		this.assertOpen();
		const cut = partialRead(state);
		const elements = new Map(state.elements.map((element) => [element.id, element] as const));
		if (incompleteWindowTree(state) === undefined) {
			WHOLE_TREES.add(elements);
		}
		return {
			elements,
			changed: hasAxChange(state),
			...(cut === undefined ? {} : { partial: cut }),
		};
	}

	/**
	 * The ids of the windows open before an action. A window closed and ordered out lingers in background delivery's
	 * listing on no Space, and AppKit shows a reused sheet or panel (Go to Folder) again under that same id: counting the
	 * lingering id as open made its next opening read as no opening at all.
	 */
	private async captureWindowBaseline(targetPid?: number): Promise<readonly number[] | undefined> {
		if (this.windowProbe === undefined) {
			return undefined;
		}
		const probe = this.windowProbe;
		try {
			const listed = await timed("windowProbe.before", () =>
				probe({
					withSpaces: true,
					withHidden: false,
					...(targetPid === undefined ? {} : { about: { pid: targetPid } }),
				}),
			);
			const open = windowsOnSpaces(listed);
			const baseline = open.map((window) => window.id);
			this.baselineWindows.set(baseline, open);
			// Background delivery's listing holds every window on every Space, so a held window missing from it has closed.
			if (baseline.length > 0 && this.computer.delivery === "background") {
				this.claims?.forgetClosed(baseline);
			}
			const stack = this.stackBeforeAction();
			if (stack !== undefined) {
				this.baselineStacks.set(baseline, stack);
			}
			return baseline;
		} catch {
			return undefined;
		}
	}

	/** The screen as it is before a background action: what raised_over_user compares the screen after it with. */
	private stackBeforeAction(): ScreenStack | undefined {
		return this.computer.delivery === "background" ? this.computer.screenStack?.() : undefined;
	}

	/**
	 * The windows a background action on app `targetPid` left over what the person could see of their own windows (see
	 * raisedOverPerson): background delivery raises nothing, so such a window was ordered there by the app itself (a
	 * document it opened, the next window it brought forward on a close), and the reply names it. `opened` names the
	 * windows the action opened, whichever app owns them (documents handed to another app are that app's).
	 */
	private async raisedOverUser(
		targetPid: number,
		baseline: readonly number[] | undefined,
		opened: readonly WindowEvent[] = [],
	): Promise<RaiseReport> {
		return await this.raisedSince(
			baseline === undefined ? undefined : this.baselineStacks.get(baseline),
			new Set([targetPid, ...opened.map((window) => window.ownerPid)]),
		);
	}

	/**
	 * The windows of the `driven` apps left over the person's since the screen was read as `before`. The screen is read
	 * from its final order: when the apps' windows differ from `before` (one opened, closed, moved or was ordered), it is
	 * read again until two reads in a row agree, bounded by RAISE_SETTLE_MILLISECONDS, since a document reaches the
	 * screen, and is ordered, a moment after the action answered. Nothing waits when none of their windows moved.
	 * With a window named goes whether the person was at the Mac (user_away), where that can be read: a window over
	 * their work is a disturbance with them there and none with nobody at the Mac, and the reply says which.
	 */
	private async raisedSince(before: ScreenStack | undefined, driven: ReadonlySet<number>): Promise<RaiseReport> {
		let after = before === undefined ? undefined : this.computer.screenStack?.();
		if (before === undefined || after === undefined) {
			return {};
		}
		if (!appWindowsSettled(before, after, driven)) {
			const deadline = Date.now() + RAISE_SETTLE_MILLISECONDS;
			while (Date.now() < deadline) {
				await delayMilliseconds(RAISE_SETTLE_POLL_MILLISECONDS);
				const next = this.computer.screenStack?.();
				if (next === undefined) {
					break;
				}
				const settled = appWindowsSettled(after, next, driven);
				after = next;
				if (settled) {
					break;
				}
			}
		}
		const raised = raisedOverPerson(before, after, driven);
		if (raised.length === 0) {
			return {};
		}
		// The WindowServer withholds titles from a process without Screen Recording; the app names its own windows.
		const untitled = [...new Set(raised.filter((window) => window.title === "").map((window) => window.pid))];
		const titles =
			untitled.length > 0 && this.windowProbe !== undefined
				? new Map(
						(await this.windowProbe({ titlesFor: untitled }).catch(() => [])).map(
							(window) => [window.id, window.title] as const,
						),
					)
				: undefined;
		const presence = this.spaces?.presence();
		return {
			raised_over_user: raised.map((window) => ({
				window_id: window.id,
				title: window.title || (titles?.get(window.id) ?? ""),
				app: window.app,
				over: window.over,
			})),
			...(presence === undefined ? {} : { user_away: !presence.present }),
		};
	}

	/**
	 * The windows of app `targetPid` that were open at `baseline` and are gone from the listing read after the action
	 * (describeWindowSideEffects' own, so no further listing is read): a sheet the action answered (Go to Folder closing
	 * on Return or Escape leaves the tree of the window under it as it was), a document it closed. A window closing is
	 * evidence the action took effect, as one opening is. Helper strips (tooltips) are left out.
	 */
	private closedWindowsSince(
		baseline: readonly number[] | undefined,
		targetPid: number,
	): readonly { readonly window_id: number; readonly title: string }[] {
		const before = baseline === undefined ? undefined : this.baselineWindows.get(baseline);
		const after = baseline === undefined ? undefined : this.listingsAfter.get(baseline);
		const appIsHidden = after?.some((window) => window.ownerPid === targetPid && window.hidden === true);
		if (before === undefined || after === undefined || appIsHidden === true) {
			return [];
		}
		// As in openWindowIds: once the listing places windows on Spaces, one on none is a window AppKit has just closed,
		// still listed ordered out for a moment (Finder's File > Close read as nothing happening while it lingered).
		const open = new Set(windowsOnSpaces(after).map((window) => window.id));
		const others = this.windowsOfOtherLanes(targetPid, this.laneKey(targetPid), after);
		return before
			.filter(
				(window) =>
					window.ownerPid === targetPid &&
					!open.has(window.id) &&
					!others.has(window.id) &&
					window.bounds.width >= MIN_NEW_WINDOW_EDGE &&
					window.bounds.height >= MIN_NEW_WINDOW_EDGE,
			)
			.map((window) => ({ window_id: window.id, title: window.title }));
	}

	/**
	 * Whether the app's focused dialog is one of the windows the action opened (`opened`), read cheaply: no tree, no
	 * image, never the input observation. The read is app-level for an app-level observation, like its outcome.
	 */
	private async focusedDialogAmong(
		pid: number,
		observation: InputObservation,
		opened: readonly WindowEvent[],
	): Promise<boolean> {
		if (opened.length === 0) {
			return false;
		}
		const probe = await this.computer.getAppState(pid, {
			includeAccessibilityTree: false,
			includeScreenshot: false,
			settleMs: 0,
			probe: true,
			...(observation.windowless === true ? { appOnly: true } : await this.boundWindowOption(pid)),
		});
		const dialog = probe.focusedDialog;
		return dialog !== undefined && opened.some((window) => window.id === dialog.windowId);
	}

	/** Whether the read after an input shows no sign of it: no change in the tree, no window opened, closed or followed. */
	private showsNothing(state: OutcomeState, windowEvents: readonly WindowEvent[]): boolean {
		return (
			windowEvents.length === 0 &&
			state.followed_window === undefined &&
			state.bound_window_closed === undefined &&
			state.axAvailable &&
			!hasAxChange(state)
		);
	}

	/**
	 * Wait, until `deadline`, for any new window of `pid` since `baseline`, however small: Finder's name editor is a
	 * strip of a window that opens a moment after File > New Folder returned, once the folder exists. Resolves at once
	 * when the listing cannot be read.
	 */
	private async awaitHelperWindow(
		baseline: readonly number[] | undefined,
		pid: number,
		deadline: number,
	): Promise<void> {
		if (baseline === undefined || this.windowProbe === undefined) {
			return;
		}
		const newestKnown = Math.max(0, ...baseline);
		try {
			while (Date.now() < deadline) {
				const listed = await this.windowProbe({});
				if (listed.some((window) => window.ownerPid === pid && window.id > newestKnown)) {
					return;
				}
				await delayMilliseconds(CLOSING_WINDOW_POLL_MILLISECONDS);
			}
		} catch {
			// The listing could not be read: the outcome read decides on its own.
		}
	}

	/**
	 * The first window `pid` (or the app `opensIn` names) opened since `baseline`, polled until `deadline`; undefined when
	 * none came or none can be listed.
	 */
	private async awaitOpenedWindow(
		baseline: readonly number[] | undefined,
		pid: number,
		deadline: number,
		opensIn?: string,
	): Promise<WindowEvent | undefined> {
		if (baseline === undefined) {
			return undefined;
		}
		while (true) {
			const [opened] = await this.describeWindowSideEffects(baseline, pid, opensIn);
			if (opened !== undefined || Date.now() >= deadline) {
				return opened;
			}
			await delayMilliseconds(Math.min(TARGET_POLL_INTERVAL_MILLISECONDS, Math.max(1, deadline - Date.now())));
		}
	}

	private async describeWindowSideEffects(
		baseline: readonly number[] | undefined,
		targetPid: number,
		opensIn?: string,
	): Promise<readonly WindowEvent[]> {
		if (baseline === undefined || this.windowProbe === undefined) {
			return [];
		}
		try {
			const known = new Set(baseline);
			const newestKnown = Math.max(0, ...baseline);
			const probe = this.windowProbe;
			const listed = await timed("windowProbe.after", () =>
				probe({ withSpaces: true, about: { pid: targetPid, afterId: newestKnown } }),
			);
			this.listingsAfter.set(baseline, listed);
			const placed = listed.some((window) => window.space !== undefined);
			const lane = this.laneKey(targetPid);
			const taken = this.windowsOfOtherLanes(targetPid, lane, listed);
			// A window this call made has an id above every window listed before it (WindowServer ids only grow), is placed on
			// a Space (a window on none is one AppKit has just closed) by an app that is not hidden, and is no helper strip: an
			// older window that just became listed, shown or focused (another agent's) is not new. A window macOS put on a
			// Space not shown now (where the app's other windows live) is new all the same, and is said to be there. A window a
			// service process draws for the app (a share sheet's) is the app's too, and so is one the app `opensIn` names opens
			// for the documents the action handed it.
			let opened = listed.filter(
				(window) =>
					!known.has(window.id) &&
					window.id > newestKnown &&
					(window.ownerPid === targetPid ||
						this.computer.serviceClientPid?.(window.ownerPid) === targetPid ||
						(opensIn !== undefined && window.ownerName === opensIn)) &&
					!taken.has(window.id) &&
					window.hidden !== true &&
					(!placed || window.space !== undefined) &&
					window.bounds.width >= MIN_NEW_WINDOW_EDGE &&
					window.bounds.height >= MIN_NEW_WINDOW_EDGE,
			);
			// A sheet that opened on a window other than the bound one, or on none of its sheets, is not this call's: another
			// session's panel took Go to Folder meanwhile (its own input, or keys the app routed there).
			const bound = this.boundWindows.get(targetPid);
			const owners = bound === undefined || opened.length === 0 ? undefined : this.computer.sheetOwners?.(targetPid);
			if (bound !== undefined && owners !== undefined) {
				opened = opened.filter((window) => !owners.has(window.id) || attachedThrough(owners, window.id, bound));
			}
			// Two lanes of the app acting at once (two agents each running File > New) both see both new windows; neither
			// can tell which is its own, so each claims one, oldest first, and never one the other already claimed.
			if (opened.length > 1 && this.otherLaneRunning(targetPid, lane)) {
				opened = [...opened].sort((left, right) => left.id - right.id).slice(0, 1);
			}
			// The opener is recorded for every other opencua process here: a window another session already holds (one it
			// opened that only now reached this listing) is not this call's.
			opened = opened.filter((window) => this.claimOwn(window.ownerPid, window.id, "opened"));
			for (const window of opened) this.windowClaims.set(window.id, lane);
			const untitled = [...new Set(opened.filter((window) => window.title === "").map((window) => window.ownerPid))];
			if (untitled.length > 0) {
				// Titles the WindowServer withholds come from the apps that opened the windows.
				const titles = new Map(
					(await probe({ titlesFor: untitled })).map((window) => [window.id, window.title] as const),
				);
				opened = opened.map((window) =>
					window.title === "" ? { ...window, title: titles.get(window.id) ?? "" } : window,
				);
			}
			const actedIn = bound ?? this.computer.getInputObservation(targetPid)?.windowId;
			return opened.map((window) => {
				const owner =
					actedIn !== undefined &&
					actedIn > 0 &&
					window.ownerPid === targetPid &&
					window.title === "" &&
					this.computer.accessibilityWindow?.(targetPid, window.id) === false
						? actedIn
						: undefined;
				if (owner !== undefined) {
					this.helperOwners.set(window.id, owner);
				}
				if (actedIn !== undefined && actedIn > 0 && actedIn !== window.id && window.ownerPid === targetPid) {
					this.openers.set(window.id, actedIn);
				}
				return {
					id: window.id,
					ownerPid: window.ownerPid,
					ownerName: window.ownerName,
					title: window.title,
					...(window.space?.current === false ? { space: "other" as const } : {}),
					...(owner === undefined ? {} : { ownerWindowId: owner }),
				};
			});
		} catch {
			return [];
		}
	}

	/**
	 * Answer a read that names a popover's or a menu's window id through the window it belongs to (see helperOwners),
	 * saying so; undefined for any other window, which is read as named.
	 */
	private async throughOwner(
		windowId: number | undefined,
		read: (ownerWindowId: number) => Promise<ToolResult>,
	): Promise<ToolResult | undefined> {
		const owner = windowId === undefined ? undefined : this.helperOwners.get(windowId);
		if (windowId === undefined || owner === undefined) {
			return undefined;
		}
		return withAnswerFields(await read(owner), {
			read_through_owner: { requested_window_id: windowId, owner_window_id: owner },
		});
	}

	/**
	 * The windows of app `pid` another lane holds: observed or bound by another cursor, or already claimed as another
	 * lane's new window. An app with one lane runs its calls one at a time, so no other lane holds any. Claims of
	 * windows no longer listed are let go.
	 */
	private windowsOfOtherLanes(pid: number, lane: LaneKey, listed: readonly TopLevelWindow[]): ReadonlySet<number> {
		const open = new Set(listed.map((window) => window.id));
		for (const windowId of this.windowClaims.keys()) {
			if (!open.has(windowId)) this.windowClaims.delete(windowId);
		}
		if (!hasCursorLanes(pid)) return new Set();
		const taken = new Set<number>(this.boundWindows.othersFor(pid));
		for (const live of this.tokens.values()) {
			if (live.key !== lane && live.observation.pid === pid) taken.add(live.observation.windowId);
		}
		for (const [windowId, owner] of this.windowClaims) {
			if (owner !== lane) taken.add(windowId);
		}
		return taken;
	}

	private otherLaneRunning(pid: number, lane: LaneKey): boolean {
		return [...this.runningLanes].some(([running, runningPid]) => runningPid === pid && running !== lane);
	}

	/**
	 * Watch for the windows a call outside the guarded actions (a script) opens: call this before it runs, then the
	 * answer with the apps it addressed, for their windows that appeared meanwhile, attributed as an action's are.
	 */
	async watchNewWindows(): Promise<(apps: readonly string[]) => Promise<readonly WindowEvent[]>> {
		const baseline = await this.captureWindowBaseline();
		return async (apps) => {
			const opened: WindowEvent[] = [];
			for (const app of new Set(apps)) {
				// An app the script names that is not running (or not an app at all) opened no window.
				const pid = await this.resolvePid(app).catch(() => undefined);
				if (pid !== undefined) opened.push(...(await this.describeWindowSideEffects(baseline, pid)));
			}
			return opened;
		};
	}

	private issue(
		observation: InputObservation,
		elements: ObservedElementIdentity | undefined,
		deferred = false,
		/** The whole read the token is for, kept without its image (see LiveToken.read). */
		read?: AppState,
	): string {
		this.syncControlEpoch();
		const token = randomUUID();
		const key = this.laneKey(observation.pid);
		const previous = this.tokenByPid.get(key);
		if (previous !== undefined) {
			this.tokens.delete(previous);
		}
		this.tokens.set(token, {
			token,
			key,
			observation,
			elements,
			deferred,
			...(read === undefined
				? {}
				: { read: { state: { ...read, screenshotBase64: "" }, elements: read.elements, at: Date.now() } }),
		});
		this.tokenByPid.set(key, token);
		this.issuedTokens.add(token);
		if (this.issuedTokens.size > MAX_REMEMBERED_TOKENS) {
			for (const oldest of this.issuedTokens) {
				this.issuedTokens.delete(oldest);
				break;
			}
		}
		return token;
	}

	/** A pre-action listing is also the bound-window liveness check; no extra probe is needed. */
	private forgetClosedBoundWindow(pid: number, openWindowIds: readonly number[] | undefined): void {
		const windowId = this.boundWindows.get(pid);
		if (windowId !== undefined && openWindowIds !== undefined) {
			this.releaseClosedWindow(pid, windowId, openWindowIds);
		}
	}

	/**
	 * Let go of `windowId` once it has closed: reads go on in the nearest window it came from that is open (the document
	 * a sheet or dialog was opened from, the window whose control opened a pop-up: see cameFrom), else in the app's
	 * focused window. Returns where they go, or undefined while `windowId` is still open.
	 */
	private releaseClosedWindow(
		pid: number,
		windowId: number,
		openWindowIds: readonly number[],
	): { readonly windowId?: number } | undefined {
		if (openWindowIds.includes(windowId)) {
			return undefined;
		}
		this.claims?.release(windowId);
		const owner = this.cameFrom(windowId).find((id) => openWindowIds.includes(id));
		if (this.filePanels.delete(windowId)) cleanupLedger.forgetPanel(pid, windowId);
		this.dialogOwners.delete(windowId);
		if (owner !== undefined) {
			this.boundWindows.set(pid, owner);
			return { windowId: owner };
		}
		this.boundWindows.delete(pid);
		return {};
	}

	/**
	 * The windows `windowId` came from, nearest first: the window its sheet or dialog is attached to, else the window
	 * the session was working in when its action opened it (see openers), then that window's own, and so on.
	 */
	private cameFrom(windowId: number): readonly number[] {
		const chain: number[] = [];
		for (
			let id = this.dialogOwners.get(windowId) ?? this.openers.get(windowId);
			id !== undefined && id !== windowId && !chain.includes(id);
			id = this.dialogOwners.get(id) ?? this.openers.get(id)
		) {
			chain.push(id);
		}
		return chain;
	}

	/**
	 * The ids of `pid`'s open windows, front first; undefined when the listing is unreadable. Background delivery's
	 * listing holds every window the WindowServer has, and a window AppKit has just closed lingers there, ordered out on
	 * no Space: once the listing places windows on Spaces at all, a window on none is not open. A closed Save or Open
	 * panel stays listed on the Space shown, ordered out and kept for the app's next panel: `released`, a window
	 * accessibility no longer exposes, is not open either once the listing draws the app's windows and draws it nowhere.
	 * The listing says where windows are drawn only when asked, so it is asked whenever `released` is named: unasked, a
	 * pop-up an app keeps for its next showing read as open for good, and the action that closed it ended as an error.
	 */
	private async openWindowIds(pid: number, released?: number): Promise<readonly number[] | undefined> {
		if (this.windowProbe === undefined) {
			return undefined;
		}
		try {
			const listed = (
				await this.windowProbe({ withSpaces: true, ...(released === undefined ? {} : { withStacking: true }) })
			).filter((window) => window.ownerPid === pid);
			const placed = listed.some((window) => window.space !== undefined);
			const drawn = listed.some((window) => window.stacking !== undefined);
			return listed
				.filter(
					(window) =>
						(!placed || window.space !== undefined) &&
						!(
							drawn &&
							window.id === released &&
							window.space?.current === true &&
							window.stacking === undefined &&
							window.hidden !== true
						),
				)
				.map((window) => window.id);
		} catch {
			// The listing could not be read: keep the window, and let the read report it if it is gone.
			return undefined;
		}
	}

	/** {@link releaseClosedWindow} against a fresh listing; undefined while the window is open or the listing is unreadable. */
	private async successorOfClosedWindow(
		pid: number,
		windowId: number,
	): Promise<{ readonly windowId?: number } | undefined> {
		const open = await this.openWindowIds(pid);
		return open === undefined ? undefined : this.releaseClosedWindow(pid, windowId, open);
	}

	/**
	 * Once the window an action was observed in has closed, read its successor whole: the window the closed sheet or
	 * dialog belonged to (see releaseClosedWindow) or that one's own owner, else this session's own front remaining
	 * window that is no dialog. A window the session did not open (the person's, another agent's, whichever the app
	 * focuses) is never followed or read: then the read is app-level and the reply says the bound window closed.
	 *
	 * The WindowServer's listing runs behind the app both ways. A window the app has just closed is still listed on its
	 * Space for a moment (`released`: accessibility already answered that it has no such window), so the listing is
	 * waited for, bounded. And a window it closed long ago can stay listed (a Save sheet's did, read live), so a
	 * successor is followed only when accessibility still reads it.
	 *
	 * A window the action itself opened is this session's too, though nothing has claimed it yet (the windows an action
	 * opened are listed after its outcome read): an Open panel that closes leaves the documents it opened, and with no
	 * window to return to the newest of them is followed. `beforeAction` is the listing the action started from.
	 */
	private async followClosedWindow(
		pid: number,
		closedId: number,
		read: (windowId: number) => Promise<AppState>,
		readAppLevel: () => Promise<AppState>,
		released = false,
		beforeAction?: readonly number[],
		mayHaveOpened = true,
	): Promise<WindowFollow | undefined> {
		const releasedId = released ? closedId : undefined;
		let open = await this.openWindowIds(pid, releasedId);
		const deadline = Date.now() + CLOSING_WINDOW_GRACE_MILLISECONDS;
		while (released && open?.includes(closedId) === true && Date.now() < deadline) {
			await delayMilliseconds(CLOSING_WINDOW_POLL_MILLISECONDS);
			open = await this.openWindowIds(pid, releasedId);
		}
		const wasDialog = this.dialogOwners.has(closedId) || this.dialogWindows.has(closedId);
		const panel = this.filePanels.get(closedId);
		const next = open === undefined ? undefined : this.releaseClosedWindow(pid, closedId, open);
		if (open === undefined || next === undefined) {
			return undefined;
		}
		this.dialogWindows.delete(closedId);
		const reason = wasDialog ? "dialog_closed" : "window_closed";
		const owners = next.windowId === undefined ? [] : [next.windowId, ...this.cameFrom(next.windowId)];
		const newestBefore = beforeAction === undefined ? undefined : Math.max(0, ...beforeAction);
		const lane = this.laneKey(pid);
		// An Open panel closed by anything but its Cancel opened the documents chosen in it, which reach the WindowServer's
		// listing a while after the panel left it (read live: about 3 s). The newest of them is where the work goes on, so
		// they are waited for, bounded, before the window the panel came from is followed instead.
		const awaitsDocuments = panel === "open" && mayHaveOpened && newestBefore !== undefined;
		const documentsDeadline = Date.now() + OPENED_DOCUMENTS_WAIT_MILLISECONDS;
		// A dialog that closed with no window to return to usually opened one (the documents chosen in an Open panel),
		// which reaches the WindowServer's listing a moment after the dialog left it: that listing is waited for, bounded.
		for (let listed: readonly number[] = open; ; ) {
			const own = listed.filter(
				(id) => this.openedBySession(pid, id) && !this.dialogWindows.has(id) && !owners.includes(id),
			);
			const openedByAction =
				newestBefore === undefined
					? []
					: listed
							.filter(
								(id) =>
									id > newestBefore &&
									(this.windowClaims.get(id) ?? lane) === lane &&
									!this.dialogWindows.has(id) &&
									!owners.includes(id) &&
									!own.includes(id),
							)
							.sort((left, right) => right - left);
			const awaiting = awaitsDocuments && Date.now() < documentsDeadline;
			const successors =
				panel === "save" ? owners : awaiting ? openedByAction : [...owners, ...own, ...openedByAction];
			for (const successor of successors) {
				if (!listed.includes(successor)) {
					continue;
				}
				// A window another session took since is no longer this session's to go on in.
				if (!this.claimOwn(pid, successor, openedByAction.includes(successor) ? "opened" : "observed")) {
					continue;
				}
				const state = await read(successor).catch(() => undefined);
				if (state?.axAvailable !== true || (state.windowId !== undefined && state.windowId !== successor)) {
					continue;
				}
				if (openedByAction.includes(successor)) {
					this.windowClaims.set(successor, lane);
				}
				this.boundWindows.set(pid, successor);
				return {
					state,
					moved: true,
					followed: followedWindow(state, successor, reason),
					closed: { window_id: closedId, reason },
				};
			}
			if (!awaiting && (panel === "save" || !wasDialog || newestBefore === undefined || Date.now() >= deadline)) {
				break;
			}
			await delayMilliseconds(CLOSING_WINDOW_POLL_MILLISECONDS);
			listed = (await this.openWindowIds(pid)) ?? listed;
		}
		this.boundWindows.delete(pid);
		return { state: await readAppLevel(), moved: true, closed: { window_id: closedId, reason } };
	}

	/**
	 * What a Finder drag did. Finder lists a moved file where it was for a moment after the drop, so while every dragged
	 * file is still listed the window is read again, bounded; and a file found in the folder it was dropped on (the row
	 * `onto` names, in the folder window `windowId` shows) moved whatever the list still says.
	 */
	private async settledDragReport(
		pid: number,
		windowId: number,
		items: readonly string[],
		after: readonly AXTreeElement[],
		place: { readonly from?: string | undefined; readonly onto?: string | undefined },
		reread: () => Promise<readonly AXTreeElement[]>,
	): Promise<ReturnType<typeof draggedItemsReport>> {
		const documents: GuardedComputerInterface & { documentFile?(pid: number, windowId: number): string | undefined } =
			this.computer;
		const folder = place.onto === undefined ? undefined : documents.documentFile?.(pid, windowId);
		const arrived = (): readonly string[] =>
			folder === undefined || place.onto === undefined
				? []
				: items.filter((name) => existsSync(join(folder, place.onto ?? "", name)));
		let report = draggedItemsReport(items, after, place, arrived());
		for (let poll = 0; !report.moved && poll < DRAG_SETTLE_POLLS; poll += 1) {
			await delayMilliseconds(DRAG_SETTLE_POLL_MILLISECONDS);
			report = draggedItemsReport(items, await reread(), place, arrived());
		}
		return report;
	}

	/** Whether this session's lane of `pid` opened `windowId`: a window its action made, or a dialog it followed into. */
	private openedBySession(pid: number, windowId: number): boolean {
		return this.windowClaims.get(windowId) === this.laneKey(pid);
	}

	/** Whether the chain of sheet and dialog owners from `windowId` reaches `ownerId`: a sheet on a sheet on the window. */
	private ownedThrough(windowId: number, ownerId: number): boolean {
		const seen = new Set<number>();
		for (
			let id = this.dialogOwners.get(windowId);
			id !== undefined && !seen.has(id);
			id = this.dialogOwners.get(id)
		) {
			if (id === ownerId) return true;
			seen.add(id);
		}
		return false;
	}

	/**
	 * Follow the app's focused dialog when it belongs to `fromWindowId`, the window an action or observation was in
	 * (undefined for an app-level one). A sheet attached to the window read, directly or on a sheet of it, is part of that
	 * read and is only named; its owner is remembered, also when the sheet itself was read. An app-modal dialog of the
	 * app that `opened` says the action opened, or one followed from that window before, is read whole in its place, bound
	 * and claimed as the session's, remembering where it came from so its close returns there.
	 * An action's outcome (`afterAction`) names an attached sheet only when the action opened it: a sheet that was
	 * already open is no window change, and naming it after every key made each of them read as one.
	 */
	private async followDialog(
		pid: number,
		state: AppState,
		fromWindowId: number | undefined,
		opened: (windowId: number) => boolean,
		read: (windowId: number) => Promise<AppState>,
		afterAction = false,
	): Promise<(WindowFollow & { readonly followed: FollowedWindow }) | undefined> {
		const dialog = state.focusedDialog;
		if (
			dialog === undefined ||
			(state.windowId === undefined && state.windowless !== true && state.appOnly !== true)
		) {
			return undefined;
		}
		this.dialogWindows.add(dialog.windowId);
		if (dialog.filePanel !== undefined) this.filePanels.set(dialog.windowId, dialog.filePanel);
		// A file panel this session's action opened is its to close: a clean-up cancels it if it is left open. Panels left
		// open pile up in the app, which lays every one out again and stops answering.
		if (dialog.filePanel !== undefined && opened(dialog.windowId)) {
			cleanupLedger.notePanel({ pid, windowId: dialog.windowId });
		}
		if (dialog.ownerWindowId !== undefined) {
			this.dialogOwners.set(dialog.windowId, dialog.ownerWindowId);
			// A sheet is part of the window it is attached to: it goes with that window to the session holding it.
			if (this.claims?.own(pid).includes(dialog.ownerWindowId) === true) {
				this.claimOwn(pid, dialog.windowId, "opened");
			}
			return state.windowId !== undefined &&
				this.ownedThrough(dialog.windowId, state.windowId) &&
				(!afterAction || opened(dialog.windowId))
				? { state, moved: false, followed: followedWindow(state, dialog.windowId, "dialog_opened") }
				: undefined;
		}
		const readable =
			state.windowId === dialog.windowId || state.windowCandidates?.some((window) => window.id === dialog.windowId);
		if (
			dialog.windowId === fromWindowId ||
			readable !== true ||
			!(
				opened(dialog.windowId) ||
				(fromWindowId !== undefined && this.dialogOwners.get(dialog.windowId) === fromWindowId)
			)
		) {
			return undefined;
		}
		// Two sessions that each ran File > Open never share a panel: the one another session opened is not followed.
		if (!this.claimOwn(pid, dialog.windowId, "opened")) {
			return undefined;
		}
		const inDialog = await read(dialog.windowId);
		if (fromWindowId !== undefined) this.dialogOwners.set(dialog.windowId, fromWindowId);
		this.windowClaims.set(dialog.windowId, this.laneKey(pid));
		this.boundWindows.set(pid, dialog.windowId);
		return { state: inDialog, moved: true, followed: followedWindow(inDialog, dialog.windowId, "dialog_opened") };
	}

	/**
	 * Keep this app's later reads (action outcomes, step baselines, waits) on the window an observation
	 * named, or let them follow the app's focused window again when the observation named none.
	 */
	private bindWindow(pid: number, windowId: number | undefined): void {
		if (windowId === undefined) {
			this.boundWindows.delete(pid);
		} else {
			this.namedWindows.add(windowId);
			this.boundWindows.set(pid, windowId);
		}
	}

	/** Whether an OpenCUA session of this server opened window `windowId` (any lane's claim), or a call named it. */
	private ownWindow(windowId: number): boolean {
		return this.windowClaims.has(windowId) || this.namedWindows.has(windowId);
	}

	/**
	 * Where a read that named no window goes: the app's focused window `state` was read from, unless that window is the
	 * person's own document, which is never taken by default (it shows a file, the app was not launched by this server,
	 * and no session opened or named it). Then the newest window of the app this server's sessions opened or named is
	 * read instead, and bound; with none, the app itself (its menu bar, app_only), naming the window it left alone.
	 */
	private async defaultScope(
		pid: number,
		state: AppState,
		read: (scope: { readonly windowId?: number; readonly appOnly?: true }) => Promise<AppState>,
	): Promise<AppState> {
		const focusedId = state.windowId;
		const documents: GuardedComputerInterface & { documentFile?(pid: number, windowId: number): string | undefined } =
			this.computer;
		if (
			focusedId === undefined ||
			state.focusedDialog?.windowId === focusedId ||
			this.ownWindow(focusedId) ||
			cleanupLedger.hasLaunched(pid) ||
			documents.documentFile?.(pid, focusedId) === undefined
		) {
			return state;
		}
		const open = state.windowCandidates?.map((window) => window.id) ?? (await this.openWindowIds(pid)) ?? [];
		const own = open.filter((id) => id !== focusedId && this.ownWindow(id)).sort((left, right) => right - left)[0];
		if (own !== undefined) {
			this.boundWindows.set(pid, own);
			return await read({ windowId: own });
		}
		const appLevel = await read({ appOnly: true });
		return {
			...appLevel,
			unboundWindow: { windowId: focusedId, title: state.windowTitle ?? "" },
			...(appLevel.windowCandidates === undefined && state.windowCandidates !== undefined
				? { windowCandidates: state.windowCandidates }
				: {}),
		};
	}

	/**
	 * Where an action's reply is read once the action opened a window of the app, when the outcome was not read from a
	 * window of this server's. A window of this server's stays bound (one a call named, one a session opened, any window
	 * of an app this server launched), and what the action opened is listed in new_windows for the agent to choose. Any
	 * other window is one a read that named no window found focused: the person's own document as likely as not (one not
	 * saved yet shows no file, so defaultScope cannot tell it from the app's only window), and not the session's to go on
	 * in once it has a window of its own. So the newest window the action opened is bound, read whole and named in
	 * followed_window (`window_opened`): the reply's elements and token are that window's, never the person's. An
	 * app-level outcome moves there the same way. A sheet, a helper surface, a window on another Space and one
	 * accessibility cannot read stay listed in new_windows. Undefined when the reply stays where it was read.
	 */
	private async inOpenedWindow(
		pid: number,
		read: OutcomeState,
		windowEvents: readonly WindowEvent[],
		includeScreenshot: boolean,
	): Promise<
		| { readonly state: OutcomeState; readonly contextUnchanged: false; readonly nextToken: string | undefined }
		| undefined
	> {
		if (
			windowEvents.length === 0 ||
			read.followed_window !== undefined ||
			read.bound_window_closed !== undefined ||
			cleanupLedger.hasLaunched(pid) ||
			(read.windowId !== undefined && this.ownWindow(read.windowId))
		) {
			return undefined;
		}
		const sheets = this.computer.sheetOwners?.(pid);
		const opened = windowEvents
			.filter(
				(window) =>
					window.ownerPid === pid &&
					window.ownerWindowId === undefined &&
					window.space === undefined &&
					sheets?.has(window.id) !== true &&
					this.computer.accessibilityWindow?.(pid, window.id) !== false,
			)
			.map((window) => window.id)
			.sort((left, right) => right - left);
		for (const windowId of opened) {
			const state = await this.computer
				.getAppState(pid, { ...STRICT_STATE_OPTIONS, includeScreenshot, windowId })
				.catch(() => undefined);
			if (state?.axAvailable !== true || state.windowId !== windowId) {
				continue;
			}
			this.clearTokenFor(pid);
			this.boundWindows.set(pid, windowId);
			const current = this.computer.getInputObservation(pid);
			const nextToken =
				state.frontmost || this.computer.delivery === "background"
					? this.issueForObservation(current, state)
					: undefined;
			if (nextToken !== undefined) {
				this.rememberRead(pid, current, state);
			}
			return {
				state: {
					...state,
					followed_window: followedWindow(state, windowId, "window_opened"),
					...(read.raised_over_user === undefined ? {} : { raised_over_user: read.raised_over_user }),
					...(read.user_away === undefined ? {} : { user_away: read.user_away }),
				},
				contextUnchanged: false,
				nextToken,
			};
		}
		return undefined;
	}

	/**
	 * The window an internal read of `pid` is scoped to: the one its latest observation named, while that
	 * window is still open, so an action's outcome and the next step's baseline come from the window acted
	 * on even when another of the app's windows has focus. A bound window that has closed is let go for the
	 * window it belonged to, else the focused one (see releaseClosedWindow).
	 */
	private async boundWindowOption(pid: number): Promise<{ readonly windowId?: number }> {
		const windowId = this.boundWindows.get(pid);
		if (windowId === undefined) {
			return {};
		}
		return (await this.successorOfClosedWindow(pid, windowId)) ?? { windowId };
	}

	/**
	 * Give back a token a call took, when the call ended with nothing sent and nothing read. That holds exactly while
	 * the computer still has the very observation the token was issued for: any read of the app's elements replaces it,
	 * and one that fails part-way drops it. The token is then as good as before the call, and its next use passes the
	 * same window checks a first use does; a token another read has replaced in the meantime stays gone. True when the
	 * token is live again.
	 */
	private reinstate(live: LiveToken | undefined): boolean {
		if (live === undefined || this.closed || this.tokenByPid.has(live.key)) {
			return false;
		}
		if (this.computer.getInputObservation(live.observation.pid) !== live.observation) {
			return false;
		}
		this.tokens.set(live.token, live);
		this.tokenByPid.set(live.key, live.token);
		return true;
	}

	/**
	 * The first read of a call that observes `pid`: the app's token goes (the read rebases element ids) and its reads
	 * are bound to `windowId`. A read that fails before reading anything (its window does not exist) replaced nothing,
	 * so the token and the window the app's reads were bound to come back, and the failed call costs no observation.
	 */
	private async firstRead<T>(pid: number, windowId: number | undefined, read: () => Promise<T>): Promise<T> {
		const observed = this.computer.getInputObservation(pid);
		const token = this.tokenByPid.get(this.laneKey(pid));
		const live = token === undefined ? undefined : this.tokens.get(token);
		const bound = this.boundWindows.get(pid);
		this.clearTokenFor(pid);
		this.bindWindow(pid, windowId);
		try {
			return await read();
		} catch (error: unknown) {
			if (this.computer.getInputObservation(pid) === observed) {
				if (bound === undefined) {
					this.boundWindows.delete(pid);
				} else {
					this.boundWindows.set(pid, bound);
				}
				this.reinstate(live);
			}
			if (windowId !== undefined && this.windowProbe !== undefined) {
				throw await explainBlockedRead(error, { pid, windowId }, this.windowProbe);
			}
			throw error;
		}
	}

	/**
	 * One live token per app, or per cursor where cursors have lanes (see laneKey): a new observation invalidates only
	 * the previous token of the same lane.
	 */
	private clearTokenFor(pid: number): void {
		const key = this.laneKey(pid);
		this.reusableReads.delete(key);
		const token = this.tokenByPid.get(key);
		if (token !== undefined) {
			this.tokens.delete(token);
			this.tokenByPid.delete(key);
		}
	}

	/**
	 * An owned surface is shared by cursors, and an app split by window among workers by their cursors, so there each
	 * cursor gets its own lane; any other app has one lane.
	 */
	private laneKey(pid: number): LaneKey {
		const identity = currentCursorIdentity();
		return identity !== undefined && hasCursorLanes(pid) ? `${pid}:${identity}` : pid;
	}

	/** Resolve an app name to a pid, remembering the answer for later requests naming the same app. */
	private async resolvePid(app: string, windowId?: number): Promise<number> {
		if (systemUiTargetOf(app) !== undefined) {
			throw systemUiTargetOnly(app);
		}
		const key = appKey(app);
		const pending = this.resolvingApps.get(key);
		if (pending !== undefined) return pending;
		const known = this.resolvedAppPids.get(key);
		const resolving = timed("resolveAppPid", async () => {
			if (known !== undefined && (await stillNamesApp(this.computer, app, known))) return known;
			if (windowId !== undefined && this.computer.appWithPid !== undefined && !Number.isSafeInteger(Number(app))) {
				const owner = this.computer.screenStack?.()?.windows.find((window) => window.id === windowId)?.ownerPid;
				if (owner !== undefined && (await stillNamesApp(this.computer, app, owner))) return owner;
			}
			return await resolveAppPid(this.computer, app);
		});
		this.resolvingApps.set(key, resolving);
		try {
			const pid = await resolving;
			this.resolvedAppPids.set(key, pid);
			return pid;
		} finally {
			this.resolvingApps.delete(key);
		}
	}

	/**
	 * The pid a token-carrying request names. When this session already resolved the same app name to the
	 * token's pid, enumerating every running app again (the dominant cost of a small action) adds nothing:
	 * preflight still proves that exact process is running, is the observed bundle and is approved.
	 */
	private async resolvePidForToken(app: string, tokenPid: number): Promise<number> {
		return this.resolvedAppPids.get(appKey(app)) === tokenPid ? tokenPid : await this.resolvePid(app);
	}

	/** Keep the complete tree of a settled read so the next action can resolve its target against it. */
	private rememberRead(pid: number, observation: InputObservation | undefined, state: AppState): void {
		this.rememberFinderRead(pid, observation, state);
		// Reusing an actually observed control is not proof that an unlisted control is absent.
		// A menu-only observation can still be reused for menu commands.
		if (
			observation === undefined ||
			state.treeSkipped ||
			state.treeOmitted ||
			state.axAvailable === false ||
			partialRead(state) !== undefined ||
			!observationMatchesState(observation, state)
		) {
			this.reusableReads.delete(this.laneKey(pid));
			return;
		}
		const elements = elementMap(state.elements);
		if (incompleteWindowTree(state) === undefined) {
			WHOLE_TREES.add(elements);
		}
		const now = Date.now();
		// Cursors on a shared surface each leave a read behind; one past its reuse window is never taken again.
		for (const [key, read] of this.reusableReads) {
			if (now - read.at > READ_REUSE_MILLISECONDS) this.reusableReads.delete(key);
		}
		this.reusableReads.set(this.laneKey(pid), { observation, elements, at: now });
	}

	/**
	 * What Finder's window showed at the newest observation of it, whichever call took that observation (a fast or
	 * capped get_app_state, find_elements, an action's own read): the Finder checks compare against this one, never
	 * against an older observation's. A read that holds no tree leaves nothing to compare with; a truncated one still
	 * names the rows it read, but not reliably which of all rows are selected.
	 */
	private rememberFinderRead(pid: number, observation: InputObservation | undefined, state: AppState): void {
		const key = this.laneKey(pid);
		if (
			observation === undefined ||
			state.bundleId !== FINDER_BUNDLE_ID ||
			state.treeSkipped === true ||
			state.treeOmitted === true ||
			!observationMatchesState(observation, state)
		) {
			this.finderReads.delete(key);
			return;
		}
		const elements = elementMap(state.elements);
		const listed = state.elementsTruncated !== true && finderItemNames(elements).length > 0;
		this.finderReads.set(key, {
			observation,
			elements,
			selected: listed ? selectedFinderItems(elements) : undefined,
		});
	}

	/**
	 * Finder checks before the input goes out. A command on the selection reads the window once more and is refused when
	 * the selection moved since the last read showed it; set_value on a file row's name field is refused since it renames
	 * nothing on disk; a drag answers the files it carries, looked for again after it. The last two use the observed tree.
	 */
	private async finderPreflight(
		expected: {
			readonly pid: number;
			readonly observation: InputObservation;
			readonly elements: ObservedElementIdentity | undefined;
		},
		options: MutationOptions,
	): Promise<
		| { readonly refusal: { readonly reason: string; readonly message: string } }
		| { readonly dragged?: string[]; readonly droppedOn?: string; readonly renaming?: string }
	> {
		const read = this.finderReads.get(this.laneKey(expected.pid));
		// Only the read of the observation this call's token came from says what the caller saw.
		if (
			expected.observation.bundleId !== FINDER_BUNDLE_ID ||
			read === undefined ||
			read.observation !== expected.observation
		) {
			return {};
		}
		if (options.selectionCommand !== undefined && read.selected !== undefined) {
			const { elements } = await this.readFieldBaseline(expected.pid);
			if (commitsFinderRename(options.selectionCommand, elements)) {
				return { renaming: finderRenameValue(elements) ?? "" };
			}
			const moved = finderSelectionRefusal(
				options.selectionCommand,
				selectedFinderItems(elements),
				read.selected,
				"observed selected",
			);
			if (moved !== undefined) {
				return { refusal: { reason: "finder-selection-moved", message: moved } };
			}
		}
		const observed = read.observation === expected.observation ? read.elements : undefined;
		if (observed === undefined) {
			return {};
		}
		const check = options.valueCheck;
		const field =
			check === undefined
				? undefined
				: relocatedElement(observed.values(), check.elementIndex, expected.elements?.get(check.elementIndex));
		const nameField = field === undefined ? undefined : finderNameFieldRefusal(observed, field);
		if (nameField !== undefined) {
			return { refusal: { reason: "finder-name-field", message: nameField } };
		}
		const drag = options.finderDrag;
		const dragFrom = drag === undefined ? undefined : finderDragFrom(drag);
		const dragged = dragFrom === undefined ? [] : draggedFinderItems(observed, dragFrom);
		if (drag === undefined || dragged.length === 0) {
			return {};
		}
		const droppedOn = dropTargetOf(observed, drag, dragged);
		return droppedOn === undefined ? { dragged } : { dragged, droppedOn };
	}

	/**
	 * The tree of the read that produced `expected`, once. It stands in for a fresh read only while that
	 * read is still the app's latest observation (nothing observed or acted since) and younger than
	 * {@link READ_REUSE_MILLISECONDS}.
	 */
	private takeReusableRead(expected: InputObservation): ReadonlyMap<number, AXTreeElement> | undefined {
		const key = this.laneKey(expected.pid);
		const entry = this.reusableReads.get(key);
		this.reusableReads.delete(key);
		if (
			entry === undefined ||
			entry.observation !== expected ||
			Date.now() - entry.at > READ_REUSE_MILLISECONDS ||
			this.computer.getInputObservation(expected.pid) !== expected
		) {
			return undefined;
		}
		return entry.elements;
	}

	private laneForRequestedToken(token: string): number | undefined {
		return this.tokens.get(asIssued(token))?.observation.pid;
	}

	private consume(requested: string): LiveToken {
		this.syncControlEpoch();
		const token = asIssued(requested);
		const live = this.tokens.get(token);
		if (live === undefined) {
			if (this.handoffInvalidatedTokens.has(token)) {
				throw new InputRefusal(
					"control-handoff",
					"Control was paused or handed back by the user since this observation was taken.",
					{
						code: "STALE_REF",
						delivery: "not_sent",
						retry: "safe",
						hint: "Observe the app again after control handback and verify the target window has not changed before acting.",
					},
				);
			}
			// A token this process never issued came from a server process before it: the supervisor starts a new one when
			// the build changes or the old one crashed, and every token went with the old one.
			throw staleRef(
				this.issuedTokens.has(token)
					? "observation token is missing, stale, or already consumed"
					: "observation token is unknown to this server: the OpenCUA server restarted since it was issued (it restarts when its build changes or after a crash) and no token outlives that, or the token is another session's. Nothing was sent; observe the app again for a fresh token",
			);
		}
		this.tokens.delete(token);
		if (this.tokenByPid.get(live.key) === token) {
			this.tokenByPid.delete(live.key);
		}
		return live;
	}

	private assertOpen(): void {
		if (this.closed) {
			throw new Error("MCP computer session is closed");
		}
	}

	/**
	 * Queue an operation that sends input to app `pid`, as one input turn on the app from its checks to its outcome
	 * read (see inInputTurn); with `sendsInput` false it is queued like a read.
	 */
	private enqueueInput(
		pid: number | undefined,
		turn: { readonly control?: RunControl; readonly sendsInput?: boolean },
		operation: () => Promise<ToolResult>,
	): Promise<ToolResult> {
		return this.enqueue(
			pid,
			pid === undefined || turn.sendsInput === false
				? operation
				: () => this.inInputTurn(pid, turn.control ?? {}, operation),
		);
	}

	private enqueue(pid: number | undefined, operation: () => Promise<ToolResult>): Promise<ToolResult> {
		const lane = pid === undefined ? undefined : this.laneKey(pid);
		const previous = lane === undefined ? this.globalTail : (this.tails.get(lane) ?? Promise.resolve());
		// A locked Mac is not a tool failure: it answers as a refusal that asks for the person.
		const result = previous
			.then(async () => {
				this.assertOpen();
				const owned = pid === undefined ? undefined : this.appOwnership(pid);
				if (owned !== undefined) {
					throw appOwnedByWorker(owned);
				}
				if (lane === undefined || pid === undefined) return await operation();
				this.runningLanes.set(lane, pid);
				try {
					return await operation();
				} finally {
					this.runningLanes.delete(lane);
				}
			})
			.catch((error: unknown) => {
				const refusal = lockRefusalResult(error);
				if (refusal !== undefined) {
					return refusal;
				}
				const message = error instanceof Error ? error.message : String(error);
				throw message.trim().length === 0
					? new Error("Computer operation failed without error details; observe the app before retrying.", {
							cause: error,
						})
					: error;
			});
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		if (lane === undefined) {
			this.globalTail = settled;
		} else {
			this.tails.set(lane, settled);
		}
		return result;
	}
}

type HandsLaneSnapshot = HandsRunResult<unknown>["lanes"][number];

/**
 * A failed post can have delivered events. Preserve uncertainty rather than authorizing a blind retry. `untyped` is
 * what an error that does not say how far it got means for the caller: nothing sent by default, unknown for a write.
 */
function failedDelivery(
	error: unknown,
	untyped: Pick<RunStepReport, "input_dispatched"> = { input_dispatched: false },
): Pick<RunStepReport, "input_dispatched" | "failure"> {
	const failure = error instanceof InputInterrupted ? error.failure : failurePayload(error).failure;
	if (!failure) return untyped;
	return {
		failure,
		...(failure.delivery === "unknown" ? {} : { input_dispatched: failure.delivery === "sent" }),
	};
}

/** A lost outcome read cannot turn an unknown post into a success or a refused step into a write. */
function batchDelivery(steps: readonly RunStepReport[]) {
	if (steps.some((step) => step.input_dispatched)) return { actionDispatched: true };
	const unknown = steps.find((step) => step.failure?.delivery === "unknown");
	const failure = unknown?.failure ?? steps.find((step) => step.failure)?.failure;
	return {
		actionDispatched: unknown || !steps.length ? undefined : false,
		...(failure ? { failure } : {}),
	};
}

class HandsLaneError extends Error {
	constructor(
		readonly reports: readonly RunStepReport[],
		readonly laneError: unknown,
	) {
		super(handsErrorText(laneError));
		this.name = "HandsLaneError";
	}
}

function isStepReports(value: unknown): value is readonly RunStepReport[] {
	return Array.isArray(value);
}

function isVisionCapture(value: unknown): value is HandsVisionCapture {
	return (
		typeof value === "object" &&
		value !== null &&
		"image" in value &&
		"durationMs" in value &&
		typeof value.durationMs === "number"
	);
}

function handsErrorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function laneKind(hand: HandTask<unknown>["hand"]): RunHandsLaneReport["lane"] {
	return hand === "right" ? "keyboard" : hand === "left" ? "pointer" : "vision";
}

/** Runs a lane with its intent as the purpose of the cursor that moves for it. */
function underIntent<T>(intent: string | undefined, run: () => T): T {
	return intent === undefined ? run() : withCursorPurpose(intent, run);
}

function chunkCheckHeld(check: HandsChunkCheck): boolean {
	return "verification" in check && check.verification.verified;
}

/** One scheduler result for a whole chunked call: lane indices made global, overlap measured across chunks. */
function mergeHandsChunks(
	policy: HandsPolicy,
	offsets: readonly number[],
	results: readonly HandsRunResult<HandsLaneValue>[],
	stoppedBetweenChunks: boolean,
): HandsRunResult<HandsLaneValue> {
	const offsetOf = (chunk: number): number => offsets[chunk] ?? 0;
	const lanes = results.flatMap((result, chunk) =>
		result.lanes.map((lane) => ({ ...lane, index: lane.index + offsetOf(chunk) })),
	);
	return {
		policy,
		aborted: stoppedBetweenChunks || results.some((result) => result.aborted),
		lanes,
		notStarted: results.flatMap((result, chunk) => result.notStarted.map((index) => index + offsetOf(chunk))),
		overlapMs: measureOverlapMs(lanes),
		sequentialEstimateMs: results.reduce((sum, result) => sum + result.sequentialEstimateMs, 0),
	};
}

function handsDispatch(lanes: readonly HandsLaneSnapshot[]): ActionDispatch | undefined {
	const routes = new Set<ActionDispatch["route"]>();
	const deliveries = new Set<ActionDispatch["delivery"]>();
	for (const lane of lanes) {
		if (!isStepReports(lane.value)) {
			continue;
		}
		for (const step of lane.value) {
			if (step.route !== undefined) {
				routes.add(step.route);
			}
			if (step.delivery !== undefined) {
				deliveries.add(step.delivery);
			}
		}
	}
	const route = routes.size === 1 ? ([...routes][0] ?? "unknown") : "unknown";
	const delivery = deliveries.size === 1 ? ([...deliveries][0] ?? "unknown") : "unknown";
	return { route, delivery };
}

function handsVisionReport(
	vision: RunHandsVisionOptions | undefined,
	lane: HandsLaneSnapshot | undefined,
	capture: HandsVisionCapture | undefined,
	imageIndex: number,
): RunHandsVisionReport | undefined {
	if (vision === undefined) {
		return undefined;
	}
	if (capture !== undefined) {
		const image = capture.image;
		const captured = image !== undefined;
		return {
			captured,
			width: image?.width ?? 0,
			height: image?.height ?? 0,
			bytes: image === undefined ? 0 : Buffer.byteLength(image.base64, "base64"),
			duration_ms: Math.round(capture.durationMs),
			...(capture.hot === true ? { source: "hot" as const, frame_age_ms: capture.frameAgeMs ?? 0 } : {}),
			...(capture.hot === true ? {} : { source: "live" as const }),
			...(captured ? { image_index: imageIndex } : {}),
			...(captured ? {} : { unavailable: capture.unavailable ?? "the capture returned no image" }),
		};
	}
	return {
		captured: false,
		width: 0,
		height: 0,
		bytes: 0,
		duration_ms: lane?.durationMs ?? 0,
		unavailable: lane?.error === undefined ? "the vision lane did not run" : handsErrorText(lane.error),
	};
}

export function validateElement(observation: InputObservation, elementIndex: number): void {
	if (!observation.observedElementIds.has(elementIndex)) {
		throw new Error(`element index ${elementIndex} was not present in the token observation`);
	}
}

/**
 * Keys go to whatever holds the app's keyboard focus, never to an element the caller names. A token whose observation
 * read no element of its window (a Go to Folder sheet the panel service was still showing came back empty) proves
 * nothing about where they would land, so keyboard input bound to it is refused with nothing sent. Attended delivery
 * types into the front window the person sees, whatever accessibility reads of it.
 */
export function validateKeyboardTarget(
	observation: InputObservation,
	delivery: GuardedComputerInterface["delivery"],
): void {
	if (delivery === "background" && observation.windowless !== true && observation.observedElementIds.size === 0) {
		throw new InputRefusal(
			"keyboard-target-unread",
			`keyboard input refused: the observation this token came from read no element of window ${observation.windowId}, so the keys cannot be shown to land in it or in a sheet of it. Nothing was sent. Observe again once the window shows its content (or observe the window it belongs to), then retry.`,
		);
	}
}

export function validatePoint(observation: InputObservation, point: Point): void {
	const { width, height } = observation.screenshotViewport;
	if (
		!Number.isFinite(point.x) ||
		!Number.isFinite(point.y) ||
		point.x < 0 ||
		point.y < 0 ||
		point.x >= width ||
		point.y >= height
	) {
		throw new Error(`coordinates must be within the observed viewport [0, ${width}) x [0, ${height})`);
	}
}

function previousDouble(value: number): number {
	if (value === 0) return -Number.MIN_VALUE;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	const bits = view.getBigUint64(0);
	view.setBigUint64(0, value > 0 ? bits - 1n : bits + 1n);
	return view.getFloat64(0);
}

// Rounding in `start + fraction * extent` can reach the exclusive end; an accepted point must stay inside.
// An empty or sub-ulp extent has no inside, so the point stays on its start rather than moving before it.
function withinHalfOpen(value: number, start: number, extent: number): number {
	const end = start + extent;
	if (value < end) return value;
	const last = previousDouble(end);
	return last >= start ? last : start;
}

function firstClickAim(step: RunStep | undefined, driver: RunStepDriver): number | StepTarget | undefined {
	if (step?.type !== "click" || step.find !== undefined || step.control !== undefined) return undefined;
	return driver.elementIndex(step) ?? driver.target(step);
}

/** Where a click step's target sat in an earlier read of the tree, if it can be found there. */
function lastSeenFrame(
	elements: Parameters<ElementFinder<unknown>>[0],
	step: RunStep,
	target: ReturnType<RunStepDriver["target"]>,
	driver: RunStepDriver,
	identities: ObservedElementIdentity | undefined,
): Rect | undefined {
	if (target !== undefined) {
		const located = findQueryTarget(target)(elements);
		return "found" in located ? located.found.element.frame : undefined;
	}
	const index = driver.elementIndex(step);
	if (index === undefined) return undefined;
	const located = findObservedElement(index, identities?.get(index))(elements);
	return "found" in located ? located.found.frame : undefined;
}

/** An observed frame (screenshot pixels of `observation`) in global logical points; undefined for an empty frame. */
export function observedRectToScreen(observation: InputObservation, frame: Rect): Rect | undefined {
	const viewport = observation.screenshotViewport;
	if (!(frame.width > 0 && frame.height > 0 && viewport.width > 0 && viewport.height > 0)) return undefined;
	const scaleX = viewport.bounds.width / viewport.width;
	const scaleY = viewport.bounds.height / viewport.height;
	return {
		x: viewport.bounds.x + frame.x * scaleX,
		y: viewport.bounds.y + frame.y * scaleY,
		width: frame.width * scaleX,
		height: frame.height * scaleY,
	};
}

export function observedPointToScreen(observation: InputObservation, point: Point): Point {
	validatePoint(observation, point);
	const viewport = observation.screenshotViewport;
	return {
		x: withinHalfOpen(
			viewport.bounds.x + (point.x / viewport.width) * viewport.bounds.width,
			viewport.bounds.x,
			viewport.bounds.width,
		),
		y: withinHalfOpen(
			viewport.bounds.y + (point.y / viewport.height) * viewport.bounds.height,
			viewport.bounds.y,
			viewport.bounds.height,
		),
	};
}

function parseFieldIndex(elementIndex: string): number {
	const index = Number(elementIndex.trim());
	if (!Number.isSafeInteger(index) || index < 0) {
		throw new Error(`Invalid element index: ${elementIndex}`);
	}
	return index;
}

/** `leased_to` for a listed window another session holds: the name it runs under, else its process. */
function leasedTo(claims: WindowClaims | undefined, windowId: number): { readonly leased_to?: string } {
	const holder = claims?.holderOf(windowId);
	return holder === undefined ? {} : { leased_to: holder.session ?? `process ${holder.pid}` };
}

/**
 * A system UI target named to a tool that works on apps and their windows. It is no app, and the app lookup matches by
 * name (it took "dock" for Docker), so the tool would act on some other app.
 */
function systemUiTargetOnly(app: string): ToolFailure {
	return new ToolFailure(
		`"${app}" is a system UI target, not an app: get_app_state, find_elements, click and perform_secondary_action take it. Nothing was sent.`,
		{
			code: "INVALID_ARGUMENT",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent. Observe it with get_app_state, then click or perform_secondary_action on its elements; name an app for every other tool.",
		},
	);
}

function appKey(app: string): string {
	return app.trim().toLowerCase();
}

function observedElementIdentity(state: AppState): ObservedElementIdentity | undefined {
	if (state.treeOmitted === true) {
		return undefined;
	}
	return new Map(
		state.elements.map(
			(element) =>
				[
					element.id,
					{
						role: element.role,
						label: element.label,
						value: element.value,
						y: Math.round(element.frame.y),
						actions: element.actions,
						frame: element.frame,
						...(element.secure === true ? { secure: true as const } : {}),
					},
				] as const,
		),
	);
}

/**
 * The element an earlier read saw under `id`, as a later read holds it. An id is a position in one walk, so an element
 * appearing before it hands its id to its neighbour (a Save sheet's name field to its "Save As:" label). When what is
 * under `id` now is not the observed control and exactly one element is, that one is it; otherwise what is under `id`.
 */
function relocatedElement(
	elements: Iterable<AXTreeElement>,
	id: number,
	observed: { readonly role: string; readonly label: string | null; readonly y: number } | undefined,
): AXTreeElement | undefined {
	let atId: AXTreeElement | undefined;
	const same: AXTreeElement[] = [];
	for (const element of elements) {
		if (element.id === id) {
			atId = element;
		}
		if (observed !== undefined && sameElementIdentity(observed, element)) {
			same.push(element);
		}
	}
	if (observed === undefined || (atId !== undefined && sameElementIdentity(observed, atId))) {
		return atId;
	}
	return same.length === 1 ? same[0] : atId;
}

function sameElementIdentity(
	observed: { readonly role: string; readonly label: string | null; readonly y: number },
	element: AXTreeElement,
): boolean {
	return (
		observed.role === element.role && observed.label === element.label && observed.y === Math.round(element.frame.y)
	);
}

function skippedStep(elementIndex: number, requestedValue: string, reason: string): SetFieldStepReport {
	return {
		element_index: elementIndex,
		requested_value: requestedValue,
		input_dispatched: false,
		status: "skipped",
		reason,
	};
}

function skippedRunStep(position: number, type: string, reason: string): RunStepReport {
	return {
		step: position,
		type,
		input_dispatched: false,
		status: "skipped",
		reason,
	};
}

function summarizeRunSteps(
	steps: readonly RunStepReport[],
	requested: number,
	stoppedEarly: boolean,
	uiChanged: boolean,
): RunStepsReport {
	return {
		requested,
		// A satisfied wait completed its step without sending input.
		completed: steps.filter((step) => step.input_dispatched || step.status === "satisfied").length,
		stoppedEarly,
		uiChanged,
		steps,
	};
}

function summarize(
	steps: readonly SetFieldStepReport[],
	requested: number,
	stoppedEarly: boolean,
	uiChanged: boolean,
): SetFieldsReport {
	const inputDispatched = steps.filter((step) => step.input_dispatched).length;
	const verified = steps.filter((step) => step.status === "verified").length;
	return {
		requested,
		inputDispatched,
		verified,
		outcomeVerified: verified === requested && !stoppedEarly,
		stoppedEarly,
		uiChanged,
		steps,
	};
}

/** A read that left the observed window, and whether it moved there (a whole read of another window). */
interface WindowFollow {
	readonly state: AppState;
	readonly followed?: FollowedWindow;
	/** The bound window closed; with no `followed` window of this session's to go on in, `state` is app-level. */
	readonly closed?: BoundWindowClosed;
	readonly moved: boolean;
}

/** A window_title wait matches part of a title in any letter case: a page title carries its site's name around it. */
function titleContains(title: string | undefined, wanted: string): boolean {
	return (title ?? "").toLocaleLowerCase().includes(wanted.toLocaleLowerCase());
}

/**
 * A button that is a direct child of its window (close, minimize, zoom, full screen): AppKit presses it through
 * AXPress even where a hidden or background app does not advertise the action, and its frame may lie on no display.
 */
function isTitleBarButton(elements: readonly AXTreeElement[], button: AXTreeElement): boolean {
	return (
		button.role === "AXButton" &&
		elements.some((element) => element.role === "AXWindow" && element.children.includes(button.id))
	);
}

const RENAME_PENDING_HINT =
	"Finder's name editor is still open after Return, so the name is not committed, and no dialog of Finder's holds it: something over the editor took the key (a suggestions popup). Press Escape once, then Return, and check the list for the new name.";

/** A dialog of Finder's holding its name editor open after Return (its alert about the name's extension). */
interface RenameBlocker {
	readonly window_id: number;
	readonly role: string;
	readonly title?: string;
}

/**
 * What a reply says when Return, or a name written into the editor (`hint`), left Finder's name editor open; nothing
 * once the editor has closed. A dialog Finder put up about the name (`dialog`, read after the input) is named as what
 * holds it, since answering it is what commits or abandons the name.
 */
function renamePending(
	elements: readonly AXTreeElement[],
	dialog: AppState["focusedDialog"],
	hint = RENAME_PENDING_HINT,
): {
	readonly rename_pending?: { readonly name: string; readonly hint: string; readonly blocked_by?: RenameBlocker };
} {
	const name = finderRenameValue(elementMap(elements));
	if (name === undefined) {
		return {};
	}
	if (dialog === undefined) {
		return { rename_pending: { name, hint } };
	}
	const named = `${dialog.role} ${dialog.windowId}${dialog.title ? ` ("${dialog.title}")` : ""}`;
	return {
		rename_pending: {
			name,
			hint: `Finder's name editor is still open because Finder is asking about the name in ${named}: answer that dialog (for an extension, keep the old one or use the new one), then check the list for the new name.`,
			blocked_by: {
				window_id: dialog.windowId,
				role: dialog.role,
				...(dialog.title === undefined ? {} : { title: dialog.title }),
			},
		},
	};
}

const PENDING_EDIT_HINT =
	"The field is now being edited and holds this text; an app takes a field's text when its edit ends, and a list or the app's stored data can show the old value until then. Enter it: press_keys Return, or perform_secondary_action Confirm on the field.";
const COMMIT_NEEDED_HINT =
	"The name is in Finder's name editor, but the file is not renamed until the editor is confirmed: press Return, then check the list for the new name.";
const NAME_EDITOR_GRACE_MILLISECONDS = 1_000;
/** How long a run_steps step answered with an AX error after acting is given to show what it changed. */
const AX_ERROR_SETTLE_MILLISECONDS = 1_500;

const NAME_EDITOR_POLLS = 5;
const NAME_EDITOR_CLOSED =
	"type_text refused: a step before this one asked Finder for its name editor (File > New Folder or Rename), but the editor is not open, so these letters would select a file by name instead of naming it. Nothing was sent. Select the item's row, run invoke_menu File > Rename to open its editor, then type the name.";
const NAME_EDITOR_HINTS = {
	"new-folder": {
		open: "Finder's name editor is open on the new folder, its name selected: type the name (or set_value on the editor), then press Return to commit it.",
		closed:
			"Finder made the folder but opened no name editor for it (a click in the background does not open one): the new folder is the selection, so run invoke_menu File > Rename to open the editor, then type the name and press Return.",
	},
	rename: {
		open: "Finder's name editor is open on the selected item with its name selected up to the extension: the extension stays outside the selection, so typed text replaces only the part before it. Set the whole new name, extension included, with set_value on the editor, then press Return to commit it.",
		closed:
			"Finder opened no name editor: File > Rename edits the one selected item, so select exactly that item's row, observe, and run invoke_menu File > Rename again.",
	},
} as const;

/** Whether Finder's name editor is open after a command that should leave it open (File > New Folder or Rename). */
function nameEditorReport(
	elements: readonly AXTreeElement[],
	command: keyof typeof NAME_EDITOR_HINTS,
): {
	readonly name_editor: "open" | "closed";
	readonly name_editor_hint: string;
} {
	return finderRenameValue(elementMap(elements)) === undefined
		? { name_editor: "closed", name_editor_hint: NAME_EDITOR_HINTS[command].closed }
		: { name_editor: "open", name_editor_hint: NAME_EDITOR_HINTS[command].open };
}

function finderSelectionCommandOf(step: RunStep): string | undefined {
	if (step.type === "press_keys") return selectionCommandOfKeys(step.keys);
	return step.type === "invoke_menu" ? selectionCommandOfMenu(step.path) : undefined;
}

/**
 * Finder's name field in a file row: what it holds is only what Finder displays until a rename is confirmed, so a
 * read-back of the field proves nothing about the file's name.
 */
function isFinderNameField(state: AppState, field: AXTreeElement): boolean {
	return (
		state.bundleId === FINDER_BUNDLE_ID && finderNameFieldRefusal(elementMap(state.elements), field) !== undefined
	);
}

/**
 * Get Info's name field: its window is titled after the item the field names ("notes.txt Info"; in every language the
 * title starts with the name), and Finder renames the file only once it commits the field.
 */
function isFinderInfoNameField(state: AppState, field: AXTreeElement, observedValue: string | null): boolean {
	const title = state.windowTitle;
	return (
		state.bundleId === FINDER_BUNDLE_ID &&
		field.role === "AXTextField" &&
		observedValue !== null &&
		observedValue !== "" &&
		title !== undefined &&
		title.length > observedValue.length &&
		title.startsWith(observedValue)
	);
}

const INFO_NAME_COMMIT_HINT =
	"Get Info shows the name written here, but Finder renames the file only when it commits the field, and neither Return nor AXConfirm commits it while Finder is in the background (read live: the file kept its name). Rename the item from a Finder window instead: select its row, invoke_menu File > Rename, type the name, press Return.";

/** Finder's inline name editor: what it holds reaches the file only when Return confirms it. */
function isFinderRenameEditor(state: AppState, field: AXTreeElement): boolean {
	return state.bundleId === FINDER_BUNDLE_ID && finderRenameEditorId(elementMap(state.elements)) === field.id;
}

function elementMap(elements: readonly AXTreeElement[]): ReadonlyMap<number, AXTreeElement> {
	return new Map(elements.map((element) => [element.id, element] as const));
}

/** Whether the chain of windows sheet `windowId` is attached to (see sheetOwners) reaches window `ownerId`. */
function attachedThrough(owners: ReadonlyMap<number, number>, windowId: number, ownerId: number): boolean {
	const seen = new Set<number>();
	for (let id = owners.get(windowId); id !== undefined && !seen.has(id); id = owners.get(id)) {
		if (id === ownerId) return true;
		seen.add(id);
	}
	return false;
}

/** The Finder item a drag's drop lands on, by the observed rows: none when it is one of the dragged items. */
function dropTargetOf(
	elements: ReadonlyMap<number, AXTreeElement>,
	drag: { readonly to_x: number; readonly to_y: number },
	dragged: readonly string[],
): string | undefined {
	const onto = finderDropTarget(elements, { x: drag.to_x, y: drag.to_y });
	return onto === undefined || dragged.includes(onto) ? undefined : onto;
}

/**
 * Which of the files a Finder drag carried the list still shows: all listed, and none `arrived` in the folder dropped
 * on, means the drag moved nothing. A drag that moved them says from where (the folder the window shows) and to where
 * (the item the drop landed on; null when the drop point was on no row of this window).
 */
function draggedItemsReport(
	items: readonly string[],
	after: readonly AXTreeElement[],
	place: { readonly from?: string | undefined; readonly onto?: string | undefined },
	arrived: readonly string[] = [],
): {
	readonly items: readonly string[];
	readonly moved: boolean;
	readonly from?: string;
	readonly to?: string | null;
} {
	const listed = finderItemNames(elementMap(after));
	const moved = arrived.length > 0 || items.some((name) => !listed.includes(name));
	return {
		items,
		moved,
		...(moved && place.from !== undefined ? { from: place.from } : {}),
		...(moved ? { to: place.onto ?? null } : {}),
	};
}

function followedWindow(state: AppState, windowId: number, reason: FollowedWindow["reason"]): FollowedWindow {
	const dialog = state.focusedDialog?.windowId === windowId ? state.focusedDialog : undefined;
	return {
		window_id: windowId,
		title: dialog?.title ?? state.windowTitle ?? "",
		role: dialog?.role ?? "AXWindow",
		reason,
	};
}

function observationMatchesState(observation: InputObservation, state: AppState): boolean {
	return (
		observation.pid === state.pid &&
		observation.bundleId === state.bundleId &&
		(observation.windowless === true
			? state.windowless === true || state.appOnly === true
			: state.windowBounds !== undefined && rectsEqual(observation.windowBounds, state.windowBounds)) &&
		observation.screenshotViewport.width === state.screenshotWidth &&
		observation.screenshotViewport.height === state.screenshotHeight
	);
}

function sameInputContext(before: InputObservation, after: InputObservation): boolean {
	return (
		before.pid === after.pid &&
		before.bundleId === after.bundleId &&
		before.windowId === after.windowId &&
		rectsEqual(before.windowBounds, after.windowBounds) &&
		rectsEqual(before.screenshotViewport.bounds, after.screenshotViewport.bounds) &&
		before.screenshotViewport.width === after.screenshotViewport.width &&
		before.screenshotViewport.height === after.screenshotViewport.height
	);
}

function rectsEqual(left: Rect, right: Rect): boolean {
	return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function hasAxChange(state: AppState): boolean {
	const summary = state.axChangeSummary;
	return summary !== undefined && summary.added + summary.removed + summary.changed > 0;
}

/**
 * The windows of a listing that are open: once it places windows on Spaces, one asked about and on none is a window
 * AppKit has just closed, still listed ordered out for a moment.
 */
function windowsOnSpaces(listed: readonly TopLevelWindow[]): readonly TopLevelWindow[] {
	const placed = listed.some((window) => window.space !== undefined);
	return placed ? listed.filter((window) => window.space !== undefined || window.spaceNotAsked === true) : listed;
}
