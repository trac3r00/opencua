import { afterEach, describe, expect, it } from "bun:test";
import type { Rect } from "@opencua/core";
import { createHarness, jsonPayload, jsonText, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

describe("window_state on the observed window only", () => {
	it("executes the script method, reports an already maximized window without inventing input and honors read_only", async () => {
		const calls: string[] = [];
		const computer = Object.assign(new FakeGuardedComputer(), {
			changeWindowState: async (_target: unknown, action: string) => {
				calls.push(action);
				return { action, dispatched: false, verified: true };
			},
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const run = async (read_only: boolean) =>
			jsonPayload(
				await harness.client.callTool({
					name: "run_script",
					arguments: { code: `return await apple.app("Finder").windowState("maximize");`, read_only },
				}),
			);
		expect(await run(true)).toMatchObject({ ok: false, actionDispatched: false });
		expect(await run(false)).toMatchObject({ ok: true, value: { actionDispatched: false, effect: "confirmed" } });
		expect(calls).toEqual(["maximize"]);
	});

	it.each(["minimize", "maximize", "restore"])("gates %s and reports the native read-back", async (action) => {
		const sent: unknown[] = [];
		const computer = Object.assign(new FakeGuardedComputer(), {
			changeWindowState: async (target: { pid: number; windowId: number }, command: string) => {
				sent.push([target.pid, target.windowId, command]);
				return { action: command, verified: true, dispatched: true };
			},
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);
		const call = () =>
			harness.client.callTool({
				name: "run_steps",
				arguments: { app: "Finder", observation_token: token, steps: [{ type: "window_state", action }] },
			});
		const result = await call();
		expect(sent).toEqual([[1234, computer.windowId, action]]);
		expect(computer.preflightOptions[0]).toEqual({
			requireSameBounds: true,
			...(action === "restore" ? { restoreMinimized: true } : {}),
		});
		expect(jsonPayload(result)).toMatchObject({
			effect: "confirmed",
			runSteps: { steps: [{ evidence: "window_state", detail: { action, verified: true } }] },
		});
		await call();
		expect(sent).toHaveLength(1);
	});

	it("never follows a window transition with input or promotes an unverified write to success", async () => {
		let sent = 0;
		const computer = Object.assign(new FakeGuardedComputer(), {
			changeWindowState: async () => {
				sent++;
				return { action: "restore", dispatched: true, verified: false };
			},
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const call = async (steps: unknown[]) =>
			harness.client.callTool({
				name: "run_steps",
				arguments: { app: "Finder", observation_token: await observe(harness), steps },
			});
		const restore = { type: "window_state", action: "restore" };
		await call([restore, { type: "press_keys", keys: ["ENTER"] }]);
		expect(sent).toBe(0);
		expect(jsonPayload(await call([restore]))).toMatchObject({
			effect: "partial",
			runSteps: { stoppedEarly: true, steps: [{ status: "failed", input_dispatched: true }] },
		});
		expect(sent).toBe(1);
	});
});

describe("invoke_menu #given an observed target app #when a native path resolves #then dispatch is guard-bound", () => {
	it("uses the token pid and returns the resolved path", async () => {
		const computer = Object.assign(new FakeGuardedComputer(), {
			invokeMenu: async (pid: number, path: readonly string[]) => ({
				resolvedPath: [...path],
				action: `AXPress:${pid}`,
			}),
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Open"] },
		});

		expect(result.isError).not.toBe(true);
		expect(jsonPayload(result)["invokeMenu"]).toEqual({
			resolvedPath: ["File", "Open"],
			action: "AXPress:1234",
		});
		expect(computer.preflightExpected).toHaveLength(1);
	});

	it("#when an index picks one of several same-titled items #then the tool and a run_steps step both pass it on", async () => {
		const calls: unknown[] = [];
		const computer = Object.assign(new FakeGuardedComputer(), {
			invokeMenu: async (_pid: number, path: readonly string[], options?: { readonly index?: number }) => {
				calls.push(options);
				return { resolvedPath: [...path], action: "AXPress" };
			},
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		await harness.client.callTool({
			name: "invoke_menu",
			arguments: {
				app: "Finder",
				observation_token: await observe(harness),
				path: ["File", "Close Window"],
				index: 1,
			},
		});
		await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: await observe(harness),
				steps: [{ type: "invoke_menu", path: ["File", "Close Window"], target_index: 0 }],
			},
		});

		expect(calls).toEqual([{ index: 1 }, { index: 0 }]);
	});

	it("surfaces an ambiguity refusal from the live resolver", async () => {
		const computer = Object.assign(new FakeGuardedComputer(), {
			invokeMenu: async () => {
				throw new Error('invoke_menu: path segment 1 ("Open") is ambiguous; failed at hop 1');
			},
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Open"] },
		});

		expect(result.isError).toBe(true);
		expect(jsonText(result)).toContain("failed at hop 1");
	});
});

describe("set_window_frame #given an observed top-level window #when native read-back differs #then applied geometry is not fabricated", () => {
	it("returns the WindowServer frame and verification status", async () => {
		const applied = { x: 11, y: 12, width: 500, height: 400 };
		const computer = Object.assign(new FakeGuardedComputer(), {
			setWindowFrame: async (_pid: number, _windowId: number, frame: Rect) => ({
				requested: frame,
				applied,
				verified: false,
				attempts: 26,
			}),
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "set_window_frame",
			arguments: {
				app: "Finder",
				observation_token: token,
				x: 20,
				y: 30,
				width: 800,
				height: 600,
			},
		});

		expect(jsonPayload(result)["setWindowFrame"]).toEqual({
			requested: { x: 20, y: 30, width: 800, height: 600 },
			applied,
			verified: false,
			attempts: 26,
		});
	});
});

describe("clipboard_read #given several native pasteboard types #when read through MCP #then type enumeration is preserved", () => {
	it("is read-only and needs neither app nor token", async () => {
		const computer = Object.assign(new FakeGuardedComputer(), {
			readClipboard: () => ({
				types: ["public.utf8-plain-text", "public.png", "public.file-url"],
				text: "copied",
				fileUrls: ["file:///tmp/a.txt"],
			}),
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "clipboard_read", arguments: {} });

		expect(jsonPayload(result)["types"]).toEqual(["public.utf8-plain-text", "public.png", "public.file-url"]);
		expect(computer.preflightExpected).toHaveLength(0);
	});
});

describe("clipboard_read #given a clipboard holding an image (a Finder file copy carries its icon) #when read through MCP", () => {
	it("#then the image bytes are asked for only when include_image is set", async () => {
		const asked: ({ readonly includeImage?: boolean } | undefined)[] = [];
		const computer = Object.assign(new FakeGuardedComputer(), {
			readClipboard: (options?: { readonly includeImage?: boolean }) => {
				asked.push(options);
				return { types: ["public.file-url", "public.tiff"], fileUrls: ["file:///tmp/a.txt"] };
			},
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		await harness.client.callTool({ name: "clipboard_read", arguments: {} });
		await harness.client.callTool({ name: "clipboard_read", arguments: { include_image: true } });

		expect(asked).toEqual([{ includeImage: false }, { includeImage: true }]);
	});
});

describe("clipboard_write #given a target-app token #when replacing clipboard text #then it runs inside the mutation queue", () => {
	it("preflights the target and reports that clipboard content was overwritten", async () => {
		const computer = Object.assign(new FakeGuardedComputer(), {
			writeClipboard: (_input: { readonly type: "text"; readonly text: string }) => ({
				overwritten: true as const,
				writtenType: "text" as const,
				types: ["public.utf8-plain-text"],
			}),
		});
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "clipboard_write",
			arguments: { app: "Finder", observation_token: token, text: "replacement" },
		});

		expect(jsonPayload(result)["clipboardWrite"]).toEqual({
			overwritten: true,
			writtenType: "text",
			types: ["public.utf8-plain-text"],
		});
		expect(computer.preflightExpected).toHaveLength(1);
	});
});
