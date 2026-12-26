import { randomUUID } from "node:crypto";
import type {
	ComputerInterface,
	ElementQuery,
	HostCapabilities,
	InputDelivery,
	Point,
	StopStatusSource,
	SystemUiElement,
	SystemUiSnapshot,
	SystemUiSource,
	SystemUiTarget,
	UserPresence,
} from "@opencua/core";
import {
	ToolFailure,
	clickSystemUiPoint,
	createNativeSystemUiSource,
	describeQuery,
	describeUserStop,
	matchElements,
	readUserPresence,
	suggestNearMisses,
	systemUiActionShows,
	userPresentWouldRaise,
	withoutSecret,
} from "@opencua/core";
import { staleRef } from "./snapshot-refs.js";
import type { ToolResult } from "./tool-result.js";
import { refusalResult, textResult } from "./tool-result.js";

const TOKEN_TTL_MILLISECONDS = 120_000;
/** How long a pressed extra is given to show its menu or panel before the reply reads what is there. */
const SETTLE_MILLISECONDS = 350;
const DEFAULT_FIND_RESULTS = 5;
const MAX_NEAR_MISSES = 5;

/** The bundle id a host that restricts apps (OPENCUA_ALLOWED_BUNDLE_IDS) approves each target under. */
const APPROVAL_BUNDLE_IDS: Readonly<Record<SystemUiTarget, string>> = {
	menubar: "com.apple.controlcenter",
	dock: "com.apple.dock",
	controlcenter: "com.apple.controlcenter",
	notificationcenter: "com.apple.notificationcenterui",
	spotlight: "com.apple.spotlight",
};

/** The panels a press of a menu extra can open, read after such a press so the reply names the one to observe next. */
const PANELS: readonly SystemUiTarget[] = ["controlcenter", "notificationcenter", "spotlight"];

/** Test seams and the native defaults they replace. */
export interface SystemUiSeams {
	readonly source?: SystemUiSource;
	/** Whether the person is at the Mac, read right before each action that shows on their screen. */
	readonly presence?: () => UserPresence;
	readonly pointerClick?: (point: Point, button: "left" | "right") => Promise<void>;
	readonly settle?: (milliseconds: number) => Promise<void>;
	readonly probeHost?: () => HostCapabilities;
	readonly now?: () => number;
}

export interface SystemUiSessionOptions extends SystemUiSeams {
	readonly delivery: InputDelivery;
	readonly allowedBundleIds: readonly string[] | undefined;
	readonly probeHost: () => HostCapabilities;
	readonly stopSwitch?: StopStatusSource;
	/** Draws the agent's cursor where an action lands; without it nothing is drawn. */
	readonly cursor?: Pick<ComputerInterface, "glideScreenPointer" | "hideScreenPointer">;
}

interface Observation {
	readonly snapshot: SystemUiSnapshot;
	readonly issuedAt: number;
}

export interface SystemUiClick {
	readonly elementId?: number;
	readonly point?: Point;
	readonly button?: "left" | "right" | "middle";
}

function compact(element: SystemUiElement): Record<string, unknown> {
	const { id, role, label, value, kind, owner, actions, frame, subrole, identifier, parent, running, disabled } =
		withoutSecret(element);
	return {
		id,
		role,
		...(subrole === undefined ? {} : { subrole }),
		label,
		...(value === null ? {} : { value }),
		kind,
		owner,
		...(identifier === undefined ? {} : { identifier }),
		...(parent === undefined ? {} : { parent }),
		...(running === undefined ? {} : { running }),
		...(disabled === true ? { disabled } : {}),
		actions,
		frame: {
			x: Math.round(frame.x),
			y: Math.round(frame.y),
			width: Math.round(frame.width),
			height: Math.round(frame.height),
		},
	};
}

function contains(frame: SystemUiElement["frame"], point: Point): boolean {
	return (
		point.x >= frame.x && point.x < frame.x + frame.width && point.y >= frame.y && point.y < frame.y + frame.height
	);
}

function invalid(message: string): ToolFailure {
	return new ToolFailure(message, {
		code: "INVALID_ARGUMENT",
		delivery: "not_sent",
		retry: "safe",
		hint: "Nothing was sent. Observe the target again and name one of its elements.",
	});
}

/**
 * The menu bar, the Dock and the system's panels as targets of get_app_state, find_elements, click and
 * perform_secondary_action (see systemUiTargetOf). A read never shows anything. An action that opens or works system
 * UI on the person's screen runs in attended delivery, or in background delivery while they are away; while they are
 * at the Mac it is refused (USER_PRESENT_WOULD_RAISE) with nothing sent. A press of a menu item and a cancel always
 * run. The real pointer is used only for a point, or for an element that advertises no accessibility action, and only
 * under the same condition.
 */
export class SystemUiSession {
	private readonly source: SystemUiSource;
	private readonly presence: () => UserPresence;
	private readonly pointerClick: (point: Point, button: "left" | "right") => Promise<void>;
	private readonly settle: (milliseconds: number) => Promise<void>;
	private readonly now: () => number;
	private readonly tokens = new Map<string, Observation>();
	private tail: Promise<void> = Promise.resolve();
	private closed = false;

	constructor(private readonly options: SystemUiSessionOptions) {
		this.source = options.source ?? createNativeSystemUiSource();
		this.presence = options.presence ?? readUserPresence;
		this.pointerClick =
			options.pointerClick ?? ((point, button) => clickSystemUiPoint(point, button, options.delivery));
		this.settle =
			options.settle ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds).unref()));
		this.now = options.now ?? Date.now;
	}

	observe(target: SystemUiTarget, options: { readonly maxElements?: number } = {}): Promise<ToolResult> {
		return this.serial(async () => {
			const refusal = this.policyRefusal(target, false);
			if (refusal !== undefined) return refusal;
			const snapshot = await this.source.read(target, options);
			return textResult(JSON.stringify(this.observation(snapshot)));
		});
	}

	find(
		target: SystemUiTarget,
		query: ElementQuery,
		options: { readonly maxResults?: number; readonly maxElements?: number } = {},
	): Promise<ToolResult> {
		return this.serial(async () => {
			const refusal = this.policyRefusal(target, false);
			if (refusal !== undefined) return refusal;
			const snapshot = await this.source.read(
				target,
				options.maxElements === undefined ? {} : { maxElements: options.maxElements },
			);
			const matches = matchElements(snapshot.elements, query);
			const byId = new Map(snapshot.elements.map((element) => [element.id, element]));
			const listed = (id: number) => {
				const element = byId.get(id);
				if (element === undefined) return undefined;
				const { id: elementId, ...rest } = compact(element);
				return { element_index: String(elementId), ...rest };
			};
			return textResult(
				JSON.stringify({
					surface: target,
					found: matches.length > 0,
					query: describeQuery(query),
					matchCount: matches.length,
					matches: matches.slice(0, options.maxResults ?? DEFAULT_FIND_RESULTS).flatMap((match) => {
						const element = listed(match.element.id);
						return element === undefined ? [] : [{ ...element, matched_by: match.matchedBy, score: match.score }];
					}),
					...(matches.length > 0
						? {}
						: {
								nearMisses: suggestNearMisses(snapshot.elements, query, MAX_NEAR_MISSES).flatMap(
									(element) => listed(element.id) ?? [],
								),
							}),
					...this.context(snapshot),
					observation_token: this.issue(snapshot),
				}),
			);
		});
	}

	act(target: SystemUiTarget, token: string, elementId: number, action: string): Promise<ToolResult> {
		return this.serial(async () => {
			const snapshot = this.take(target, token);
			const refusal = this.policyRefusal(target, true);
			if (refusal !== undefined) return refusal;
			return await this.perform(snapshot, this.elementOf(snapshot, elementId), action);
		});
	}

	/**
	 * A click: on an element, its press over accessibility (AXShowMenu for a right click), else the real pointer at its
	 * centre; on a point, the real pointer there, which must lie in an observed element.
	 */
	click(target: SystemUiTarget, token: string, click: SystemUiClick): Promise<ToolResult> {
		return this.serial(async () => {
			const snapshot = this.take(target, token);
			const refusal = this.policyRefusal(target, true);
			if (refusal !== undefined) return refusal;
			if (target === "notificationcenter") {
				throw invalid(
					"Use perform_secondary_action with one action listed in notifications.items; clicks are unsafe.",
				);
			}
			if (click.button === "middle") throw invalid("system UI takes left and right clicks only");
			const button = click.button ?? "left";
			if (click.elementId !== undefined) {
				const element = this.elementOf(snapshot, click.elementId);
				const action = button === "right" ? "AXShowMenu" : "AXPress";
				if (element.actions.includes(action)) return await this.perform(snapshot, element, action);
				return await this.point(snapshot, element, centre(element.frame), button);
			}
			const point = click.point;
			if (point === undefined) throw invalid("click needs element_index, or x and y");
			const element = [...snapshot.elements].reverse().find((candidate) => contains(candidate.frame, point));
			if (element === undefined) {
				throw invalid(`(${point.x}, ${point.y}) lies in no element observed in ${target}`);
			}
			return await this.point(snapshot, element, point, button);
		});
	}

	close(): void {
		this.closed = true;
		this.tokens.clear();
		this.source.close();
	}

	private async perform(snapshot: SystemUiSnapshot, element: SystemUiElement, action: string): Promise<ToolResult> {
		const checkPresence = () =>
			this.requireAwayToShow(systemUiActionShows(element, action), `${action} on ${describe(element)}`, "system-ui");
		const away = checkPresence();
		const sent = { route: "accessibility", action };
		if (systemUiActionShows(element, action) && element.frame.width > 0 && element.frame.height > 0) {
			return await this.underCursor(centre(element.frame), () =>
				this.dispatch(snapshot, element, action, checkPresence, sent, away),
			);
		}
		return await this.dispatch(snapshot, element, action, checkPresence, sent, away);
	}

	/** Runs `act` with the drawn cursor on `point`: it is there before the action, and gone once the result is read. */
	private async underCursor(point: Point, act: () => Promise<ToolResult>): Promise<ToolResult> {
		try {
			await this.options.cursor?.glideScreenPointer?.(point);
			return await act();
		} finally {
			this.options.cursor?.hideScreenPointer?.();
		}
	}

	private async dispatch(
		snapshot: SystemUiSnapshot,
		element: SystemUiElement,
		action: string,
		checkPresence: () => boolean,
		sent: Record<string, unknown>,
		away: boolean,
	): Promise<ToolResult> {
		let refusal: ToolResult | undefined;
		const beforeDispatch = (): boolean => {
			refusal = this.policyRefusal(snapshot.target, true);
			if (refusal !== undefined) return false;
			checkPresence();
			return true;
		};
		if (snapshot.target === "notificationcenter") {
			const center = snapshot.notifications;
			const item = center?.items.find((item) =>
				item.actions.some((entry) => entry.element_index === String(element.id) && entry.action === action),
			);
			if (center?.status !== "open" || item === undefined) {
				throw invalid("Choose one observed element_index and action from notifications.items.");
			}
			await this.source.act(snapshot, element.id, action, beforeDispatch);
			if (refusal !== undefined) return refusal;
			return await this.outcome(snapshot, element, sent, away, item.id);
		}
		await this.source.act(snapshot, element.id, action, beforeDispatch);
		if (refusal !== undefined) return refusal;
		return await this.outcome(snapshot, element, sent, away);
	}

	private async point(
		snapshot: SystemUiSnapshot,
		element: SystemUiElement,
		point: Point,
		button: "left" | "right",
	): Promise<ToolResult> {
		const checkPresence = () => this.requireAwayToShow(true, `A pointer click on ${describe(element)}`, "pointer");
		checkPresence();
		return await this.underCursor(point, async () => {
			const refusal = this.policyRefusal(snapshot.target, true);
			if (refusal !== undefined) return refusal;
			const away = checkPresence();
			await this.pointerClick(point, button);
			return await this.outcome(snapshot, element, { route: "pointer", point }, away);
		});
	}

	/**
	 * Refuses, with nothing sent, an action that shows on the person's screen while they are at the Mac in background
	 * delivery. Answers whether it runs because they are away, for the reply to say so.
	 */
	private requireAwayToShow(shows: boolean, action: string, what: "system-ui" | "pointer"): boolean {
		if (!shows || this.options.delivery === "attended") return false;
		const presence = this.presence();
		if (presence.present) throw userPresentWouldRaise(action, presence, what);
		return true;
	}

	private async outcome(
		before: SystemUiSnapshot,
		element: SystemUiElement,
		sent: Record<string, unknown>,
		away: boolean,
		notificationId?: number,
	): Promise<ToolResult> {
		await this.settle(SETTLE_MILLISECONDS);
		const fresh = await this.source.read(before.target);
		const opened: SystemUiTarget[] = [];
		if (element.kind === "extra" && before.target === "menubar") {
			for (const panel of PANELS) {
				// This read replaces the panel's observation, so a token issued for the one before names nothing now.
				this.forget(panel);
				if ((await this.source.read(panel)).open === true) opened.push(panel);
			}
		}
		const changed =
			notificationId === undefined
				? opened.length > 0 || fresh.open !== before.open || facts(fresh.elements) !== facts(before.elements)
				: notificationGone(before, fresh, notificationId);
		return textResult(
			JSON.stringify({
				...this.observation(fresh),
				actionDispatched: true,
				effect: changed ? "observed_change" : "unverifiable",
				...(notificationId === undefined
					? {}
					: {
							notification_id: notificationId,
							notification_effect: changed ? "no_longer_observed" : "unverifiable",
						}),
				delivery: this.options.delivery,
				...sent,
				element: compact(element),
				...(away ? { user_away: true } : {}),
				...(opened.length === 0 ? {} : { open_panels: opened }),
			}),
		);
	}

	private observation(snapshot: SystemUiSnapshot): Record<string, unknown> {
		return {
			surface: snapshot.target,
			...this.context(snapshot),
			elements: snapshot.elements.map(compact),
			observation_token: this.issue(snapshot),
		};
	}

	private context(snapshot: SystemUiSnapshot): Record<string, unknown> {
		return {
			...(snapshot.frontApp === undefined ? {} : { front_app: snapshot.frontApp }),
			...(snapshot.open === undefined ? {} : { open: snapshot.open }),
			...(snapshot.notifications === undefined ? {} : { notifications: snapshot.notifications }),
			truncated: snapshot.truncated,
			...(snapshot.unanswered.length === 0 ? {} : { unanswered: snapshot.unanswered }),
			delivery: { mode: this.options.delivery },
		};
	}

	/** One token per target: a new observation of a target replaces the token of the one before. */
	private issue(snapshot: SystemUiSnapshot): string {
		this.forget(snapshot.target);
		const token = randomUUID();
		this.tokens.set(token, { snapshot, issuedAt: this.now() });
		return token;
	}

	private forget(target: SystemUiTarget): void {
		for (const [token, observation] of this.tokens) {
			if (observation.snapshot.target === target) this.tokens.delete(token);
		}
	}

	private take(target: SystemUiTarget, token: string): SystemUiSnapshot {
		const observation = this.tokens.get(token);
		this.tokens.delete(token);
		if (observation === undefined || observation.snapshot.target !== target) {
			throw staleRef(`the observation_token is not the newest observation of ${target}; observe ${target} again.`);
		}
		if (this.now() - observation.issuedAt >= TOKEN_TTL_MILLISECONDS) {
			throw staleRef(
				`the observation of ${target} is older than ${TOKEN_TTL_MILLISECONDS / 1000} s; observe it again.`,
			);
		}
		return observation.snapshot;
	}

	private elementOf(snapshot: SystemUiSnapshot, elementId: number): SystemUiElement {
		const element = snapshot.elements.find((candidate) => candidate.id === elementId);
		if (element === undefined) throw invalid(`element ${elementId} was not observed in ${snapshot.target}`);
		return element;
	}

	private policyRefusal(target: SystemUiTarget, mutation: boolean): ToolResult | undefined {
		if (this.closed) return refusalResult("system-ui-session-closed");
		const stop = this.options.stopSwitch?.status();
		if (stop?.stopped === true) return refusalResult("user-stopped", describeUserStop(stop));
		const allowed = this.options.allowedBundleIds;
		const bundleId = APPROVAL_BUNDLE_IDS[target];
		if (allowed !== undefined && !allowed.some((id) => id.trim().toLowerCase() === bundleId)) {
			return refusalResult("app-not-approved", `The host restricts apps; ${target} needs ${bundleId} approved.`);
		}
		const host = this.options.probeHost();
		if (!host.permissions.accessibility) return refusalResult("accessibility-permission-required");
		if (host.session.screenLocked) return refusalResult("screen-locked");
		if (mutation && host.session.onConsole !== true) {
			return refusalResult(
				"system-ui-unavailable",
				"This session does not own the console, so its system UI is not the one on screen.",
			);
		}
		return undefined;
	}

	private serial<T>(run: () => Promise<T>): Promise<T> {
		const result = this.tail.then(run);
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}

/** Evidence of absence, not a promise of dismissal. Closing the panel or changing another item proves nothing. */
function notificationGone(before: SystemUiSnapshot, fresh: SystemUiSnapshot, id: number): boolean {
	const previous = before.notifications;
	const current = fresh.notifications;
	if (
		previous?.status !== "open" ||
		current?.status !== "open" ||
		!fresh.open ||
		fresh.truncated ||
		fresh.unanswered.length > 0 ||
		current.groups.some((group) => group.item_ids.length === 0)
	) {
		return false;
	}
	const remaining = previous.items.filter((item) => item.id !== id);
	return JSON.stringify(remaining.map((item) => item.text)) === JSON.stringify(current.items.map((item) => item.text));
}

function centre(frame: SystemUiElement["frame"]): Point {
	return { x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) };
}

function describe(element: SystemUiElement): string {
	const { role, label, owner } = withoutSecret(element);
	return `${label === null ? role : `"${label}"`} (${owner})`;
}

function facts(elements: readonly SystemUiElement[]): string {
	return JSON.stringify(
		elements.map(({ role, label, value, actions, parent }) => [role, label, value, actions, parent]),
	);
}
