import { randomUUID } from "node:crypto";
import type {
	AXTreeElement,
	ControlStateSource,
	DisplaySpaceEntry,
	ElementQuery,
	GuardedComputerInterface,
	ListedWindow,
	Point,
} from "@opencua/core";
import {
	ToolFailure,
	captureDisplayJpegAsync,
	describeQuery,
	listWindows,
	matchElements,
	onlineDisplaysWithSpaces,
	ownerAtScreenPoint,
	personPointerPosition,
	resolveWindowScreenshotSize,
	screenCaptureAllowed,
	screenRectToScreenshot,
	suggestNearMisses,
	targetableWindows,
} from "@opencua/core";
import type { GuardedSession } from "./guarded-session.js";
import { staleRef } from "./snapshot-refs.js";
import type { ToolResult } from "./tool-result.js";
import { textResult } from "./tool-result.js";

/** This Mac's displays, drawn windows, pointer, hit test and display capture. */
export function nativeScreenSources(): ScreenSources {
	return {
		displays: onlineDisplaysWithSpaces,
		drawnWindows: () => listWindows({ onScreenOnly: true }),
		appWindowIds: (windows) => new Set(targetableWindows(windows).map((window) => window.id)),
		pointer: personPointerPosition,
		ownerAt: (point) => ownerAtScreenPoint(point.x, point.y),
		capture: (display, size) =>
			screenCaptureAllowed() ? captureDisplayJpegAsync(display.id, size.width, size.height, 72) : undefined,
	};
}

/** A host with no screen of its own (a test computer): every screen target is refused as unreadable. */
export const NO_SCREEN: ScreenSources = {
	displays: () => undefined,
	drawnWindows: () => undefined,
	pointer: () => ({ x: 0, y: 0 }),
	ownerAt: () => undefined,
};

/** The app window a screen point reached, observed through the app's own path: its token and the point in its pixels. */
export interface ScreenHandoff {
	readonly app: string;
	readonly token: string;
	readonly point: Point;
	readonly elements: readonly {
		readonly id: number;
		readonly role: string;
		readonly frame?: AXTreeElement["frame"];
	}[];
}

/**
 * Observe the window a screen point reached as its app (by pid and window id), so the action after it runs through that
 * app's own checks, and map the point into that observation's pixels. A refused observation comes back as it is.
 */
export async function handOffToWindow(
	session: GuardedSession,
	computer: Pick<GuardedComputerInterface, "getInputObservation">,
	hit: ScreenHit,
	point: Point,
): Promise<ScreenHandoff | ToolResult> {
	const app = String(hit.pid);
	const observed = await session.observe({
		app,
		windowId: hit.windowId,
		diffOnly: false,
		includeScreenshot: false,
		elementFormat: "json",
	});
	const text = observed.content.find((item) => item.type === "text");
	const payload: unknown = text === undefined ? undefined : JSON.parse(text.text);
	const token =
		typeof payload === "object" && payload !== null && "observation_token" in payload
			? payload.observation_token
			: undefined;
	// The viewport of the observation the token binds to: the click is checked against exactly this mapping.
	const viewport = computer.getInputObservation(hit.pid)?.screenshotViewport;
	if (observed.isError === true || typeof token !== "string" || viewport === undefined) return observed;
	const pixel = screenRectToScreenshot(
		{ ...point, width: 0, height: 0 },
		{ windowBounds: viewport.bounds, screenshotWidth: viewport.width, screenshotHeight: viewport.height },
	);
	const elements =
		typeof payload === "object" && payload !== null && "elements" in payload && Array.isArray(payload.elements)
			? (payload.elements as ScreenHandoff["elements"])
			: [];
	return { app, token, point: { x: pixel.x, y: pixel.y }, elements };
}

/** A whole display addressed like an app: "screen" is the one under the person's pointer, "screen:<id>" any display. */
export interface ScreenTarget {
	readonly displayId?: number;
}

export function screenTargetOf(app: string): ScreenTarget | undefined {
	const found = /^screen(?::(\d+))?$/.exec(app.trim().toLowerCase());
	if (found === null) return undefined;
	return found[1] === undefined ? {} : { displayId: Number(found[1]) };
}

type ScreenImage = { readonly data: Buffer; readonly width: number; readonly height: number };

export interface ScreenSources {
	readonly displays: () => readonly DisplaySpaceEntry[] | undefined;
	/** The windows drawn now, front to back, every layer (menu bar, Dock and panels included). */
	readonly drawnWindows: () => readonly ListedWindow[] | undefined;
	/**
	 * Which of those an app target can name: normal windows, the ones an app raises above them and macOS's permission
	 * requests. Without it, the normal ones.
	 */
	readonly appWindowIds?: (windows: readonly ListedWindow[]) => ReadonlySet<number>;
	/** Where the person's own pointer is, to pick the display they look at. */
	readonly pointer: () => Point;
	/** Who draws what is frontmost at a point: the system's hit test, which transparent windows do not stop. */
	readonly ownerAt: (point: Point) => { readonly pid: number; readonly windowIds: readonly number[] } | undefined;
	/** The display's pixels at `size`; undefined when they cannot be captured (no Screen Recording permission). */
	readonly capture?: (
		display: DisplaySpaceEntry,
		size: { readonly width: number; readonly height: number },
	) => ScreenImage | undefined | Promise<ScreenImage | undefined>;
	readonly now?: () => number;
}

/** A window drawn on the display, as an element: one an app target can name is kind "window", any other "system". */
export interface ScreenElement extends AXTreeElement {
	readonly kind: "window" | "system";
	/** An app window drawn above the normal ones (a palette, an alert): it may let clicks through to what is behind. */
	readonly raised: boolean;
	readonly windowId: number;
	readonly pid: number;
	readonly owner: string;
}

interface ScreenObservation {
	readonly controlStamp: string | undefined;
	readonly display: DisplaySpaceEntry;
	readonly elements: readonly ScreenElement[];
	readonly issuedAt: number;
}

interface ScreenOptions {
	readonly includeScreenshot?: boolean;
	readonly maxElements?: number;
}

/** Where a point on a screen leads: the app window frontmost under it. */
export interface ScreenHit {
	readonly pid: number;
	readonly windowId: number;
	readonly app: string;
}

const TOKEN_TTL_MILLISECONDS = 120_000;
const DEFAULT_FIND_RESULTS = 5;
const MAX_NEAR_MISSES = 5;

export const SCREEN_NOTE =
	"screen: a whole display as one surface. elements are the windows drawn on it, front to back; frames and x,y are global screen points (list_windows bounds; a display left of or above the main one has negative ones). click or scroll x,y with this token reaches the app window frontmost under the point through that app's own checks, and the reply carries that app's token for the next step. A point on the menu bar, the Dock or another system layer is refused: observe menubar or dock instead.";

function invalid(message: string, evidence?: Record<string, unknown>): ToolFailure {
	return new ToolFailure(message, {
		code: "INVALID_ARGUMENT",
		delivery: "not_sent",
		retry: "safe",
		hint: "Nothing was sent. Observe the screen again and give a point inside one of its app windows.",
		...(evidence === undefined ? {} : { evidence }),
	});
}

function contains(frame: AXTreeElement["frame"], point: Point): boolean {
	return (
		point.x >= frame.x && point.x < frame.x + frame.width && point.y >= frame.y && point.y < frame.y + frame.height
	);
}

function intersects(frame: AXTreeElement["frame"], display: DisplaySpaceEntry): boolean {
	return (
		frame.x < display.x + display.width &&
		frame.x + frame.width > display.x &&
		frame.y < display.y + display.height &&
		frame.y + frame.height > display.y
	);
}

function displayListing(display: DisplaySpaceEntry): Record<string, unknown> {
	return {
		id: display.id,
		main: display.isMain === true,
		bounds: { x: display.x, y: display.y, width: display.width, height: display.height },
		scale_factor: display.scaleFactor,
	};
}

function compact(element: ScreenElement): Record<string, unknown> {
	return {
		id: element.id,
		kind: element.kind,
		window_id: element.windowId,
		pid: element.pid,
		app: element.owner,
		title: element.label === element.owner ? "" : element.label,
		frame: element.frame,
	};
}

/**
 * Whole displays as targets of get_app_state, find_elements, click and scroll, beside the app windows they show. A read
 * lists the windows drawn on the display and, asked for, its pixels. A point action does not post to the screen: it
 * names the app window the system's hit test finds frontmost there, and the caller sends it through that app's own
 * guarded path, so a screen target never reaches what an app target could not.
 */
export class ScreenSession {
	private readonly tokens = new Map<string, ScreenObservation>();
	private readonly now: () => number;

	constructor(
		private readonly sources: ScreenSources,
		private readonly controlState?: ControlStateSource,
	) {
		this.now = sources.now ?? Date.now;
	}

	private controlStamp(): string | undefined {
		const state = this.controlState?.read();
		return state && `${state.mode}@${state.updatedAt}`;
	}

	/** One synchronous inventory per request. Never reuse this view for an action's hit test. */
	batchObserver(options: ScreenOptions) {
		let displays: readonly DisplaySpaceEntry[] | undefined;
		let windows: readonly ListedWindow[] | undefined;
		const seen = new Set<number>();
		return async (target: ScreenTarget): Promise<ToolResult> => {
			displays ??= this.sources.displays() ?? [];
			const display = this.displayFor(target, displays);
			if (seen.has(display.id)) throw invalid(`Display ${display.id} already appears in this observation.`);
			windows ??= this.sources.drawnWindows() ?? [];
			seen.add(display.id);
			return this.render(this.read(display, options.maxElements, windows), displays, options);
		};
	}

	async observe(target: ScreenTarget, options: ScreenOptions = {}): Promise<ToolResult> {
		return this.batchObserver(options)(target);
	}

	private async render(
		observation: ScreenObservation,
		displays: readonly DisplaySpaceEntry[],
		options: ScreenOptions,
	): Promise<ToolResult> {
		const token = this.issue(observation);
		let image: ScreenImage | "unavailable" | undefined;
		if (options.includeScreenshot === true) {
			try {
				image = await this.image(observation.display);
				if (!this.tokens.has(token)) throw staleRef("a newer observation superseded this screen capture.");
			} catch (error) {
				this.tokens.delete(token);
				throw error;
			}
		}
		const payload = {
			surface: `screen:${observation.display.id}`,
			display: displayListing(observation.display),
			other_displays: this.otherDisplays(observation.display, displays),
			elements: observation.elements.map(compact),
			...(image === undefined
				? {}
				: image === "unavailable"
					? { screenshot_unavailable: "screen-recording-permission" }
					: { image_scale: Number((image.width / observation.display.width).toFixed(4)) }),
			screen_note: SCREEN_NOTE,
			observation_token: token,
		};
		const text = textResult(JSON.stringify(payload));
		if (image === undefined || image === "unavailable") return text;
		return {
			content: [...text.content, { type: "image", data: image.data.toString("base64"), mimeType: "image/jpeg" }],
		};
	}

	async find(
		target: ScreenTarget,
		query: ElementQuery,
		options: { readonly maxResults?: number; readonly maxElements?: number } = {},
	): Promise<ToolResult> {
		const observation = this.read(this.displayFor(target), options.maxElements);
		const matches = matchElements(observation.elements, query);
		const byId = new Map(observation.elements.map((element) => [element.id, element]));
		const listed = (id: number) => {
			const element = byId.get(id);
			return element === undefined ? [] : [compact(element)];
		};
		return textResult(
			JSON.stringify({
				surface: `screen:${observation.display.id}`,
				found: matches.length > 0,
				query: describeQuery(query),
				matchCount: matches.length,
				matches: matches
					.slice(0, options.maxResults ?? DEFAULT_FIND_RESULTS)
					.flatMap((match) => listed(match.element.id).map((element) => ({ ...element, score: match.score }))),
				...(matches.length > 0
					? {}
					: {
							nearMisses: suggestNearMisses(observation.elements, query, MAX_NEAR_MISSES).flatMap((element) =>
								listed(element.id),
							),
						}),
				display: displayListing(observation.display),
				observation_token: this.issue(observation),
			}),
		);
	}

	/**
	 * The app window a point action on the screen reaches: the frontmost app window under `point`, as the system's hit
	 * test answers. Spends the token. Refused, with nothing sent, for a point outside the observed display, on no
	 * window, or on a system layer (the menu bar, the Dock, a panel).
	 */
	hit(target: ScreenTarget, token: string, point: Point): ScreenHit {
		const observation = this.take(target, token);
		const { display } = observation;
		const bounds = { x: display.x, y: display.y, width: display.width, height: display.height };
		if (!contains(bounds, point)) {
			throw invalid(
				`(${point.x}, ${point.y}) is outside display ${display.id} (${display.x},${display.y} ${display.width}x${display.height}); x and y are global screen points.`,
				{ display_id: display.id },
			);
		}
		const owner = this.sources.ownerAt(point);
		if (owner === undefined) {
			throw invalid(`Nothing answers accessibility at (${point.x}, ${point.y}) on display ${display.id}.`);
		}
		const drawn = this.drawnOn(display);
		// No window holds what answers there: the front app's menu bar, or a menu open over its window. Matching it to a
		// window of the same app by bounds would click that window through its own menu.
		const window = drawn.find(
			(candidate) =>
				candidate.kind === "window" &&
				candidate.pid === owner.pid &&
				owner.windowIds.includes(candidate.windowId) &&
				contains(candidate.frame, point),
		);
		if (window === undefined) {
			if (owner.windowIds.length > 0 && drawn.some((item) => item.pid === owner.pid && item.kind === "window")) {
				throw staleRef("the window changed under the pointer; observe the screen again.");
			}
			const name = drawn.find((candidate) => candidate.pid === owner.pid)?.owner ?? `pid ${owner.pid}`;
			throw invalid(
				`(${point.x}, ${point.y}) is on ${name}'s system layer (the menu bar, the Dock or a panel), not in an app window. Observe menubar or dock to act there.`,
				{ pid: owner.pid },
			);
		}
		const observed = observation.elements.find(
			(item) =>
				item.kind === "window" &&
				(!item.raised || item.windowId === window.windowId) &&
				contains(item.frame, point),
		);
		if (
			observed?.pid !== window.pid ||
			observed.windowId !== window.windowId ||
			observed.frame.x !== window.frame.x ||
			observed.frame.y !== window.frame.y ||
			observed.frame.width !== window.frame.width ||
			observed.frame.height !== window.frame.height
		) {
			throw staleRef("the window changed at this point or was not listed; observe the screen again before acting.");
		}
		return { pid: window.pid, windowId: window.windowId, app: window.owner };
	}

	private read(
		display: DisplaySpaceEntry,
		maxElements: number | undefined,
		windows?: readonly ListedWindow[],
	): ScreenObservation {
		const elements = this.drawnOn(display, windows);
		return {
			display,
			controlStamp: this.controlStamp(),
			elements: maxElements === undefined ? elements : elements.slice(0, maxElements),
			issuedAt: this.now(),
		};
	}

	private displayFor(target: ScreenTarget, displays = this.sources.displays()): DisplaySpaceEntry {
		if (displays === undefined || displays.length === 0) {
			throw new ToolFailure("The display layout could not be read on this host.", {
				code: "DISPLAYS_UNAVAILABLE",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Try again in a moment; list_displays reads the same layout.",
			});
		}
		if (target.displayId !== undefined) {
			const named = displays.find((display) => display.id === target.displayId);
			if (named === undefined) {
				throw invalid(
					`No online display has id ${target.displayId}; online displays: ${displays.map((display) => display.id).join(", ")}.`,
					{ online_display_ids: displays.map((display) => display.id) },
				);
			}
			return named;
		}
		const pointer = this.sources.pointer();
		return (
			displays.find((display) =>
				contains({ x: display.x, y: display.y, width: display.width, height: display.height }, pointer),
			) ??
			displays.find((display) => display.isMain === true) ??
			(displays[0] as DisplaySpaceEntry)
		);
	}

	private drawnOn(display: DisplaySpaceEntry, windows = this.sources.drawnWindows()): ScreenElement[] {
		const elements: ScreenElement[] = [];
		const appWindows = this.sources.appWindowIds?.(windows ?? []);
		for (const window of windows ?? []) {
			const frame = { ...window.bounds };
			if (
				window.onScreen === false ||
				window.alpha === 0 ||
				frame.width <= 1 ||
				frame.height <= 1 ||
				!intersects(frame, display)
			) {
				continue;
			}
			const owner = window.ownerName === "" ? `pid ${window.ownerPid}` : window.ownerName;
			elements.push({
				id: elements.length,
				role: "AXWindow",
				label: window.title === "" ? owner : window.title,
				value: owner,
				frame,
				actions: [],
				children: [],
				kind: window.layer === 0 || appWindows?.has(window.id) === true ? "window" : "system",
				raised: window.layer > 0,
				windowId: window.id,
				pid: window.ownerPid,
				owner,
			});
		}
		return elements;
	}

	private otherDisplays(
		shown: DisplaySpaceEntry,
		displays: readonly DisplaySpaceEntry[],
	): readonly Record<string, unknown>[] {
		return displays
			.filter((display) => display.id !== shown.id)
			.map((display) => ({ id: display.id, target: `screen:${display.id}`, ...displayListing(display) }));
	}

	private async image(display: DisplaySpaceEntry): Promise<ScreenImage | "unavailable"> {
		const captured = await this.sources.capture?.(
			display,
			resolveWindowScreenshotSize({ width: display.width, height: display.height }),
		);
		return captured ?? "unavailable";
	}

	private issue(observation: ScreenObservation): string {
		for (const [token, held] of this.tokens) {
			if (held.display.id === observation.display.id) this.tokens.delete(token);
		}
		const token = randomUUID();
		this.tokens.set(token, observation);
		return token;
	}

	private take(target: ScreenTarget, token: string): ScreenObservation {
		const observation = this.tokens.get(token);
		this.tokens.delete(token);
		if (
			observation === undefined ||
			(target.displayId !== undefined && observation.display.id !== target.displayId)
		) {
			throw staleRef("the observation_token is not the newest observation of this screen; observe it again.");
		}
		if (this.now() - observation.issuedAt >= TOKEN_TTL_MILLISECONDS) {
			throw staleRef(`the screen observation is older than ${TOKEN_TTL_MILLISECONDS / 1000} s; observe it again.`);
		}
		if (observation.controlStamp !== this.controlStamp()) {
			throw staleRef("control changed since this screen observation; observe the screen again.");
		}
		return observation;
	}
}
