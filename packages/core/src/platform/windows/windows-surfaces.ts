import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertInputMayContinue, currentInputScope } from "../../computer/input-scope.js";
import { blockedUrl } from "../../permission/url-blocklist.js";
import type { Rect } from "../../types/index.js";
import { WindowsSurfaceInput } from "./windows-surface-input.js";

const executable = fileURLToPath(
	new URL("../../../dist/native/windows/OpenCuaSurface/OpenCuaSurface.exe", import.meta.url),
);
const boardUrl = new URL("../../../native/surface-pages/board.html", import.meta.url).href;
type Helper = ChildProcessByStdio<Writable, Readable, null>;
type Launch = (profile: string) => Helper;

interface OpenRequest {
	readonly url: string;
	readonly title: string;
	readonly frame: Rect;
	readonly pointers?: "single" | "multi";
}

function launchSurface(profile: string): Helper {
	if (!existsSync(executable)) {
		throw new Error("Missing OpenCuaSurface.exe. Build @opencua/core build:windows-surface on Windows first.");
	}
	return spawn(executable, [profile, boardUrl], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
}

function checkedUrl(input: string, blocklist: readonly string[]): string {
	const board = input === "opencua:board";
	if (!board && !/^https?:\/\//i.test(input.trim())) throw new Error("Expected an absolute HTTP(S) URL");
	const url = new URL(board ? boardUrl : input);
	if (!board && (!/^https?:$/.test(url.protocol) || url.username || url.password)) {
		throw new Error("Surface URL must be http(s) without credentials or opencua:board");
	}
	if (blockedUrl(input.trim(), blocklist) || blockedUrl(url.href, blocklist)) throw new Error("Surface URL blocked");
	return url.href;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

type Pending = {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
};

/** A private pipe to the exact process we started. A PID from disk or a client never grants ownership. */
class SurfacePipe {
	readonly child: Helper;
	readonly done: Promise<void>;
	onClosed?: () => Promise<void>;
	private readonly pending = new Map<number, Pending>();
	private next = 1;
	private closing = false;

	constructor(launch: Launch, onExit: () => void) {
		const profile = mkdtempSync(join(tmpdir(), "opencua-webview-"));
		try {
			this.child = launch(profile);
		} catch (error) {
			rmSync(profile, { recursive: true, force: true });
			throw error;
		}
		const child = this.child;
		const lines = createInterface({ input: child.stdout });
		const crash = (error: Error) => {
			this.rejectAll(error);
			this.stop();
		};
		this.done = new Promise<void>((resolve) => {
			child.once("close", () => {
				this.closing = true;
				lines.close();
				this.rejectAll(new Error("Owned WebView2 surface closed"));
				onExit();
				resolve();
			});
		}).then(async () => {
			// A failed profile deletion must not keep a dead HWND reserved, or vice versa.
			try {
				await this.onClosed?.();
			} finally {
				await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
			}
		});
		// Cleanup may also run when the native window closes independently of any active RPC.
		void this.done.catch((error) => process.stderr.write(`Windows surface cleanup failed: ${String(error)}\n`));
		child.once("error", crash);
		child.stdin.on("error", crash);
		lines.on("error", crash);
		lines.on("line", (line) => {
			let reply: unknown;
			try {
				reply = JSON.parse(line);
			} catch {
				return crash(new Error("Invalid WebView2 helper reply"));
			}
			if (!record(reply) || typeof reply["id"] !== "number") return crash(new Error("Missing WebView2 reply id"));
			const item = this.pending.get(reply["id"]);
			if (!item) return crash(new Error("Unexpected WebView2 reply id"));
			clearTimeout(item.timer);
			this.pending.delete(reply["id"]);
			if (typeof reply["error"] === "string") item.reject(new Error(reply["error"]));
			else if ("result" in reply) item.resolve(reply["result"]);
			else item.reject(new Error("Missing WebView2 result"));
		});
	}

	request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
		if (this.closing) return Promise.reject(new Error("Owned surface closed"));
		const id = this.next++;
		const line = `${JSON.stringify({ id, method, params })}\n`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => {
					this.rejectAll(new Error(`WebView2 ${method} timed out`));
					this.stop();
				},
				method === "open" || method === "navigate" ? 20_000 : 8_000,
			);
			this.pending.set(id, { resolve, reject, timer });
			this.child.stdin.write(line);
		});
	};

	private rejectAll(error: Error) {
		for (const item of this.pending.values()) {
			clearTimeout(item.timer);
			item.reject(error);
		}
		this.pending.clear();
	}

	stop() {
		if (this.closing) return;
		this.closing = true;
		this.rejectAll(new Error("Owned surface closed"));
		// The helper gives WebView2 three seconds to release an isolated profile.
		const timer = setTimeout(() => this.child.kill(), 4500);
		this.child.once("close", () => clearTimeout(timer));
		this.child.stdin.end();
	}
}

interface Surface {
	readonly pipe: SurfacePipe;
	readonly windowId: number;
	readonly input: WindowsSurfaceInput;
}

export class WindowsSurfaces {
	private readonly pipes = new Set<SurfacePipe>();
	private readonly active = new Map<number, Surface>();
	private readonly retired = new Set<number>();
	private closed = false;

	constructor(
		private readonly launch: Launch = launchSurface,
		private readonly urlBlocklist: readonly string[] = [],
	) {}

	available() {
		return this.launch !== launchSurface || existsSync(executable);
	}

	pids() {
		return [...this.active.keys()];
	}

	windowId(pid: number) {
		return this.active.get(pid)?.windowId;
	}

	async open(input: OpenRequest, signal: AbortSignal, onClosed?: (pid: number, windowId: number) => Promise<void>) {
		if (this.closed) throw new Error("Windows surface session closed");
		signal.throwIfAborted();
		const url = checkedUrl(input.url, this.urlBlocklist);
		const { x, y, width, height } = input.frame;
		if (
			![x, y, width, height].every(Number.isSafeInteger) ||
			width < 200 ||
			height < 150 ||
			width > 7680 ||
			height > 4320 ||
			Math.abs(x) > 32767 ||
			Math.abs(y) > 32767
		) {
			throw new Error("Invalid Windows surface frame");
		}
		const pipe: SurfacePipe = new SurfacePipe(this.launch, () => {
			const pid = pipe.child.pid;
			if (pid !== undefined && this.active.get(pid)?.pipe === pipe) {
				this.active.delete(pid);
				this.retired.add(pid);
			}
		});
		this.pipes.add(pipe);
		const remove = () => this.pipes.delete(pipe);
		void pipe.done.then(remove, remove);
		const cancel = () => pipe.stop();
		signal.addEventListener("abort", cancel, { once: true });
		try {
			const ready = await pipe.request("open", {
				url,
				title: input.title,
				frame: input.frame,
				blocked: this.urlBlocklist,
			});
			signal.throwIfAborted();
			const pid = pipe.child.pid;
			if (
				this.closed ||
				pipe.child.exitCode !== null ||
				pipe.child.signalCode !== null ||
				!pid ||
				!record(ready) ||
				ready["pid"] !== pid ||
				typeof ready["windowId"] !== "number" ||
				!Number.isSafeInteger(ready["windowId"]) ||
				ready["windowId"] <= 0 ||
				this.active.has(pid) ||
				this.retired.has(pid)
			) {
				throw new Error("Invalid Windows surface identity");
			}
			const windowId = ready["windowId"];
			const mode = input.pointers ?? (url === boardUrl ? "multi" : "single");
			if (onClosed) pipe.onClosed = () => onClosed(pid, windowId);
			this.active.set(pid, { pipe, windowId, input: new WindowsSurfaceInput(pipe.request, mode) });
			return { pid, windowId, title: input.title, pointers: mode };
		} catch (error) {
			pipe.stop();
			await pipe.done;
			throw error;
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}

	/** Validate during batch preflight. Only the original pipe can perform the navigation. */
	prepareNavigation(pid: number, windowId: number, destination: string) {
		const surface = this.active.get(pid);
		if (!surface || surface.windowId !== windowId) throw new Error("Expected an owned WebView2 window");
		const url = checkedUrl(destination, this.urlBlocklist);
		return async () => {
			const scope = currentInputScope();
			assertInputMayContinue(scope);
			if (scope?.target?.pid !== pid || scope.target.windowId !== windowId || this.active.get(pid) !== surface)
				throw new Error("Navigation target changed");
			const result = await surface.pipe.request("navigate", { url });
			if (!record(result) || result["windowId"] !== windowId || result["navigated"] !== true)
				throw new Error("WebView2 did not confirm navigation");
		};
	}

	/** Retired children must not fall through to generic Win32 delivery if Windows reuses a PID. */
	inputFor(pid: number, windowId?: number): WindowsSurfaceInput | undefined {
		if (this.retired.has(pid)) throw new Error("Owned surface closed; observe a new target");
		const surface = this.active.get(pid);
		if (surface && windowId !== undefined && surface.windowId !== windowId) throw new Error("Owned window mismatch");
		return surface?.input;
	}

	async listen(pid: number, durationMs: number, signal: AbortSignal) {
		const surface = this.active.get(pid);
		if (!surface) throw new Error("No owned surface for this PID");
		const start = performance.now();
		let playing = false;
		for (;;) {
			signal.throwIfAborted();
			const audio = await surface.pipe.request("audio", {});
			if (!record(audio) || typeof audio["playing"] !== "boolean") throw new Error("Invalid surface audio state");
			playing ||= audio["playing"];
			const remaining = durationMs - (performance.now() - start);
			if (remaining <= 0) return { playing, durationMs, source: "WebView2.IsDocumentPlayingAudio" };
			await delay(Math.min(100, remaining), undefined, { signal });
		}
	}

	async close(pid: number) {
		const surface = this.active.get(pid);
		if (!surface) throw new Error("No owned surface for this PID");
		this.retired.add(pid);
		this.active.delete(pid);
		surface.pipe.stop();
		await surface.pipe.done;
		return surface.windowId;
	}

	async dispose() {
		this.closed = true;
		for (const pipe of this.pipes) pipe.stop();
		await Promise.all([...this.pipes].map((pipe) => pipe.done));
	}
}
