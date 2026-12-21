import { describe, expect, it } from "bun:test";
import type { AppState, AppStateOptions, ComputerInterface } from "@opencua/core";
import { Command } from "commander";
import { daemonRouteOf } from "./daemon.js";
import { type CommandResult, addGlobalOptions, registerReadCommands } from "./read-commands.js";

const frame = { x: 2, y: 4, width: 80, height: 24 };
const button = {
	id: 73,
	role: "AXButton",
	label: "Save As",
	value: "Draft",
	frame,
	actions: ["AXPress"],
	children: [],
};
const other = { ...button, id: 15, role: "AXStaticText", label: "Status", value: "Ready" };
const state: AppState = {
	app: "Editor",
	bundleId: "test.editor",
	pid: 42,
	windowId: 91,
	frontmost: false,
	axAvailable: true,
	elements: [other, button],
	screenshotBase64: "never print this",
	screenshotWidth: 800,
	screenshotHeight: 600,
	display: { width: 800, height: 600, scaleFactor: 1 },
};

function run(argv: string[], read: ComputerInterface["getAppState"] = async () => state, signal?: AbortSignal) {
	const program = addGlobalOptions(new Command().name("opencua"))
		.exitOverride()
		.configureOutput({
			writeOut: () => {},
			writeErr: () => {},
		});
	const computer = {
		listApps: async () => [{ name: "Editor", bundleId: "test.editor", pid: 42, isRunning: true }],
		getAppState: read,
	};
	const results: CommandResult[] = [];
	registerReadCommands(program, {
		cwd: ".",
		json: () => program.opts<{ json?: boolean }>().json === true,
		...(signal && { signal }),
		withComputer: (action) => action(computer as ComputerInterface),
		emit: (result) => results.push(result),
	});
	return program.parseAsync(["apps", ...argv], { from: "user" }).then(() => {
		const result = results[0];
		if (!result || results.length !== 1) throw new Error("expected one command result");
		return result;
	});
}

describe("apps state and find (fake computer) #given a plain text field named for a secret", () => {
	const key = { ...button, id: 8, role: "AXTextField", label: "API Key", value: "sk-live-93fd" };
	const after = { ...key, value: "sk-live-94aa" };
	const read = async (): Promise<AppState> => ({
		...state,
		elements: [button, key],
		axChanges: { added: [], removed: [], changed: [{ before: key, after }] },
	});

	for (const argv of [
		["state", "test.editor", "--json"],
		["state", "test.editor"],
		["find", "test.editor", "--window-id", "91", "--label", "API Key", "--json"],
	]) {
		it(`hides its text in apps ${argv.join(" ")}`, async () => {
			const { stdout } = await run(argv, read);
			expect(stdout).toContain("API Key");
			expect(stdout).not.toContain("sk-live");
		});
	}
});

describe("apps find and wait-for (fake computer)", () => {
	it("searches only the named window with core semantics and preserves AX ids", async () => {
		const result = await run(
			[
				"find",
				"test.editor",
				"--window-id",
				"91",
				"--role",
				"button",
				"--label",
				"SAVE  AS",
				"--label-contains",
				"ave",
				"--value-contains",
				"raf",
				"--json",
			],
			async (pid, options) => {
				expect(pid).toBe(42);
				expect(options).toMatchObject({
					windowId: 91,
					includeScreenshot: false,
					allowOcrFallback: false,
					probe: true,
				});
				return state;
			},
		);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ pid: 42, windowId: 91, matches: [{ id: 73 }] });
		expect(result.stdout).not.toContain("never print this");
		expect(result.stdout).not.toContain("Status");
	});

	it("prints the role, label and value of a text match, not the array offset", async () => {
		const result = await run(["find", "42", "--text", "ready"]);
		expect(result.stdout).toContain("#15");
		expect(result.stdout).toContain("AXStaticText");
		expect(result.stdout).toContain("Status");
		expect(result.stdout).toContain("Ready");
		expect(result.stdout).not.toContain("#73");
	});

	it("rejects missing or blank filters, invalid targets and unbounded waits before observing", async () => {
		let reads = 0;
		for (const args of [
			["find", "Editor"],
			["find", "Editor", "--text", "   ", "--role", "button"],
			["find", " ", "--text", "ok"],
			["wait-for", "Editor", "--gone"],
			["find", "Editor", "--text", "ok", "--window-id", "0"],
			...["0", "-1", "500x", "60001"].map((ms) => ["wait-for", "42", "--text", "ok", "--timeout-ms", ms]),
		]) {
			await expect(
				run(args, async () => {
					reads++;
					return state;
				}),
			).rejects.toThrow();
		}
		expect(reads).toBe(0);
	});

	it("propagates the host's approval failure and never forwards either command", async () => {
		for (const command of ["find", "wait-for"]) {
			const args = [command, "Editor", "--text", "save"];
			expect(daemonRouteOf(["apps", ...args])).toBeUndefined();
			await expect(
				run(args, async () => {
					throw new Error("app not approved");
				}),
			).rejects.toThrow("app not approved");
		}
	});

	it("pins the first window, paces reads and returns the matching id from the successful poll", async () => {
		const calls: AppStateOptions[] = [];
		const start = performance.now();
		const result = await run(["wait-for", "Editor", "--text", "save", "--json"], async (pid, options) => {
			expect(pid).toBe(42);
			calls.push(options ?? {});
			return calls.length === 1 ? { ...state, elements: [other] } : state;
		});
		expect(performance.now() - start).toBeGreaterThanOrEqual(25);
		expect(calls).toHaveLength(2);
		expect(calls[1]).toMatchObject({ windowId: 91, includeScreenshot: false });
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, matches: [{ id: 73 }] });
	});

	it("reports gone only after a complete observation of the same window", async () => {
		let count = 0;
		const result = await run(["wait-for", "42", "--role", "Button", "--gone", "--json"], async () => {
			return ++count === 1 ? state : { ...state, elements: [other] };
		});
		expect(count).toBe(2);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, status: "gone", windowId: 91, matches: [] });
	});

	it("stops scanning at the first match while waiting for disappearance and rejects a partial miss", async () => {
		let reads = 0;
		let extraVisits = 0;
		const tail = {
			...other,
			get role() {
				extraVisits++;
				return other.role;
			},
		};
		const result = await run(["wait-for", "42", "--role", "Button", "--gone", "--json"], async () =>
			++reads === 1
				? { ...state, elements: [button, tail] }
				: { ...state, elements: [other], elementsTruncated: true },
		);
		expect(extraVisits).toBe(0);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, status: "unknown" });
	});

	it("points a complete find miss at the observed window without printing its contents", async () => {
		const miss = await run(["find", "Editor", "--text", "absent"], async () => ({
			...state,
			windowId: 137,
			windowTitle: "Private document",
		}));
		expect(miss.exitCode).toBe(1);
		expect(miss.stdout).toContain("opencua apps state 42 --window-id 137");
		expect(miss.stdout).not.toContain("Private document");
		expect(miss.stdout).not.toContain("Draft");
	});

	it("reports a complete miss and marks positive matches from a partial tree", async () => {
		const miss = await run(["find", "Editor", "--text", "absent", "--json"]);
		expect(miss.exitCode).toBe(1);
		expect(JSON.parse(miss.stdout)).toMatchObject({ status: "not-found", partial: false, matches: [] });
		const hit = await run(["find", "Editor", "--label", "Save As", "--json"], async () => ({
			...state,
			elementsTruncated: true,
		}));
		expect(hit.exitCode).toBe(0);
		expect(JSON.parse(hit.stdout)).toMatchObject({ status: "found", partial: true, matches: [{ id: 73 }] });
	});

	it("distinguishes unknown from an observed miss for both find and --gone", async () => {
		const { windowId: _windowId, ...missing } = state;
		const windowCandidates = [91, 92].map((id) => ({ id, title: `Doc ${id}`, bounds: frame }));
		for (const change of [
			{ axAvailable: false },
			{ windowContentUnavailable: true },
			{ treeOmitted: true },
			{ treeSkipped: true },
			{ elements: [] },
			{ elementsTruncated: true },
			{ readTimedOut: true },
			{ windowless: true as const },
			{ appOnly: true as const },
			{ windowCandidates },
			{ pid: 99 },
		]) {
			for (const args of [
				["find", "Editor"],
				["wait-for", "Editor", "--gone"],
			]) {
				const result = await run([...args, "--text", "absent", "--json"], async () => ({ ...state, ...change }));
				expect(result.exitCode).not.toBe(0);
				expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, status: "unknown" });
			}
		}
		for (const snapshot of [missing, { ...state, windowId: 92 }]) {
			const result = await run(
				["wait-for", "42", "--window-id", "91", "--gone", "--text", "absent"],
				async () => snapshot,
			);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr).toContain("window");
		}
		const chosen = await run(["find", "Editor", "--window-id", "91", "--text", "save"], async () => ({
			...state,
			windowCandidates,
		}));
		expect(chosen.stdout).toContain("#73");
		const denied = await run(["find", "Editor", "--text", "absent"], async () => ({
			...state,
			axAvailable: false,
			axUnavailable: "accessibility-permission",
		}));
		expect(denied.exitCode).toBe(3);
		expect(denied.stderr).toContain("opencua doctor");
	});

	it("times out even when the initial AX read stalls and never accepts a late match", async () => {
		let finish: ((value: AppState) => void) | undefined;
		const stalled = new Promise<AppState>((resolve) => {
			finish = resolve;
		});
		try {
			const result = await run(["wait-for", "42", "--text", "save", "--timeout-ms", "30", "--json"], () => stalled);
			expect(result.exitCode).not.toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, status: "timeout" });
		} finally {
			finish?.(state);
		}
	});

	it("stops on cancellation during a read even if the condition now matches", async () => {
		const controller = new AbortController();
		let reads = 0;
		const args = ["wait-for", "Editor", "--role", "button", "--json"];
		const read = async () => {
			reads++;
			controller.abort();
			return state;
		};
		const result = await run(args, read, controller.signal);
		expect(result.exitCode).not.toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, status: "cancelled" });
		const alreadyCancelled = await run(args, read, controller.signal);
		expect(alreadyCancelled.exitCode).toBe(130);
		expect(reads).toBe(1);
	});
});
