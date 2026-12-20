import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
});

async function start() {
	const harness = await createHarness();
	closeHarness = harness.close;
	return harness;
}

describe("run_script app.watch #given an app whose window changes while the script watches #then the change comes back as a timed event", () => {
	it("#when a button's label changes after a few reads #then one event names it with its old and new label, and until stops the watch", async () => {
		const harness = await start();
		harness.computer.onStateCall = (call) => {
			if (call === 4) harness.computer.elementLabelOverrides.set(9, "Opened");
		};

		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `
					const finder = apple.app("Finder");
					const watched = await finder.watch({ timeoutMs: 5000, intervalMs: 50, until: (event) => event.changed.length > 0 });
					return { stoppedBy: watched.stopped_by, events: watched.events };
				`,
			},
		});
		const payload = jsonPayload(result);

		expect(result.isError).not.toBe(true);
		expect(payload).toMatchObject({
			ok: true,
			value: {
				stoppedBy: "until",
				events: [
					{
						changed: [{ id: 9, label: "Opened", from: { label: "Open" } }],
						counts: { added: 0, removed: 0, changed: 1 },
						at_ms: expect.any(Number),
					},
				],
			},
		});
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});

	it("does not sample or accept a change when the next tick falls outside the watch budget", async () => {
		const harness = await start();
		harness.computer.onStateCall = (call) => {
			if (call === 2) harness.computer.elementLabelOverrides.set(9, "Late");
		};
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				read_only: true,
				code: `const w = await apple.app("Finder").watch({ timeoutMs: 200, intervalMs: 1000, until: () => true });
					return { stop: w.stopped_by, events: w.events };`,
			},
		});
		expect(jsonPayload(result)).toMatchObject({ ok: true, value: { stop: "timeout", events: [] } });
		expect(harness.computer.stateOptions).toHaveLength(1);
	});

	it("detects role-only changes and reports full counts with bounded event samples", async () => {
		const harness = await start();
		harness.computer.onStateCall = (call) => {
			harness.computer.stateExtras = {
				elements: Array.from({ length: 25 }, (_, id) => ({
					id,
					role: call === 1 ? "AXStaticText" : "AXButton",
					label: `Item ${id}`,
					value: null,
					frame: { x: 0, y: id * 10, width: 10, height: 10 },
					actions: [],
					children: [],
				})),
			};
		};
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				read_only: true,
				code: `const w = await apple.app("Finder").watch({ timeoutMs: 1000, intervalMs: 50, until: e => e.changed.length > 0 });
					const e = w.events[0];
					return e && { count: e.counts.changed, shown: e.changed.length, first: e.changed[0] };`,
			},
		});
		expect(jsonPayload(result)).toMatchObject({
			ok: true,
			value: { count: 25, shown: 20, first: { id: 0, role: "AXButton", from: { role: "AXStaticText" } } },
		});
		expect(harness.computer.stateOptions).toHaveLength(2);
	});

	it("#when nothing changes before the timeout #then the watch ends empty and sends nothing", async () => {
		const harness = await start();

		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `
					const watched = await apple.app("Finder").watch({ timeoutMs: 300, intervalMs: 50 });
					return { stoppedBy: watched.stopped_by, events: watched.events.length };
				`,
			},
		});

		expect(jsonPayload(result)).toMatchObject({ ok: true, value: { stoppedBy: "timeout", events: 0 } });
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});

	it("#when frames are asked for #then the reply carries the window's image per change, and each event names its frame", async () => {
		const harness = await start();
		harness.computer.onStateCall = (call) => {
			if (call !== 4) return;
			harness.computer.elementLabelOverrides.set(9, "Opened");
			harness.computer.stateExtras = { screenshotBase64: Buffer.from("opened-png").toString("base64") };
		};

		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				include_screenshot: true,
				code: `
					const watched = await apple.app("Finder").watch({ frames: true, timeoutMs: 5000, intervalMs: 50, until: (event) => event.changed.length > 0 });
					return { first: watched.first_frame_index, events: watched.events.map((event) => event.frame_index) };
				`,
			},
		});
		const images = (result.content as { type: string }[]).filter((item) => item.type === "image");

		expect(jsonPayload(result)).toMatchObject({ ok: true, frames: 2, value: { first: 0, events: [1] } });
		expect(images).toHaveLength(2);
	});

	it("reports a canvas change even when every accessibility field stays the same", async () => {
		const harness = await start();
		harness.computer.stateExtras = { windowId: 71 };
		const pixels = Buffer.from("canvas-after").toString("base64");
		harness.computer.onStateCall = (call) => {
			if (call === 2) harness.computer.stateExtras = { windowId: 71, screenshotBase64: pixels };
		};
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				read_only: true,
				include_screenshot: true,
				code: `const w = await apple.app("Finder").watch({
					frames: true, intervalMs: 50, timeoutMs: 1000, until: e => e.frame_index === 1
				}); return { events: w.events, stop: w.stopped_by };`,
			},
		});
		expect(jsonPayload(result)).toMatchObject({
			value: { stop: "until", events: [{ frame_index: 1, counts: { added: 0, removed: 0, changed: 0 } }] },
		});
		expect(result.content).toContainEqual(expect.objectContaining({ type: "image", data: pixels }));
		expect(harness.computer.stateOptions[1]).toMatchObject({ settleMs: 0, windowId: 71 });
	});

	it.each([false, true])("bounds actual image blocks, including the final read (changing: %s)", async (changing) => {
		const harness = await start();
		harness.computer.onStateCall = (n) => {
			if (changing) harness.computer.stateExtras = { screenshotBase64: Buffer.from(`${n}`).toString("base64") };
		};
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				include_screenshot: true,
				code: `const a=apple.app("Finder"); let last;
					for(let i=0;i<9;i++) last=await a.observe({frame:true});
					return last.frame_index ?? !!last.frame_dropped;`,
			},
		});
		const count = changing ? 8 : 1;
		expect(jsonPayload(result)).toMatchObject({ ok: true, frames: count, value: changing ? true : 0 });
		expect((result.content as { type: string }[]).filter((item) => item.type === "image")).toHaveLength(count);
	});

	it("#when frames are asked for without include_screenshot #then nothing is captured and the events have no frame", async () => {
		const harness = await start();

		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `const watched = await apple.app("Finder").watch({ frames: true, timeoutMs: 200, intervalMs: 50 }); return watched.first_frame_index ?? "none";`,
			},
		});

		expect(jsonPayload(result)).toMatchObject({ ok: true, value: "none" });
		expect((result.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);
	});

	it("#when until is not a function #then the script is told how to call watch", async () => {
		const harness = await start();

		const result = await harness.client.callTool({
			name: "run_script",
			arguments: { code: `return await apple.app("Finder").watch({ until: "done" });` },
		});

		expect(JSON.stringify(jsonPayload(result))).toContain("until is a function");
	});
});
