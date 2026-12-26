import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { type Socket, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planMove } from "../../../vendor/cua-cursor-motion.js";
import {
	type CursorOwner,
	currentCursorHarness,
	currentCursorIdentity,
	currentCursorOwner,
	currentCursorPurpose,
} from "../../computer/cursor-scope.js";
import { taskHoldMilliseconds } from "../../computer/task-hold.js";
import type { Point, Rect } from "../../types/index.js";
import { cursorColor, validCursorIdentity } from "../cursor-colors.js";
import {
	CURSOR_MOTION_ENV,
	type CursorMotionConfig,
	cursorMotionFromEnvironment,
	parseCursorMotion,
} from "./cursor-motion-config.js";
import { parseCursorState, prepareCursorMotion } from "./cursor-motion.js";
import type { CursorState } from "./cursor-motion.js";
export type { CursorState } from "./cursor-motion.js";
import { setTimeout as delay } from "node:timers/promises";

/** "click" is an event rather than a lasting mode: the overlay ripples where the dot lands. */
export type PointerMode = "pointer" | "scroll" | "thinking" | "keyboard" | "click" | "drag";
export type ScrollDirection = "up" | "down" | "left" | "right";

export interface PointerOverlay {
	state?(options?: { readonly deadlineMs?: number }): Promise<CursorState | null>;
	set(point: Point, pid?: number, direct?: boolean): void;
	/** Already-paced input samples must not start another glide behind the real gesture. */
	track?(point: Point, pid?: number): void;
	/** Glide from `from` to `point` and resolve when the drawn cursor has arrived (bounded), so input follows the cursor. */
	glide?(point: Point, from: Point, pid?: number): Promise<void>;
	highlight(rect: Rect, pid?: number): void;
	/**
	 * Keep the window an app's agent works in marked (border and badge) until that app's cursor is hidden. With
	 * `windowId` the overlay follows that window itself: its border moves, resizes and is raised with it.
	 */
	frame?(rect: Rect, pid: number, windowId?: number): void;
	/**
	 * Outline the part of the marked window the agent reads or is about to act in (a pane read on its own, a matched
	 * control): a thin bracket outline inside the window's border that moves there from the last part it outlined and
	 * fades out by itself after a moment. `hide(pid)` takes it down with the border.
	 */
	region?(rect: Rect, pid: number): void;
	setMode(mode: PointerMode, pid?: number): void;
	setScrollMode?(direction: ScrollDirection, pid?: number): void;
	/**
	 * Keyboard mode that also says what the keys do ("Typing", "⌘S"): shown in the cursor's label, ahead of its
	 * purpose, until the cursor takes another mode or is hidden.
	 */
	setKeyboardMode?(intent: string, pid?: number): void;
	keyPress?(pid?: number): void;
	hide(pid?: number): void;
	close(): void;
	/**
	 * Resolves once every command sent so far, to every cursor identity, has reached its overlay or been given up, or
	 * after `deadlineMs`. A process on its way out awaits it after `close()`: its hides are queued, not yet delivered,
	 * and an exit would leave the cursors and borders drawn on the person's screen.
	 */
	flush?(deadlineMs: number): Promise<void>;
}

// A transport carries newline-terminated commands ("set x y\n", "highlight ...\n",
// "hide\n") to the overlay. The default transport talks to a persistent unix-socket
// daemon so the cursor survives across separate CLI commands (each opencua verb is
// its own short-lived process); tests inject a fake transport to capture commands.
export interface OverlayTransport {
	send(command: string, pid?: number, direct?: boolean): void;
	queryState?(options?: { readonly deadlineMs?: number }): Promise<CursorState | null>;
	/** Resolves once the commands sent so far are delivered or given up, or after `deadlineMs`. */
	flush?(deadlineMs: number): Promise<void>;
	close(): void;
}

/** Builds the transport for one cursor identity; motion is the overlay's resolved renderer configuration. */
export type OverlayTransportFactory = (
	identity?: string,
	owner?: CursorOwner,
	motion?: CursorMotionConfig,
) => OverlayTransport | undefined;

export const NOOP_POINTER_OVERLAY: PointerOverlay = {
	state(): Promise<CursorState | null> {
		return Promise.resolve(null);
	},
	set(): void {
		/* no-op */
	},
	highlight(): void {
		/* no-op */
	},
	setMode(): void {
		/* no-op */
	},
	hide(): void {
		/* no-op */
	},
	close(): void {
		/* no-op */
	},
};

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const overlayBinaryCandidatePaths: readonly string[] = [
	join(moduleDirectory, "../../../native/cursor-overlay"),
	join(moduleDirectory, "../../../../native/cursor-overlay"),
	join(moduleDirectory, "../../native/cursor-overlay"),
];

/** macOS sun_path holds 104 bytes including its terminator; a longer path is cut short when the daemon binds it. */
const MAX_SOCKET_PATH_BYTES = 103;

export function cursorOverlaySocketPath(identity?: string, directory: string = tmpdir(), shortRoot = "/tmp"): string {
	const key = validCursorIdentity(identity);
	const name = `ac-${createHash("sha256").update(key).digest("hex").slice(0, 24)}.sock`;
	const preferred = join(directory, name);
	if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
	// A long TMPDIR (a sandbox, CI, an agent's run directory) would leave the daemon listening on a cut name: no
	// command would reach it and every one would start another daemon. The fallback is short, and a directory only
	// this user can enter, so no other account can put a socket at the path first.
	return join(ownedDirectory(join(shortRoot, `opencua-${process.getuid?.() ?? 0}`)), name);
}

/** `path` as a directory this user owns and nobody else can enter; anything else there is refused, not used. */
function ownedDirectory(path: string): string {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	const uid = process.getuid?.();
	if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
		throw new Error(`${path} is not a private directory of this user; the agent cursor is not drawn`);
	}
	return path;
}
// The task's hold (see task-hold.ts): the cursor and the window's border stay up through the agent's thinking between
// calls instead of fading out and back in; the daemon still exits once the task is truly idle.
const overlayIdleSeconds = String(Math.ceil(taskHoldMilliseconds() / 1000));
// The daemon exits after that idle time, so a later command can find nobody listening again and
// must start a fresh one. Spawns are spaced by this much so the first command's retries (150 ms
// apart) never start duplicates while one daemon is still binding its socket.
const DAEMON_RESPAWN_GUARD_MILLISECONDS = 1_000;

export function createCursorOverlay(
	transportFactory?: OverlayTransportFactory,
	motion?: CursorMotionConfig | null,
): PointerOverlay {
	const environmentMotion = process.env[CURSOR_MOTION_ENV]?.trim();
	// Default the renderer, not the shared parser used by persisted CLI settings.
	const configuration = agentPaced(
		motion !== undefined
			? parseCursorMotion(motion)
			: environmentMotion === undefined || environmentMotion === ""
				? { style: "adaptive" as const }
				: cursorMotionFromEnvironment(),
	);
	const transportsByIdentity = new Map<string | undefined, OverlayTransport | undefined>();
	const pidsByIdentity = new Map<string | undefined, Set<number>>();
	// The purpose label each cursor shows now, by identity and then marker pid (undefined: the session's own cursor).
	const labelsByIdentity = new Map<string | undefined, Map<number | undefined, string>>();
	// What the keys of each cursor in keyboard mode do, keyed the same way; it leads that cursor's label.
	const keyboardIntentsByIdentity = new Map<string | undefined, Map<number | undefined, string>>();
	function keyboardIntents(): Map<number | undefined, string> {
		const identity = currentCursorIdentity();
		let intents = keyboardIntentsByIdentity.get(identity);
		if (intents === undefined) {
			intents = new Map<number | undefined, string>();
			keyboardIntentsByIdentity.set(identity, intents);
		}
		return intents;
	}
	const factory: OverlayTransportFactory =
		transportFactory ??
		((scopedIdentity, owner, configured) =>
			defaultSocketTransport(
				Date.now,
				spawn,
				configured,
				cursorOverlaySocketPath(scopedIdentity),
				connect,
				cursorColor(cursorColorIdentity(scopedIdentity, owner)),
			));

	function send(command: string, pid?: number, direct = false): void {
		const identity = currentCursorIdentity();
		if (pid !== undefined) {
			let pids = pidsByIdentity.get(identity);
			if (pids === undefined) {
				pids = new Set<number>();
				pidsByIdentity.set(identity, pids);
			}
			pids.add(pid);
		}
		if (!transportsByIdentity.has(identity)) {
			transportsByIdentity.set(identity, safeTransport(factory, identity, configuration));
		}
		let labels = labelsByIdentity.get(identity);
		if (labels === undefined) {
			labels = new Map<number | undefined, string>();
			labelsByIdentity.set(identity, labels);
		}
		const transport = transportsByIdentity.get(identity);
		try {
			if (command === "hide\n") {
				// Hiding the cursor drops its label in the overlay too.
				labels.delete(pid);
				keyboardIntents().delete(pid);
			} else {
				const label = overlayLabel(
					currentCursorHarness(),
					currentCursorOwner()?.agentName,
					keyboardIntents().get(pid),
					currentCursorPurpose(),
				);
				if (label !== labels.get(pid)) {
					if (label === undefined) labels.delete(pid);
					else labels.set(pid, label);
					transport?.send(label === undefined ? "label\n" : `label ${label}\n`, pid);
				}
			}
			transport?.send(command, pid, direct);
		} catch {
			/* best-effort overlay */
		}
	}

	const lastGlides = new WeakMap<OverlayTransport, { readonly at: number; readonly started: Promise<void> }>();

	/**
	 * Resolves once the overlay's process is up, so that a glide is timed from when it starts. The first glide waits, and
	 * one after a pause as long as the overlay's idle exit; in between it takes a command within a few milliseconds. A
	 * glide that begins while the first still waits shares that wait, so its click does not go out ahead of the cursor.
	 */
	async function overlayStarted(): Promise<void> {
		const transport = transportsByIdentity.get(currentCursorIdentity());
		if (transport?.flush === undefined) return;
		const at = performance.now();
		const last = lastGlides.get(transport);
		const started =
			last !== undefined && at - last.at < taskHoldMilliseconds()
				? last.started
				: transport.flush(OVERLAY_START_WAIT_MILLISECONDS);
		lastGlides.set(transport, { at, started });
		await started;
	}

	return {
		state(options?: { readonly deadlineMs?: number }): Promise<CursorState | null> {
			const identity = currentCursorIdentity();
			if (!transportsByIdentity.has(identity)) {
				transportsByIdentity.set(identity, safeTransport(factory, identity, configuration));
			}
			const transport = transportsByIdentity.get(identity);
			if (transport === undefined) return Promise.resolve(null);
			// State queries bypass pending sends, so acknowledgement does not guarantee queue ordering.
			return transport.queryState?.(options) ?? Promise.resolve(null);
		},
		set(point: Point, pid?: number, direct?: boolean): void {
			send(`set ${Math.round(point.x)} ${Math.round(point.y)}\n`, pid, direct);
		},
		async glide(point: Point, from: Point, pid?: number): Promise<void> {
			// With motion on, `from` rides along so a cursor not yet shown glides in from there instead of popping up.
			send(
				configuration === undefined
					? `set ${Math.round(point.x)} ${Math.round(point.y)}\n`
					: `set ${Math.round(point.x)} ${Math.round(point.y)} ${Math.round(from.x)} ${Math.round(from.y)}\n`,
				pid,
			);
			await overlayStarted();
			// Motion off (configuration undefined) draws the cursor in place: there is nothing to wait for.
			if (configuration !== undefined) await delay(glideWaitMilliseconds(configuration, from, point));
		},
		track(point: Point, pid?: number): void {
			send(`track ${Math.round(point.x)} ${Math.round(point.y)}\n`, pid, true);
		},
		highlight(rect: Rect, pid?: number): void {
			send(
				`highlight ${Math.round(rect.x)} ${Math.round(rect.y)} ${Math.round(rect.width)} ${Math.round(rect.height)}\n`,
				pid,
			);
		},
		frame(rect: Rect, pid: number, windowId?: number): void {
			const bounds = `${Math.round(rect.x)} ${Math.round(rect.y)} ${Math.round(rect.width)} ${Math.round(rect.height)}`;
			send(windowId === undefined ? `frame ${bounds}\n` : `frame ${bounds} ${windowId}\n`, pid);
		},
		region(rect: Rect, pid: number): void {
			send(
				`region ${Math.round(rect.x)} ${Math.round(rect.y)} ${Math.round(rect.width)} ${Math.round(rect.height)}\n`,
				pid,
			);
		},
		setMode(mode: PointerMode, pid?: number): void {
			if (mode !== "keyboard") keyboardIntents().delete(pid);
			send(`mode ${mode}\n`, pid);
		},
		setScrollMode(direction: ScrollDirection, pid?: number): void {
			keyboardIntents().delete(pid);
			send(`mode scroll ${direction}\n`, pid);
		},
		setKeyboardMode(intent: string, pid?: number): void {
			keyboardIntents().set(pid, intent);
			send("mode keyboard\n", pid);
		},
		keyPress(pid?: number): void {
			send("mode keypress\n", pid);
		},
		hide(pid?: number): void {
			send("hide\n", pid);
		},
		close(): void {
			for (const [identity, pids] of pidsByIdentity) {
				for (const pid of pids) {
					try {
						transportsByIdentity.get(identity)?.send("hide\n", pid);
					} catch {
						/* best-effort overlay */
					}
				}
			}
			labelsByIdentity.clear();
			keyboardIntentsByIdentity.clear();
			// Transports are kept (closing them is a no-op), so flush() can still wait for the hides queued here.
			// Intentionally does NOT stop the daemon — it is shared across commands and
			// self-terminates on its idle timeout. Closing here would kill the cursor
			// the moment a single verb's process exits (the original "never showed" bug).
			for (const transport of new Set(transportsByIdentity.values())) {
				try {
					transport?.close();
				} catch {
					/* shared daemon outlives this command */
				}
			}
		},
		async flush(deadlineMs: number): Promise<void> {
			await Promise.all(
				[...new Set(transportsByIdentity.values())].map((transport) => transport?.flush?.(deadlineMs)),
			);
		},
	};
}

/**
 * Whose color a cursor and the border of its window are drawn in. A window is held by one session or one worker at a
 * time (see WindowClaims), and each holder draws in one color: a worker's cursor, which has an owner, in the worker's
 * own, and every other cursor of this process (the per-app cursors of a parallel batch) in the session's.
 */
export function cursorColorIdentity(identity: string | undefined, owner: CursorOwner | undefined): string | undefined {
	return owner === undefined ? undefined : identity;
}

/**
 * A cursor's label as one command line: whose hands it is (the harness, then a worker's name), what its keys do, then
 * its purpose, as in "OmO · painter · draw row 7". The overlay cuts a long label at its end, so who it is stays shown.
 * Control and format characters (a newline would end the command) become spaces.
 */
function overlayLabel(
	harness: string | undefined,
	worker: string | undefined,
	keyboardIntent: string | undefined,
	purpose: string | undefined,
): string | undefined {
	const label = [harness, worker, keyboardIntent, purpose]
		.map((part) => part?.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim())
		.filter((part) => part !== undefined && part !== "")
		.join(" · ");
	return label === "" ? undefined : label;
}

function safeTransport(
	factory: OverlayTransportFactory,
	identity: string | undefined,
	motion: CursorMotionConfig | undefined,
): OverlayTransport | undefined {
	try {
		return factory(identity, currentCursorOwner(), motion);
	} catch {
		return undefined;
	}
}

/**
 * How long the drawn cursor takes to reach a target when the configuration names no duration. Each action waits
 * for the cursor to arrive before its input goes out, so this sets the floor of every click; the glide stays
 * visible without slowing the agent the way a human-paced (Fitts) glide of 300 to 450 ms did.
 */
export const AGENT_GLIDE_MILLISECONDS = 67;

/** A motion with no explicit duration glides at agent pace; an explicit duration or fixed timing is kept. */
export function agentPaced(motion: CursorMotionConfig | undefined): CursorMotionConfig | undefined {
	if (motion === undefined || motion.glideDurationMs !== undefined || motion.timing === "fixed") return motion;
	return { ...motion, glideDurationMs: AGENT_GLIDE_MILLISECONDS };
}

/** The longest an action waits for the overlay's process to start; it listened after 250 to 400 ms when measured. */
const OVERLAY_START_WAIT_MILLISECONDS = 700;

/** The longest an action waits for the drawn cursor to reach its target. */
export const GLIDE_WAIT_CAP_MILLISECONDS = 450;

/** How long the planned glide from `from` to `to` takes, capped so a far move never stalls input. */
export function glideWaitMilliseconds(motion: CursorMotionConfig, from: Point, to: Point): number {
	if (Math.hypot(to.x - from.x, to.y - from.y) < 2) return 0;
	const planned = planMove(motion, { from, to, reducedMotion: false }).arrivalT * 1000;
	return Math.min(GLIDE_WAIT_CAP_MILLISECONDS, Math.max(0, Math.round(planned)));
}

export function overlayBinaryPath(): string | undefined {
	return overlayBinaryCandidatePaths.find((candidate) => existsSync(candidate));
}

// Default transport: send each command over a short-lived connection to the shared
// overlay daemon, spawning the daemon (detached) whenever no one is listening.
/** Opens the overlay daemon socket; only the path form of net.connect is used. */
export type ConnectOverlaySocket = (path: string) => Socket;

export type SpawnOverlayProcess = (
	command: string,
	args: readonly string[],
	options: { readonly detached: boolean; readonly stdio: "ignore" },
) => {
	on(event: "error", listener: (error: Error) => void): unknown;
	unref(): void;
};

export function defaultSocketTransport(
	now: () => number = Date.now,
	spawnProcess: SpawnOverlayProcess = spawn,
	motion?: CursorMotionConfig,
	socketPath = cursorOverlaySocketPath(),
	connectSocket: ConnectOverlaySocket = connect,
	color?: string,
): Required<OverlayTransport> {
	let lastSpawnAt = Number.NEGATIVE_INFINITY;
	// A binary that cannot be executed (ENOENT/EACCES) will not become executable by retrying every
	// second, so one failure turns daemon spawning off; the overlay then stays a silent no-op.
	let spawnFailed = false;
	async function queryState(options?: { readonly deadlineMs?: number }): Promise<CursorState | null> {
		const budget = options?.deadlineMs;
		if (budget !== undefined && (!Number.isFinite(budget) || budget <= 0)) return null;
		const deadline = budget === undefined ? undefined : Date.now() + budget;
		for (let attempt = 0; attempt <= 2; attempt += 1) {
			const remaining = deadline === undefined ? undefined : deadline - Date.now();
			if (remaining !== undefined && remaining <= 0) return null;
			const attemptTimeout = remaining === undefined ? 2_000 : Math.min(2_000, remaining);
			try {
				return await querySocketState(socketPath, attemptTimeout, connectSocket);
			} catch {
				if (attempt < 2) {
					const remainingAfterAttempt = deadline === undefined ? undefined : deadline - Date.now();
					// A retry at the deadline cannot start. Don't spend the remaining budget waiting for it.
					const retryDelay = 150;
					if (remainingAfterAttempt !== undefined && remainingAfterAttempt <= retryDelay) return null;
					await new Promise<void>((resolve) => setTimeout(resolve, retryDelay));
				}
			}
		}
		return null;
	}

	function ensureDaemon(): void {
		if (spawnFailed) {
			return;
		}
		const time = now();
		if (time - lastSpawnAt < DAEMON_RESPAWN_GUARD_MILLISECONDS) {
			return;
		}
		lastSpawnAt = time;
		const binaryPath = overlayBinaryPath();
		if (binaryPath === undefined) {
			return;
		}
		try {
			const child = spawnProcess(
				binaryPath,
				["--socket", socketPath, "--idle", overlayIdleSeconds, ...(color === undefined ? [] : ["--color", color])],
				{
					detached: true,
					stdio: "ignore",
				},
			);
			// Spawn failures such as ENOENT arrive asynchronously as an 'error' event; without a listener
			// Node rethrows it as an uncaught exception and takes the whole server down.
			child.on("error", (error: Error) => {
				if (!spawnFailed) {
					spawnFailed = true;
					process.stderr.write(`opencua: cursor overlay unavailable, continuing without it: ${error.message}\n`);
				}
			});
			child.unref();
		} catch {
			/* unavailable overlay is non-fatal */
		}
	}

	function deliver(command: string, attempt: number, finished?: () => void, direct = false): void {
		let socket: ReturnType<typeof connect>;
		try {
			socket = connectSocket(socketPath);
		} catch {
			ensureDaemon();
			finished?.();
			return;
		}
		let retrying = false;
		const moveWithoutTrajectory = (): void => {
			deliver(command.replace(/set (-?\d+) (-?\d+) .*\n$/, "set $1 $2\n"), attempt, finished, true);
		};
		socket.on("close", () => {
			if (!retrying) {
				finished?.();
			}
		});
		socket.on("connect", () => {
			if (!direct && motion !== undefined && /^(?:pid \d+ )?set /.test(command)) {
				retrying = true;
				socket.setTimeout(2_000, () => socket.destroy(new Error("Cursor overlay state request timed out")));
				void prepareCursorMotion(socket, command, motion).then(
					(prepared) => {
						retrying = false;
						socket.end(prepared);
					},
					(error: unknown) => {
						process.stderr.write(
							`opencua: cursor motion unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
						);
						moveWithoutTrajectory();
						socket.destroy();
					},
				);
				return;
			}
			try {
				socket.write(command);
				socket.end();
			} catch {
				/* socket failure is handled by its error event */
			}
		});
		socket.on("error", () => {
			if (retrying) return;
			// No daemon listening yet — start one and retry briefly so the very first
			// command still lands once the daemon has bound its socket.
			try {
				socket.destroy();
			} catch {
				/* continue daemon startup after a failed destroy */
			}
			ensureDaemon();
			if (attempt < 2) {
				retrying = true;
				setTimeout(() => deliver(command, attempt + 1, finished, direct), 150);
			}
		});
	}

	const pending: Array<{ readonly command: string; readonly direct: boolean }> = [];
	let sending = false;
	/** Flushes waiting for the queue to run dry. */
	const drained = new Set<() => void>();
	function sendNext(): void {
		const next = pending.shift();
		if (next === undefined) {
			sending = false;
			for (const resolve of drained) resolve();
			drained.clear();
			return;
		}
		deliver(next.command, 0, sendNext, next.direct);
	}

	return {
		queryState,
		send(command: string, pid?: number, direct = false): void {
			// Only already-paced samples bypass motion planning, not ordinary app moves.
			const directUpdate = direct;
			const directCommand = directUpdate ? command.replace(/^set /, "set-direct ") : command;
			const scoped = pid === undefined ? directCommand : `pid ${pid} ${directCommand}`;
			pending.push({ command: scoped, direct: directUpdate });
			if (!sending) {
				sending = true;
				sendNext();
			}
		},
		flush(deadlineMs: number): Promise<void> {
			if (!sending) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const done = (): void => {
					clearTimeout(deadline);
					drained.delete(done);
					resolve();
				};
				const deadline = setTimeout(done, deadlineMs);
				drained.add(done);
			});
		},
		close(): void {
			/* shared daemon outlives this transport */
		},
	};
}

function querySocketState(
	socketPath: string,
	timeoutMs: number,
	connectSocket: ConnectOverlaySocket,
): Promise<CursorState> {
	return new Promise((resolve, reject) => {
		const socket = connectSocket(socketPath);
		let response = "";
		const timeout = setTimeout(() => socket.destroy(new Error("Cursor overlay state request timed out")), timeoutMs);
		const cleanup = (): void => {
			clearTimeout(timeout);
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("end", onEnd);
		};
		const onError = (error: Error): void => {
			cleanup();
			reject(error);
		};
		const onEnd = (): void => onError(new Error("Cursor overlay closed before returning its state"));
		const onData = (chunk: Buffer): void => {
			response += chunk.toString("utf8");
			if (response.length > 4096) {
				onError(new Error("Cursor overlay state exceeds 4096 bytes"));
				return;
			}
			const newline = response.indexOf("\n");
			if (newline < 0) {
				return;
			}
			cleanup();
			try {
				resolve(parseCursorState(response.slice(0, newline)));
			} catch (error) {
				reject(error);
			}
		};
		socket.on("data", onData);
		socket.once("error", onError);
		socket.once("end", onEnd);
		socket.once("connect", () => socket.end("state\n"));
	});
}
