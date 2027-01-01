import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInInputScope } from "../../computer/input-scope.js";
import type { InputDelivery, ScrollOptions } from "../../types/index.js";
import { PowerShellWindowsDriver } from "./windows-driver.js";
import { parseWindowsKeyChord } from "./windows-keycodes.js";
import { WindowsStopSwitch } from "./windows-stop.js";

interface Request {
	id: number;
	method: string;
	params: {
		pid?: number;
		windowId?: number;
		modifiers?: number[];
		probe?: boolean;
		format?: string;
		bounds?: typeof bounds;
		delivery?: InputDelivery;
		options?: ScrollOptions;
		text?: string;
		sendKeys?: string;
	};
}

// Exercise the JSON boundary without launching PowerShell, writing a script or accessing the desktop.
function recordingDriver(clamped?: typeof bounds) {
	const driver = new PowerShellWindowsDriver();
	const requests: Request[] = [];
	const stdin = {
		write(line: string) {
			const request: Request = JSON.parse(line);
			requests.push(request);
			const { id, method, params } = request;
			const result =
				method === "screenshot"
					? { dataBase64: "AQ==", width: 1, height: 1, mimeType: "image/png" }
					: method === "heldPress"
						? 0.75
						: params;
			const reply =
				params.windowId === 999
					? { id, error: "Window no longer belongs to pid" }
					: method === "setWindowFrame"
						? { id, result: { accepted: !clamped, bounds: clamped ?? params.bounds } }
						: { id, result };
			driver["receive"](`${JSON.stringify(reply)}\n`);
		},
	};
	Object.defineProperty(driver, "ensureWorker", { value: () => ({ stdin }), configurable: true });
	return { driver, requests };
}

const pid = 123;
const point = { x: -30, y: 100 };
const bounds = { ...point, width: 400, height: 200 };

describe("Windows driver targeting", () => {
	it("reassembles fragmented screenshot replies while ignoring malformed, blank and unrelated lines", async () => {
		const driver = new PowerShellWindowsDriver();
		const data = Buffer.alloc(256 * 1024, 123);
		const stdin = {
			write(line: string) {
				const { id }: Request = JSON.parse(line);
				const result = { dataBase64: data.toString("base64"), width: 1, height: 1, mimeType: "image/png" };
				const reply = `bad\n\n{"id":-1}\n${JSON.stringify({ id, result })}\r\n`;
				for (let i = 0; i < reply.length; i += 511) driver["receive"](reply.slice(i, i + 511));
			},
		};
		Object.defineProperty(driver, "ensureWorker", { value: () => ({ stdin }) });
		expect((await driver.screenshot()).data).toEqual(data);
	});

	it("refuses queued and newly submitted writes during takeover, but still allows reads and recovery", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opencua-driver-stop-"));
		try {
			const stop = new WindowsStopSwitch(dir);
			const { driver, requests } = recordingDriver();
			Object.defineProperty(driver, "stop", { value: stop });
			const queued = driver.setValue(pid, 1, "queued");
			stop.stop("private test", "cli");
			await expect(queued).rejects.toThrow(/user stopped/);
			const blocked = driver.click(point, "left", 1, "background", pid);
			await expect(blocked).rejects.toThrow(/user stopped/);
			await driver.listWindows();
			await expect(driver.writeClipboard({ type: "text", text: "never" })).rejects.toThrow(/user stopped/);
			const beforeResume = driver.openApplication("not launched");
			stop.resume();
			await expect(beforeResume).rejects.toThrow(/user stopped/);
			const crossed = driver.setValue(pid, 1, "before handoff");
			stop.stop("quick handoff", "cli");
			stop.resume();
			await expect(crossed).rejects.toThrow(/Control changed/);
			await driver.setValue(pid, 1, "new");
			expect(requests.map((r) => r.method)).toEqual(["listWindows", "setValue"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not resolve an OCR request from an unbound or different PID", async () => {
		const { driver, requests } = recordingDriver();
		await expect(driver.recognizeWindowText(pid, bounds, bounds)).rejects.toThrow(/bound HWND/);
		await runInInputScope({ target: { pid, windowId: 43 } }, async () => {
			await expect(driver.recognizeWindowText(pid + 1, bounds, bounds)).rejects.toThrow(/bound HWND/);
			await driver.recognizeWindowText(pid, bounds, bounds);
		});
		expect(requests).toMatchObject([
			{ method: "recognizeWindowText", params: { pid, windowId: 43, bounds, region: bounds } },
		]);
	});

	it("rechecks screen hits in the native request without leaking the guard to app-only calls", async () => {
		const { driver, requests } = recordingDriver();
		const window = { id: 43, processId: pid, title: "fixture", bounds };
		await runInInputScope({ target: { pid, windowId: 43 } }, async () => {
			await driver.withScreenPoint(window, point, async () => {
				await driver.click(point, "left", 1, "background", pid);
				await driver.scroll({ direction: "down", position: point, amount: 1 }, "background", pid);
				await expect(driver.move({ ...point, x: 20 }, "background", pid)).rejects.toThrow(/point/);
				await expect(driver.click(point, "left", 1, "attended", pid)).rejects.toThrow(/point/);
			});
			await driver.click(point, "left", 1, "background", pid);
		});
		expect(requests).toHaveLength(3);
		for (const request of requests.slice(0, 2)) expect(request.params).toMatchObject({ screenFrame: bounds });
		expect(requests[2]?.params).not.toHaveProperty("screenFrame");
	});

	it("interrupts only the active capture, waits for process exit and rejects a late frame", async () => {
		const { driver, requests } = recordingDriver();
		const { driver: reader } = recordingDriver();
		const scope = { target: { pid, windowId: 42 } };
		Object.defineProperty(driver, "visionWorker", { value: reader, writable: true });
		const take = await runInInputScope(scope, () => driver.prepareWindowCapture());
		let release!: () => void;
		const exited = new Promise<void>((resolve) => {
			release = resolve;
		});
		let sent!: (id: number) => void;
		const started = new Promise<number>((resolve) => {
			sent = resolve;
		});
		let kills = 0;
		Object.defineProperty(reader, "exitPromise", { value: exited });
		Object.defineProperty(reader, "ensureWorker", {
			value: () => ({
				stdin: { write: (line: string) => sent((JSON.parse(line) as Request).id) },
				kill: () => ++kills,
			}),
		});
		const cancel = new AbortController();
		let settled = false;
		const frame = runInInputScope(scope, () => take(cancel.signal)).finally(() => {
			settled = true;
		});
		const id = await started;
		cancel.abort(new Error("capture stopped"));
		reader["receive"](`${JSON.stringify({ id, result: { dataBase64: "AQ==" } })}\n`);
		await Promise.resolve();
		expect(settled).toBe(false);
		release();
		await expect(frame).rejects.toThrow(/capture stopped/);
		expect(kills).toBe(1);
		expect(requests).toEqual([]);
	});

	it("binds the vision worker to one window, denies cross-scope reuse and closes it with the owner", async () => {
		const { driver, requests } = recordingDriver();
		const vision = recordingDriver();
		Object.defineProperty(driver, "visionWorker", { value: vision.driver, writable: true });
		let closed = false;
		vision.driver.close = async () => {
			closed = true;
		};
		const scope = { target: { pid, windowId: 42 } };
		await expect(driver.prepareWindowCapture()).rejects.toThrow(/window/i);
		const capture = await runInInputScope(scope, () => driver.prepareWindowCapture());
		await expect(runInInputScope({ target: { pid, windowId: 45 } }, capture)).rejects.toThrow(/window/i);
		const frame = await runInInputScope(scope, capture);
		expect(frame.data).toEqual(Buffer.from([1]));
		expect(requests).toEqual([]);
		expect(vision.requests.filter((r) => r.method === "screenshot").map((r) => r.params)).toEqual([
			{ pid, windowId: 42, format: "png" },
		]);
		await driver.close();
		expect(closed).toBe(true);
		await expect(runInInputScope(scope, capture)).rejects.toThrow(/window/i);
	});

	it("reports the actual placement before rejecting a clamped frame", async () => {
		const actual = { ...bounds, width: 520 };
		const { driver } = recordingDriver(actual);
		const placed: (typeof bounds)[] = [];
		await expect(driver.setWindowFrame(pid, 42, bounds, (r) => placed.push(r))).rejects.toThrow(/did not accept/);
		expect(placed).toEqual([actual]);
	});

	it("pins overlapping key and pointer messages to the same scope without global or surface fallback", async () => {
		const { driver, requests } = recordingDriver();
		const key = { vk: 119, extended: false, holdMs: 250 };
		const press = () => driver.heldPress(pid, key, [point], "left", 0);
		await expect(press()).rejects.toThrow(/window/i);
		await runInInputScope({ target: { pid, windowId: 567 } }, async () => {
			await expect(driver.heldPress(pid + 1, key, [point], "left", 0)).rejects.toThrow(/window/i);
			await expect(driver.heldPress(pid, key, [point], "left", 400)).rejects.toThrow();
			expect(await press()).toBe(0.75);
			driver.surfaces.inputFor = () => {
				throw new Error("Owned surface closed");
			};
			await expect(press()).rejects.toThrow("Owned surface closed");
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			method: "heldPress",
			params: { pid, windowId: 567, delivery: "background", key, path: [point], button: "left", duration: 0 },
		});
	});

	it("still shuts down the native worker when a browser profile cannot be removed", async () => {
		const driver = new PowerShellWindowsDriver();
		let ended = false;
		Object.defineProperty(driver, "child", {
			value: {
				stdin: {
					end: () => {
						ended = true;
					},
				},
			},
			writable: true,
		});
		driver.surfaces.dispose = async () => {
			throw new Error("profile in use");
		};
		await expect(driver.close()).rejects.toThrow("profile in use");
		expect(ended).toBe(true);
	});

	it("terminates a stalled worker and discards queued writes rather than sending them late", async () => {
		const driver = new PowerShellWindowsDriver({ timeoutMs: 30 });
		const sent: string[] = [];
		let killed = false;
		const worker = {
			stdin: {
				write(line: string) {
					sent.push((JSON.parse(line) as Request).method);
				},
			},
			kill() {
				killed = true;
			},
		};
		Object.defineProperty(driver, "ensureWorker", { value: () => worker });
		const results = await Promise.allSettled([driver.listWindows(), driver.setValue(pid, 0, "late")]);
		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(sent).toEqual(["listWindows"]);
		expect(killed).toBe(true);
	});

	it("keeps a hold out of the pipe when its deadline cannot cover the release", async () => {
		const { driver, requests } = recordingDriver();
		Object.defineProperty(driver, "timeoutMs", { value: 100 });
		using _clock = spyOn(Date, "now").mockReturnValue(Date.now());
		const held = { vk: 119, extended: false, holdMs: 200 };
		await runInInputScope({ target: { pid, windowId: 41 } }, async () => {
			await expect(driver.heldPress(pid, held, [point], "left", 0)).rejects.toThrow(/release/);
			await expect(driver.key(parseWindowsKeyChord("a"), "background", pid, 200)).rejects.toThrow(/release/);
			await expect(
				driver.drag({ from: point, to: { x: 1, y: 1 }, duration: 200 }, "background", pid),
			).rejects.toThrow(/release/);
		});
		expect(requests).toEqual([]);
	});

	it("checks cancellation when a queued action reaches the single-threaded worker", async () => {
		const driver = new PowerShellWindowsDriver({ timeoutMs: 1000 });
		const requests: Request[] = [];
		let stopped = false;
		let release!: () => void;
		const started = new Promise<void>((resolve) => {
			Object.defineProperty(driver, "ensureWorker", {
				value: () => ({
					stdin: {
						write(line: string) {
							const request: Request = JSON.parse(line);
							requests.push(request);
							const reply = () => driver["receive"](`${JSON.stringify({ id: request.id, result: [] })}\n`);
							if (request.method === "listWindows") {
								release = reply;
								resolve();
							} else reply();
						},
					},
				}),
			});
		});
		const listing = driver.listWindows();
		await started;
		const write = runInInputScope(
			{ target: { pid, windowId: 41 }, interruption: () => (stopped ? "stopped" : undefined) },
			() => driver.setValue(pid, 0, "must not be written"),
		);
		stopped = true;
		release();
		await listing;
		await expect(write).rejects.toThrow("stopped");
		expect(requests.map((r) => r.method)).toEqual(["listWindows"]);
	});
	it("keeps concurrent same-process actions bound to their own HWND across awaits", async () => {
		const { driver, requests } = recordingDriver();
		await Promise.all(
			[41, 42].map((windowId) =>
				runInInputScope({ target: { pid, windowId } }, async () => {
					await driver.click(point, "right", 1, "background", pid);
					await driver.key(parseWindowsKeyChord("ctrl+s"), "background", pid, 20);
					await driver.setValue(pid, 0, "text");
					await driver.typeIntoFocused(pid, "more");
					await driver.pressAtPosition(pid, point);
					await driver.invokeMenu(pid, ["File", "Save"]);
				}),
			),
		);
		for (const method of ["click", "key", "setValue", "typeIntoFocused", "pressAtPosition", "invokeMenu"]) {
			expect(requests.filter((r) => r.method === method).map((r) => r.params.windowId)).toEqual([41, 42]);
		}
	});

	it("honors explicit reads and does not lend the scope's HWND to a different pid", async () => {
		const { driver, requests } = recordingDriver();
		await runInInputScope({ target: { pid, windowId: 41 } }, async () => {
			await driver.getAppState(pid, { probe: true });
			await driver.getAppState(pid, { windowId: 42 });
			await driver.screenshot({ pid, windowId: 43 });
			await driver.screenshot({ pid });
			await driver.getAppState(456);
		});
		expect(requests.map((r) => r.params)).toEqual([
			{ pid, windowId: 41, probe: true },
			{ pid, windowId: 42 },
			{ pid, windowId: 43 },
			{ pid, windowId: 41 },
			{ pid: 456 },
		]);
	});

	it("rejects invalid targets before JSON can coerce them to a missing handle, without retrying errors", async () => {
		const { driver, requests } = recordingDriver();
		await expect(driver.screenshot({ pid, windowId: Number.NaN })).rejects.toThrow(/windowId/);
		await expect(driver.getAppState(pid, { windowId: 0 })).rejects.toThrow(/windowId/);
		await expect(driver.move(point, "background")).rejects.toThrow(/pid/);
		await expect(driver.screenshot({ pid, windowId: 999 })).rejects.toThrow(/no longer belongs/);
		expect(requests.map((r) => r.params)).toEqual([{ pid, windowId: 999 }]);
	});

	it("uses the same Windows virtual keys for pointer modifiers as for chords", async () => {
		const { driver, requests } = recordingDriver();
		const modifiers = ["ctrl", "control", "shift"] as const;
		await driver.click(point, "middle", 1, "background", pid, { modifiers });
		await driver.drag({ from: point, to: bounds, modifiers }, "background", pid);
		await driver.scroll({ direction: "left", amount: 2, position: point, modifiers }, "background", pid);
		expect(requests.map((r) => r.params.modifiers)).toEqual([
			[17, 16],
			[17, 16],
			[17, 16],
		]);
	});

	it("escapes only literal SendKeys input, leaving targeted WM_CHAR units unchanged", async () => {
		const { driver, requests } = recordingDriver();
		const text = "a+b {ENTER} ^%~()[] 한글";
		await driver.type(text, "attended");
		await driver.type(text, "attended", pid);
		await driver.type(text, "background", pid);
		expect(requests.map((r) => r.params)).toEqual([
			{ delivery: "attended", sendKeys: "a{+}b {{}ENTER{}} {^}{%}{~}{(}{)}{[}{]} 한글" },
			{ delivery: "attended", pid, text },
			{ delivery: "background", pid, text },
		]);
	});

	it("zooms only through background Ctrl-wheel at the supplied point or the target center", async () => {
		const { driver, requests } = recordingDriver();
		const target = { pid, windowId: 41 };
		await runInInputScope({ target }, async () => {
			await driver.zoom(pid, 2, point);
			await driver.zoom(pid, 1);
			await driver.zoom(pid, 0.5);
		});
		const base = { ...target, delivery: "background" as const, modifiers: [17] };
		expect(requests.map(({ method, params }) => ({ method, params }))).toEqual([
			{
				method: "scroll",
				params: { ...base, options: { direction: "up", amount: 4, modifiers: ["ctrl"], position: point } },
			},
			{ method: "scroll", params: { ...base, options: { direction: "down", amount: 4, modifiers: ["ctrl"] } } },
		]);
	});

	it("never sends zoom to an unbound or foreign window or retries a stale HWND", async () => {
		const { driver, requests } = recordingDriver();
		await expect(driver.zoom(pid, 2)).rejects.toThrow(/window/i);
		await runInInputScope({ target: { pid } }, async () => {
			await expect(driver.zoom(pid, 2)).rejects.toThrow(/window/i);
		});
		await runInInputScope({ target: { pid, windowId: 999 } }, async () => {
			await expect(driver.zoom(456, 2)).rejects.toThrow(/window/i);
			for (const scale of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 11]) {
				await expect(driver.zoom(pid, scale)).rejects.toThrow(RangeError);
			}
			await expect(driver.zoom(pid, 1.1)).rejects.toThrow(/no longer belongs/);
		});
		expect(requests.map((r) => r.params.windowId)).toEqual([999]);
	});

	it("targets the explicit frame and never scopes clipboard clearing to a window", async () => {
		const { driver, requests } = recordingDriver();
		await runInInputScope({ target: { pid, windowId: 41 } }, async () => {
			await driver.setWindowFrame(pid, 42, bounds);
			await driver.clearClipboard();
		});
		expect(requests.map(({ method, params }) => ({ method, params }))).toEqual([
			{ method: "setWindowFrame", params: { pid, windowId: 42, bounds } },
			{ method: "clearClipboard", params: {} },
		]);
	});
});
