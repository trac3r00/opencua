import { expect, it } from "bun:test";
import { type ComputerInterface, type InputDelivery, currentInputScope } from "@opencua/core";
import { Command } from "commander";
import { assertAppsInputMode, registerAppsInputCommands } from "./apps-input.js";
import { addGlobalOptions } from "./read-commands.js";
import { commandPathOf } from "./stop-gate.js";

const app = { pid: 42, name: "Image Viewer", bundleId: "test.viewer", isRunning: true };
const target = { pid: app.pid, windowId: 73 };
const observation = {
	...target,
	bundleId: app.bundleId,
	windowBounds: { x: -200, y: -100, width: 800, height: 600 },
};

function fixture(overrides = {}, platform: NodeJS.Platform = "darwin", delivery: InputDelivery = "background") {
	const calls: unknown[] = [];
	const outputs: unknown[] = [];
	let stopped = false;
	const computer = {
		delivery,
		capabilities: { supportsInput: true, supportsAccessibility: true },
		listAppIdentities: async () => [app],
		getAppState: async (pid: number, options: unknown) => {
			expect(options).toMatchObject({ includeScreenshot: false, allowOcrFallback: false });
			calls.push(["observe", pid]);
			return { ...app, windowId: target.windowId, axAvailable: true };
		},
		getInputObservation: () => observation,
		preflightInput: async (seen: unknown, options: unknown) => {
			calls.push(["preflight", seen, options]);
			return { ok: true };
		},
		invokeMenu: async (pid: number, path: string[]) => {
			calls.push(["menu", currentInputScope()?.target, pid, path]);
			return { resolvedPath: path, action: "AXPress" };
		},
		pinch: async (options: unknown) => {
			const scope = currentInputScope();
			calls.push(["pinch", scope?.target, options]);
			stopped = true;
			expect(scope?.interruption?.()).toContain("stopped computer use");
		},
		...overrides,
	};
	const program = addGlobalOptions(new Command("opencua").exitOverride());
	program.hook("preAction", (_, command) => {
		assertAppsInputMode(commandPathOf(command), program.opts(), platform, delivery);
	});
	registerAppsInputCommands(program.command("apps"), {
		withComputer: async (action) => {
			calls.push("host");
			return await action(computer as unknown as ComputerInterface);
		},
		writeOutput: (value) => outputs.push(value),
		stopSwitch: {
			status: () => (stopped ? { stopped, source: "cli", reason: "test", stoppedAt: "now" } : { stopped }),
		},
	});
	return {
		run: async (...args: string[]) => await program.parseAsync(["apps", ...args], { from: "user" }),
		calls,
		outputs,
		stop: () => {
			stopped = true;
		},
	};
}

it("passes exact menu titles to the guarded host in the observed input scope", async () => {
	const { calls, run, outputs } = fixture();
	const path = ["View", "Zoom", "Actual Size"];
	await run("menu", "image viewer", ...path);
	expect(calls).toEqual([
		"host",
		["observe", 42],
		["preflight", observation, { appLevel: true, requireSameBounds: false }],
		["menu", target, 42, path],
	]);
	expect(outputs).toEqual([{ ok: true, app: "image viewer", pid: 42, resolvedPath: path, action: "AXPress" }]);
});

it("binds centered and explicit global screen point pinches to the same observed window", async () => {
	const centered = fixture();
	await centered.run("pinch", "42", ".75");
	expect(centered.calls.at(-1)).toEqual(["pinch", target, { scale: 0.75 }]);
	const positioned = fixture();
	await positioned.run("pinch", app.bundleId, "1.5", "--x", "-120", "--y", "0");
	const options = { scale: 1.5, position: { x: -120, y: 0 } };
	expect(positioned.calls).toEqual([
		"host",
		["observe", 42],
		["preflight", observation, { appLevel: false, requireSameBounds: true }],
		["pinch", target, options],
	]);
	expect(positioned.outputs).toEqual([{ ok: true, app: app.bundleId, pid: 42, ...options }]);
});

it("does not guess among documents and never substitutes a different window", async () => {
	const states = { ...app, axAvailable: true, windowId: 73, windowCandidates: [{ id: 73 }, { id: 74 }] };
	for (const command of [
		["menu", app.name, "File", "Save"],
		["pinch", app.name, "2"],
	]) {
		const host = fixture({ getAppState: async () => states });
		await expect(host.run(...command)).rejects.toThrow("--window-id");
		await expect(host.run(...command, "--window-id", "74")).rejects.toThrow("window");
		expect(host.outputs).toEqual([]);
		const exact = fixture({
			getAppState: async (_pid: number, options: unknown) => {
				expect(options).toMatchObject({ windowId: 73, allowOcrFallback: false });
				return states;
			},
		});
		await exact.run(...command, "--window-id", "73");
		expect(exact.outputs).toHaveLength(1);
		const sent = exact.calls.at(-1);
		expect(Array.isArray(sent) && sent.slice(0, 2)).toEqual([command[0], target]);
	}
});

it("rejects a pinch just beyond the observed window on a second display", async () => {
	const host = fixture();
	await expect(host.run("pinch", "42", "1.5", "--x", "600", "--y", "0")).rejects.toThrow("outside");
	expect(host.outputs).toEqual([]);
});

it("refuses bad arguments and conflicting selectors before constructing the computer", async () => {
	for (const args of [
		["menu", app.name, "File", " "],
		["menu", app.name, "File", "New", "--target-pid", "42"],
		["--target-bundle-id", app.bundleId, "pinch", app.name, "1.2"],
		["pinch", app.name, "2", "--x", "0"],
		["pinch", app.name, "2", "--y", "1"],
		["pinch", app.name, "2", "--x", "1e3", "--y", "1"],
		...["", "NaN", "0", "11", "1e1", "0x2", "1.2px"].map((scale) => ["pinch", app.name, scale]),
	]) {
		const { run, calls } = fixture();
		await expect(run(...args)).rejects.toThrow();
		expect(calls).toEqual([]);
	}
});

it("never guesses partial or ambiguous names, including a PID reused for another bundle", async () => {
	const duplicate = fixture({ listAppIdentities: async () => [app, { ...app, pid: 84 }] });
	await expect(duplicate.run("menu", app.name, "View", "Zoom")).rejects.toThrow("Ambiguous");
	expect(duplicate.calls).toEqual(["host"]);
	const partial = fixture();
	await expect(partial.run("pinch", "Viewer", "2")).rejects.toThrow("exactly");
	expect(partial.calls).toEqual(["host"]);
	const recycled = fixture({ getInputObservation: () => ({ ...observation, bundleId: "other" }) });
	await expect(recycled.run("pinch", app.name, "2")).rejects.toThrow("observation");
	expect(recycled.calls).toEqual(["host", ["observe", 42]]);
});

it("fails closed on unsupported delivery, missing methods, missing observation or denied approval", async () => {
	for (const host of [fixture({}, "win32"), fixture({}, "darwin", "attended")]) {
		await expect(host.run("menu", app.name, "View", "Zoom")).rejects.toThrow("macOS background");
		expect(host.calls).toEqual([]);
	}
	await expect(fixture({ invokeMenu: undefined }).run("menu", app.name, "View", "Zoom")).rejects.toThrow(
		"unavailable",
	);
	for (const overrides of [
		{ delivery: "attended" },
		{ pinch: undefined },
		{ getInputObservation: undefined },
		{ getInputObservation: () => undefined },
		{ getInputObservation: () => ({ ...observation, windowless: true, windowId: 0 }) },
		{ preflightInput: async () => ({ ok: false, reason: "app-not-approved" }) },
	]) {
		const { run, calls, outputs } = fixture(overrides);
		await expect(run("pinch", app.name, "2")).rejects.toThrow();
		expect(calls).not.toContainEqual(["pinch", target, { scale: 2 }]);
		expect(outputs).toEqual([]);
	}
});

it("rechecks a stop that arrived during preflight before sending the menu", async () => {
	const host = fixture({
		preflightInput: async () => {
			host.stop();
			return { ok: true };
		},
	});
	await expect(host.run("menu", app.name, "View", "Zoom")).rejects.toThrow("stopped computer use");
	expect(host.calls).toEqual(["host", ["observe", 42]]);
	expect(host.outputs).toEqual([]);
});
