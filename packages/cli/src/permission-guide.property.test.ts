import { describe, expect, it } from "bun:test";
import type { AutomationStatus } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import type { DragPanelLauncher } from "./permission-drag.js";
import type { CodeIdentity, EntryNotes, TccService } from "./permission-entries.js";
import { type GrantDependencies, type GrantMode, type GrantOptions, grantPermissions } from "./permission-guide.js";

interface MutableState {
	accessibility: boolean;
	screenRecording: boolean;
	automation: Record<string, AutomationStatus>;
}

function noPanel(): DragPanelLauncher {
	return {
		show: () => undefined,
		reveal: () => {},
	};
}

function baseDeps(state: MutableState, switches: boolean[], calls: string[]): GrantDependencies {
	let pending: "accessibility" | "screenRecording" | undefined;
	return {
		read: () => ({ ...state, automation: { ...state.automation } }),
		request: (kinds) => {
			calls.push(`request ${kinds.join(",")}`);
			const kind = kinds[0] ?? "";
			if (kind === "accessibility") pending = "accessibility";
			if (kind === "screen-recording") pending = "screenRecording";
			const automation: Record<string, AutomationStatus> = {};
			for (const k of kinds) {
				if (k.startsWith("automation")) {
					const id = k.slice(k.indexOf(":") + 1);
					automation[id] = state.automation[id] ?? "not-running";
				}
			}
			return { automation };
		},
		openUrl: async () => false,
		waitFor: async (granted) => {
			if (switches.shift() === true && pending !== undefined) {
				state[pending] = true;
			}
			return granted();
		},
		identity: () => THIS_BUILD,
		notes: { read: () => ({}), write: () => {} },
		macosVersion: () => "26.4",
		settingsRunning: () => false,
		quitSettings: async () => true,
		confirm: async () => false,
		print: () => {},
		dragPanel: noPanel(),
	};
}

const OLD_BUILD: CodeIdentity = { cdhash: "56e55346", requirement: 'cdhash H"56e55346"' };
const THIS_BUILD: CodeIdentity = { cdhash: "9f34b353", requirement: 'cdhash H"9f34b353"' };
const SERVICE_OF_KIND: Readonly<Record<string, TccService>> = {
	accessibility: "Accessibility",
	"screen-recording": "ScreenCapture",
};

type Entry = "none" | "old-on" | "this-off";

/** What macOS holds per service, as the helper would read it: a missing entry, an earlier build's, or this build's. */
function entriesMac(start: Readonly<Record<TccService, Entry>>, startNotes: EntryNotes, settingsOpen: boolean) {
	const entries: Record<TccService, Entry> = { ...start };
	let notes = startNotes;
	let open = settingsOpen;
	const calls: string[] = [];
	const decision = (service: TccService) => (entries[service] === "none" ? "none" : "denied");
	const deps: GrantDependencies = {
		read: () => ({
			accessibility: false,
			screenRecording: false,
			automation: {},
			decisions: { accessibility: decision("Accessibility"), screenRecording: decision("ScreenCapture") },
		}),
		request: (kinds) => {
			calls.push(`request ${kinds.join(",")} ${open ? "open" : "closed"}`);
			for (const kind of kinds) {
				const service = SERVICE_OF_KIND[kind];
				if (service !== undefined) entries[service] = "this-off";
			}
			return {};
		},
		openUrl: async () => {
			open = true;
			return true;
		},
		resetDecision: (service) => {
			calls.push(`reset ${service} ${open ? "open" : "closed"}`);
			entries[service] = "none";
		},
		identity: () => THIS_BUILD,
		notes: {
			read: () => notes,
			write: (next) => {
				notes = next;
			},
		},
		macosVersion: () => "26.4",
		settingsRunning: () => open,
		quitSettings: async () => {
			calls.push("quit");
			open = false;
			return true;
		},
		confirm: async () => false,
		waitFor: async (granted) => granted(),
		print: () => {},
		dragPanel: noPanel(),
	};
	return {
		deps,
		calls,
		notes: () => notes,
		quitByPerson: () => {
			open = false;
		},
	};
}

const entryGen = gen.pick<Entry>(["none", "old-on", "this-off"]);
const noteGen = gen.pick<"none" | "old" | "this">(["none", "old", "this"]);

function notesOf(accessibility: "none" | "old" | "this", screenCapture: "none" | "old" | "this"): EntryNotes {
	const of = (kind: "none" | "old" | "this") =>
		kind === "none" ? undefined : { ...(kind === "old" ? OLD_BUILD : THIS_BUILD), granted: kind === "old" };
	const accessibilityNote = of(accessibility);
	const screenCaptureNote = of(screenCapture);
	return {
		...(accessibilityNote === undefined ? {} : { Accessibility: accessibilityNote }),
		...(screenCaptureNote === undefined ? {} : { ScreenCapture: screenCaptureNote }),
	};
}

describe("permission guide properties", () => {
	it("#given any entries, notes and System Settings state #when the guide runs for an agent #then it clears nothing under an open System Settings, never quits it, and clears an entry at most once right before asking again (issue #70)", async () => {
		const run = await forAllAsync(
			gen.record({
				accessibility: entryGen,
				screenCapture: entryGen,
				accessibilityNote: noteGen,
				screenCaptureNote: noteGen,
				settingsOpen: gen.bool(),
				mode: gen.pick<GrantMode>(["terminal", "watch", "register", "report"]),
			}),
			async (v) => {
				const mac = entriesMac(
					{ Accessibility: v.accessibility, ScreenCapture: v.screenCapture },
					notesOf(v.accessibilityNote, v.screenCaptureNote),
					v.settingsOpen,
				);
				await grantPermissions({ mode: v.mode, openPanes: true, extraAutomationTargets: [] }, mac.deps);

				const resets = mac.calls.filter((call) => call.startsWith("reset "));
				expect(mac.calls).not.toContain("quit");
				expect(mac.calls.filter((call) => call.endsWith(" open") && call.startsWith("reset "))).toEqual([]);
				expect(new Set(resets).size).toBe(resets.length);
				if (v.settingsOpen || v.mode === "register" || v.mode === "report") {
					expect(resets).toEqual([]);
				}
				const requests = mac.calls.filter((call) => call.startsWith("request "));
				expect(requests.length).toBeLessThanOrEqual(1);
				const asked = (requests[0] ?? "").split(" ")[1]?.split(",") ?? [];
				for (const reset of resets) {
					const service = reset.split(" ")[1];
					expect(asked.map((kind) => String(SERVICE_OF_KIND[kind]))).toContain(service ?? "");
					expect(mac.calls.indexOf(reset)).toBeLessThan(mac.calls.indexOf(requests[0] ?? ""));
				}
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given Screen Recording off and any helper path #when the guide asks without a drag panel #then it prints the paste path line exactly when helperApp is set (fix b711633)", async () => {
		const pathGen = gen.map(
			gen.array(gen.string({ chars: "abcXYZ019 _-.é한😀", min: 1, max: 10 }), { min: 1, max: 5 }),
			(parts) => `/${parts.join("/")}`,
		);
		const run = await forAllAsync(
			gen.record({
				path: gen.oneOf<string | undefined>(gen.constant(undefined), pathGen, pathGen),
				mode: gen.pick<GrantMode>(["terminal", "watch"]),
				openPanes: gen.bool(),
				acc: gen.bool(),
			}),
			async (v) => {
				const state: MutableState = { accessibility: v.acc, screenRecording: false, automation: {} };
				const calls: string[] = [];
				const printed: string[] = [];
				const deps: GrantDependencies = { ...baseDeps(state, [], calls), print: (t) => printed.push(t) };
				const options: GrantOptions =
					v.path === undefined
						? { mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: [] }
						: { mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: [], helperApp: v.path };
				await grantPermissions(options, deps);
				const text = printed.join("\n");
				if (v.path === undefined) {
					expect(text).not.toContain("paste ");
				} else {
					expect(text).toContain(`paste ${v.path}, choose Open`);
				}
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it("#given any entries and notes #when the guide runs again with the switches left off #then the second run clears nothing and asks macOS nothing (issue #70: no loop)", async () => {
		const run = await forAllAsync(
			gen.record({
				accessibility: entryGen,
				screenCapture: entryGen,
				accessibilityNote: noteGen,
				screenCaptureNote: noteGen,
				mode: gen.pick<GrantMode>(["terminal", "watch", "register"]),
				secondMode: gen.pick<GrantMode>(["terminal", "watch", "register"]),
			}),
			async (v) => {
				const mac = entriesMac(
					{ Accessibility: v.accessibility, ScreenCapture: v.screenCapture },
					notesOf(v.accessibilityNote, v.screenCaptureNote),
					false,
				);
				await grantPermissions({ mode: v.mode, openPanes: true, extraAutomationTargets: [] }, mac.deps);
				const first = mac.calls.length;
				// A first run that walked the panes cleared every entry that was not this build's; one that only
				// registered left those for a person, so the second run is compared in that same mode.
				const again = v.mode === "register" ? "register" : v.secondMode;
				mac.quitByPerson();
				await grantPermissions({ mode: again, openPanes: true, extraAutomationTargets: [] }, mac.deps);

				expect(mac.calls.slice(first)).toEqual([]);
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given a shown drag panel #when waiting resolves rejects or print or read throws #then every shown panel is closed exactly once (invariant inv-186)", async () => {
		const run = await forAllAsync(
			gen.record({
				wait: gen.pick(["true", "false", "reject", "readThrows"]),
				printThrows: gen.bool(),
				acc: gen.bool(),
				mode: gen.pick<GrantMode>(["terminal", "watch"]),
			}),
			async (v) => {
				let shows = 0;
				let closes = 0;
				let throwing = false;
				const state: MutableState = { accessibility: v.acc, screenRecording: false, automation: {} };
				const deps: GrantDependencies = {
					...baseDeps(state, [], []),
					read: () => {
						if (throwing) throw new Error("read failed");
						return { ...state, automation: {} };
					},
					openUrl: async () => true,
					waitFor: async (granted) => {
						if (v.wait === "reject") throw new Error("wait failed");
						if (v.wait === "readThrows") {
							throwing = true;
							try {
								return granted();
							} finally {
								throwing = false;
							}
						}
						return v.wait === "true";
					},
					print: (t) => {
						if (v.printThrows && (t.startsWith("  Waiting") || t.startsWith("  Watching")))
							throw new Error("EPIPE");
					},
					dragPanel: {
						show: () => {
							shows += 1;
							return {
								close: () => {
									closes += 1;
								},
							};
						},
						reveal: () => {},
					},
				};
				try {
					await grantPermissions(
						{
							mode: v.mode,
							openPanes: true,
							extraAutomationTargets: [],
							helperApp: "/Applications/opencua-mcp.app",
						},
						deps,
					);
				} catch {
					// settled by rejection
				}
				expect(shows).toBeGreaterThan(0);
				expect(closes).toBe(shows);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given all required and automation permissions already granted #when the guide runs in any mode #then it reads once and triggers zero prompts or pane opens (G1)", async () => {
		const targetPool = [
			"com.apple.systemevents",
			"com.apple.finder",
			"com.apple.safari",
			"com.google.chrome",
		] as const;
		const run = await forAllAsync(
			gen.record({
				mode: gen.pick<GrantMode>(["terminal", "watch", "register", "report"]),
				openPanes: gen.bool(),
				targets: gen.array(gen.pick<string>([...targetPool]), { min: 0, max: 4 }),
			}),
			async (v) => {
				const uniqueTargets = [...new Set(v.targets)];
				const automation = Object.fromEntries(uniqueTargets.map((id) => [id, "granted" as const]));
				const state: MutableState = { accessibility: true, screenRecording: true, automation };
				const calls: string[] = [];
				let reads = 0;
				const base = baseDeps(state, [], calls);
				const deps: GrantDependencies = {
					...base,
					read: () => {
						reads += 1;
						return base.read();
					},
					openUrl: async (url) => {
						calls.push(`open ${url}`);
						return true;
					},
					confirm: async () => {
						calls.push("confirm");
						return true;
					},
					quitSettings: async () => {
						calls.push("quit");
						return true;
					},
					resetDecision: (service) => {
						calls.push(`reset ${service}`);
					},
				};

				const outcome = await grantPermissions(
					{ mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: uniqueTargets },
					deps,
				);

				expect(reads).toBe(1);
				expect(calls).toEqual([]);
				expect(outcome).toEqual({ granted: [], missing: [], optionalMissing: [], notAsked: [] });
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});
