import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ElementQuery, Point, Rect } from "@opencua/core";
import { matchElements } from "@opencua/core/light";
import type { WindowsDisplayInfo, WindowsDriver, WindowsWindowInfo } from "@opencua/core/windows";
import { z } from "zod/v4";
import { staleRef } from "./snapshot-refs.js";
import type { Execution, WindowsSession } from "./windows-session.js";

interface ScreenObservation {
	readonly token: string;
	readonly control: number;
	readonly sessionId: number | undefined;
	readonly issued: number;
	readonly display: WindowsDisplayInfo;
	readonly windows: readonly WindowsWindowInfo[];
	readonly listed: ReadonlySet<number>;
}

const desktopSession = z.object({ sessionId: z.int().nonnegative().lt(0xffff_ffff), interactive: z.boolean() });
const unknownDesktop = { status: "unknown" } as const;

// Only a driver without a probe can retain legacy screen access. A failed probe is not an opt-out.
async function probeDesktop(driver: WindowsDriver) {
	try {
		if (driver.desktopSession === undefined) return undefined;
		const { sessionId, interactive } = desktopSession.parse(await driver.desktopSession());
		return {
			status: sessionId > 0 && interactive ? "interactive" : "noninteractive",
			session_id: sessionId,
		} as const;
	} catch {
		return unknownDesktop;
	}
}

export async function desktopStatus(driver: WindowsDriver) {
	return (await probeDesktop(driver)) ?? unknownDesktop;
}

function screenSessionId(desktop: Awaited<ReturnType<typeof probeDesktop>>) {
	if (desktop === undefined) return undefined;
	if (desktop.status === "unknown") throw new Error("Cannot verify Windows desktop session");
	if (desktop.status === "noninteractive")
		throw new Error("Screen access unavailable in a noninteractive Windows session");
	return desktop.session_id;
}

const contains = (r: Rect, p: Point) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;

function checkPolicy() {
	if (process.env["OPENCUA_ALLOWED_BUNDLE_IDS"] !== undefined)
		throw new Error("Screen access restricted by app policy");
}

export function screenName(app: unknown): string | undefined {
	if (typeof app !== "string") return;
	const name = app.trim().toLowerCase();
	return /^screen(?::\d+)?$/.test(name) ? name : undefined;
}

/** A screen token is not an app token. Only an observed and still-frontmost window can receive a point. */
export class WindowsScreens {
	private sequence = 0;
	private readonly latest = new Map<number, { sequence: number; observation?: ScreenObservation }>();

	constructor(private readonly session: WindowsSession) {}

	async observe(
		target: string,
		screenshot: boolean,
		signal: AbortSignal,
		maxElements?: number,
		query?: ElementQuery,
		limit = 5,
	) {
		checkPolicy();
		signal.throwIfAborted();
		// Order requests before resolving the cursor alias, but only compare successful reads of the same display.
		const sequence = ++this.sequence;
		const control = this.session.controlVersion();
		const desktop = await probeDesktop(this.session.driver);
		signal.throwIfAborted();
		const sessionId = screenSessionId(desktop);
		if (control !== this.session.controlVersion()) throw staleRef("Control changed; observe this screen again");
		const displays = await this.session.computer.listDisplays();
		signal.throwIfAborted();
		const cursor = target === "screen" ? await this.session.computer.getCursorPosition() : undefined;
		signal.throwIfAborted();
		const display = displays.find((d) => (cursor ? contains(d, cursor) : target === `screen:${d.id}`));
		if (!display) throw new Error(`Display not found: ${target}`);
		let all: WindowsWindowInfo[];
		const images = [];
		if (screenshot) {
			const capture = await this.session.computer.captureDisplay(display, { format: "png" }, (window) =>
				this.session.assertReadable(window),
			);
			if (!capture) throw staleRef("Display changed during capture; observe again");
			const { image, windows } = capture;
			all = windows;
			images.push({ screenshotBase64: image.data.toString("base64"), screenshotMimeType: image.mimeType });
		} else all = await this.session.computer.windowsInRegion(display);
		const cursorPid = this.session.computer.cursorProcessId();
		const drawn = all.filter((w) => w.space !== "other" && !(w.cursorOverlay && w.processId === cursorPid));
		const windows = drawn.filter((w) => w.title && !this.session.readRefusal(w)).slice(0, maxElements);
		const elements = windows.map((window, id) => ({
			id,
			kind: "window",
			role: "AXWindow",
			window_id: window.id,
			pid: window.processId,
			app: window.bundleId ?? String(window.processId),
			title: window.title,
			label: window.title || window.bundleId || String(window.processId),
			value: window.bundleId ?? null,
			frame: window.bounds,
			actions: [],
			children: [],
		}));
		const matches = query ? matchElements(elements, query) : undefined;
		const returned = matches?.slice(0, limit).map(({ element, score }) => ({ ...elements[element.id], score }));
		const token = randomUUID();
		if (control !== this.session.controlVersion()) throw staleRef("Control changed; observe this screen again");
		// Keep hidden windows as blockers, not as selectable targets or disclosed metadata.
		const observation: ScreenObservation = {
			token,
			control,
			sessionId,
			issued: Date.now(),
			display,
			windows: drawn,
			listed: new Set((returned ?? elements).flatMap((w) => (w.window_id === undefined ? [] : [w.window_id]))),
		};
		signal.throwIfAborted();
		if ((this.latest.get(display.id)?.sequence ?? 0) > sequence)
			throw staleRef("A newer observation replaced this one; observe this screen again");
		this.latest.set(display.id, { sequence, observation });
		const base = {
			target,
			surface: `screen:${display.id}`,
			display,
			observation_token: token,
			images,
			...(images.length ? { image_scale: 1 } : {}),
			screen_note:
				"Use click or scroll with global physical x,y. Only the frontmost observed native window is eligible. Continue with its app token.",
		};
		if (!matches) return { ...base, windows, elements };
		return {
			...base,
			found: matches.length > 0,
			matchCount: matches.length,
			matches: returned,
		};
	}

	async act(target: string, token: string, request: Execution, signal: AbortSignal) {
		const entry = [...this.latest.values()].find((item) => item.observation?.token === token);
		if (!entry?.observation) throw staleRef("Observe this screen again");
		const sequence = entry.sequence;
		const observation = entry.observation;
		const { display, windows, issued, control } = observation;
		// Consume the token and drop its window inventory without letting an older pending read republish.
		this.latest.set(display.id, { sequence });
		checkPolicy();
		this.session.check(signal);
		const assertCurrent = () => {
			signal.throwIfAborted();
			if (control !== this.session.controlVersion() || this.latest.get(display.id)?.sequence !== sequence)
				throw staleRef("Observe this screen again");
			if ((target !== "screen" && target !== `screen:${display.id}`) || Date.now() - issued >= 120_000)
				throw staleRef("Screen token expired or belongs to another display");
		};
		assertCurrent();
		const desktop = await probeDesktop(this.session.driver);
		assertCurrent();
		if (screenSessionId(desktop) !== observation.sessionId)
			throw staleRef("Windows session changed; observe this screen again");
		const [step] = request.steps;
		if (
			request.steps.length !== 1 ||
			(step?.type !== "click" && step?.type !== "scroll") ||
			step.element_index !== undefined ||
			!("x" in step && "y" in step) ||
			typeof step.x !== "number" ||
			typeof step.y !== "number" ||
			!Number.isSafeInteger(step.x) ||
			!Number.isSafeInteger(step.y)
		)
			throw new Error("Screen input needs a click or scroll at integer global x,y");
		const point = { x: step.x, y: step.y };
		const { computer, driver } = this.session;
		if (!driver.screenHit || !driver.withScreenPoint || computer.delivery !== "background")
			throw new Error("Screen input requires native background hit testing");
		const expected = windows.find((w) => contains(w.bounds, point));
		if (!contains(display, point) || !expected || !observation.listed.has(expected.id))
			throw staleRef("Point outside the observed display or windows");
		const live = (await computer.listDisplays()).find((d) => d.id === display.id);
		assertCurrent();
		if (!isDeepStrictEqual(live, display)) throw staleRef("Display layout changed");
		const hit = await driver.screenHit(point, computer.cursorProcessId());
		assertCurrent();
		if (hit?.pid !== expected.processId || hit.windowId !== expected.id)
			throw staleRef("Screen point is covered, changed or not an application window");
		this.session.assertReadable(expected);
		if (driver.surfaces?.inputFor(hit.pid, hit.windowId)) throw new Error("Use the owned surface directly");
		const current = await this.session.resolve(hit.pid, hit.windowId);
		assertCurrent();
		if (
			current.bundleId !== expected.bundleId ||
			current.title !== expected.title ||
			!isDeepStrictEqual(current.bounds, expected.bounds)
		)
			throw staleRef("Observed window moved or was replaced");
		const record = await this.session.observe(hit.pid, hit.windowId);
		assertCurrent();
		if (!isDeepStrictEqual(record.state.windowBounds, expected.bounds)) throw staleRef("Window moved during handoff");
		const execution = { ...request, screenPoints: true, beforeDispatch: assertCurrent };
		return driver.withScreenPoint(
			expected,
			point,
			() => this.session.execute(record, execution, signal),
			() => computer.cursorProcessId(),
		);
	}
}
