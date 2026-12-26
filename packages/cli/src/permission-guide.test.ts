import { describe, expect, it } from "bun:test";
import type { AutomationStatus } from "@opencua/core";
import { PRIVACY_PANES } from "./doctor.js";
import type { DragPanelLauncher, DragPanelOptions } from "./permission-drag.js";
import type { EntryNotes } from "./permission-entries.js";
import {
	DRAG_PANEL_TITLE,
	type GrantDependencies,
	type HelperPermissions,
	grantPermissions,
	requestPermissionIfNeeded,
} from "./permission-guide.js";

interface FakeMac {
	state: {
		accessibility: boolean;
		screenRecording: boolean;
		microphone?: boolean;
		automation: Record<string, AutomationStatus>;
	};
	/** What the person does when a dialog or pane shows up for a kind. */
	readonly onRequest: Record<string, () => void>;
	/** Whether the person switches it on while the guide waits, per wait. */
	readonly switchesOn: boolean[];
	/** The pane the guide opened last. */
	pane?: string;
}

/** The person switches on what the pane the guide opened last is for. */
function switchOnOpenedPane(mac: FakeMac): void {
	if (mac.pane === PRIVACY_PANES.microphone) {
		mac.state.microphone = true;
	} else if (mac.pane === PRIVACY_PANES.accessibility) {
		mac.state.accessibility = true;
	} else if (mac.pane === PRIVACY_PANES.screenRecording) {
		mac.state.screenRecording = true;
	} else if (mac.pane === PRIVACY_PANES.automation) {
		mac.state.automation["com.apple.finder"] = "granted";
	}
}

interface ShownPanel {
	readonly app: string;
	readonly title: string;
	readonly options: DragPanelOptions;
}

/** A drag panel launcher that records what it shows; `available: false` acts as a missing native binary. */
function fakeDragPanel(calls: string[], available: boolean, shown: ShownPanel[] = []): DragPanelLauncher {
	return {
		show: (app, title, options) => {
			if (!available) {
				return undefined;
			}
			calls.push(`show panel ${app}`);
			shown.push({ app, title, options });
			return {
				close: () => {
					calls.push("close panel");
				},
			};
		},
		reveal: (app) => {
			calls.push(`reveal ${app}`);
		},
	};
}

function fake(mac: FakeMac) {
	const calls: string[] = [];
	const printed: string[] = [];
	let notes: EntryNotes = {};
	const read = (): HelperPermissions => ({ ...mac.state, automation: { ...mac.state.automation } });
	const deps: GrantDependencies = {
		read,
		request: (kinds) => {
			calls.push(`request ${kinds.join(",")}`);
			for (const kind of kinds) {
				mac.onRequest[kind]?.();
			}
			const automation = Object.fromEntries(
				kinds
					.filter((kind) => kind.startsWith("automation"))
					.map((kind) => {
						const bundleId = kind.slice(kind.indexOf(":") + 1);
						return [bundleId, mac.state.automation[bundleId] ?? "not-running"];
					}),
			);
			return {
				accessibility: mac.state.accessibility,
				screenRecording: mac.state.screenRecording,
				...(mac.state.microphone !== undefined ? { microphone: mac.state.microphone } : {}),
				automation,
			};
		},
		openUrl: async (url) => {
			calls.push(`open ${url}`);
			mac.pane = url;
			return true;
		},
		identity: () => ({ cdhash: "9f34b353", requirement: 'cdhash H"9f34b353"' }),
		notes: {
			read: () => notes,
			write: (next) => {
				notes = next;
			},
		},
		macosVersion: () => "26.4",
		settingsRunning: () => false,
		quitSettings: async () => true,
		confirm: async () => false,
		waitFor: async (granted) => {
			calls.push("wait");
			if (mac.switchesOn.shift() === true) {
				mac.onRequest["switch-on"]?.();
			}
			return granted();
		},
		print: (text) => {
			printed.push(text);
		},
	};
	return { deps, calls, printed: () => printed.join("\n") };
}

describe("#given a fresh helper with nothing granted #when a person runs the guide #then the helper asks macOS once and the guide waits for each switch", () => {
	it("asks for Accessibility and Screen Recording together, walks both panes, then each Automation target, and reports what is granted", async () => {
		const mac: FakeMac = {
			state: {
				accessibility: false,
				screenRecording: false,
				automation: { "com.apple.systemevents": "not-determined", "com.apple.finder": "denied" },
			},
			onRequest: {
				"automation:com.apple.systemevents": () => {
					mac.state.automation["com.apple.systemevents"] = "granted";
				},
				"switch-on": () => switchOnOpenedPane(mac),
			},
			switchesOn: [true, true, true],
		};
		const { deps, calls, printed } = fake(mac);

		const outcome = await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: ["com.apple.Safari"] },
			deps,
		);

		expect(calls).toEqual([
			"request accessibility,screen-recording",
			`open ${PRIVACY_PANES.accessibility}`,
			"wait",
			`open ${PRIVACY_PANES.screenRecording}`,
			"wait",
			"request automation:com.apple.systemevents",
			"request automation:com.apple.finder",
			`open ${PRIVACY_PANES.automation}`,
			"wait",
			"request automation-status:com.apple.finder",
			"request automation:com.apple.safari",
		]);
		expect(outcome).toEqual({
			granted: ["Accessibility", "Screen Recording", "Automation of System Events", "Automation of Finder"],
			missing: [],
			optionalMissing: [],
			notAsked: ["Automation of Safari"],
		});
		expect(printed()).toContain("Restart your MCP clients");
	});

	it("records a skipped grant as missing and points at the command that finishes it", async () => {
		const mac: FakeMac = {
			state: { accessibility: true, screenRecording: false, automation: {} },
			onRequest: {},
			switchesOn: [false],
		};
		const { deps, printed } = fake(mac);

		const outcome = await grantPermissions({ mode: "terminal", openPanes: false, extraAutomationTargets: [] }, deps);

		expect(outcome.missing).toEqual(["Screen Recording"]);
		expect(printed()).toContain(`open "${PRIVACY_PANES.screenRecording}"`);
		expect(printed()).toContain("opencua permissions grant");
	});
});

describe("#given an Automation dialog closed without an answer #when the guide asks #then it neither waits nor asks again", () => {
	it("reports the app as an optional grant still off and points at the command that asks again", async () => {
		const mac: FakeMac = {
			state: {
				accessibility: true,
				screenRecording: true,
				automation: { "com.apple.systemevents": "not-determined" },
			},
			onRequest: {},
			switchesOn: [],
		};
		const { deps, calls, printed } = fake(mac);

		const outcome = await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, deps);

		expect(calls).toEqual(["request automation:com.apple.systemevents"]);
		expect(outcome).toEqual({
			granted: [],
			missing: [],
			optionalMissing: ["Automation of System Events"],
			notAsked: [],
		});
		expect(printed()).toContain("macOS recorded no answer");
	});
});

describe("#given nobody who can switch anything on #when the guide reports #then it shows no dialog and lists what is missing", () => {
	it("never asks macOS and reports every missing grant", async () => {
		const mac: FakeMac = {
			state: {
				accessibility: false,
				screenRecording: true,
				automation: { "com.apple.systemevents": "not-determined" },
			},
			onRequest: {},
			switchesOn: [],
		};
		const { deps, calls } = fake(mac);

		const outcome = await grantPermissions({ mode: "report", openPanes: true, extraAutomationTargets: [] }, deps);

		expect(calls).toEqual([]);
		expect(outcome.missing).toEqual(["Accessibility"]);
		expect(outcome.optionalMissing).toEqual(["Automation of System Events"]);
	});
});

describe("#given an agent running the guide with no terminal #when a person is at the Mac #then it watches each switch and moves on", () => {
	it("asks macOS once, opens each pane and watches, and names a switch left off as not switched on in time", async () => {
		const mac: FakeMac = {
			state: { accessibility: false, screenRecording: false, automation: {} },
			onRequest: { "switch-on": () => switchOnOpenedPane(mac) },
			switchesOn: [true, false],
		};
		const { deps, calls, printed } = fake(mac);

		const outcome = await grantPermissions({ mode: "watch", openPanes: true, extraAutomationTargets: [] }, deps);

		expect(calls).toEqual([
			"request accessibility,screen-recording",
			`open ${PRIVACY_PANES.accessibility}`,
			"wait",
			`open ${PRIVACY_PANES.screenRecording}`,
			"wait",
		]);
		expect(outcome.granted).toEqual(["Accessibility"]);
		expect(outcome.missing).toEqual(["Screen Recording"]);
		expect(printed()).toContain("moves on by itself");
		expect(printed()).toContain("not switched on in time");
		expect(printed()).not.toContain("type s");
	});
});

describe("#given a permission changes while the guide is open #when the next pane is considered #then it uses a fresh helper report", () => {
	it("opens no Screen Recording pane after a fresh report says it was switched on during the Accessibility wait", async () => {
		const mac: FakeMac = {
			state: { accessibility: false, screenRecording: false, automation: {} },
			onRequest: {
				"switch-on": () => {
					mac.state.accessibility = true;
					mac.state.screenRecording = true;
				},
			},
			switchesOn: [true],
		};
		const { deps, calls } = fake(mac);

		const outcome = await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, deps);

		expect(calls).toEqual(["request accessibility,screen-recording", `open ${PRIVACY_PANES.accessibility}`, "wait"]);
		expect(outcome).toEqual({
			granted: ["Accessibility", "Screen Recording"],
			missing: [],
			optionalMissing: [],
			notAsked: [],
		});
	});

	it("reports an unreadable final check separately from a permission still reported off", async () => {
		const mac = fake({
			state: { accessibility: false, screenRecording: true, automation: {} },
			onRequest: {},
			switchesOn: [],
		});
		let reads = 0;
		const deps: GrantDependencies = {
			...mac.deps,
			read: () => {
				reads += 1;
				return reads === 3 ? undefined : mac.deps.read();
			},
			waitFor: async () => false,
		};

		const outcome = await grantPermissions({ mode: "terminal", openPanes: false, extraAutomationTargets: [] }, deps);

		expect(outcome.missing).toEqual(["Accessibility"]);
		expect(mac.printed()).toContain(
			"Could not verify Accessibility: the helper did not return a fresh permission report.",
		);
		expect(mac.printed()).not.toContain("latest check from");
	});

	it("uses the final fresh report when a grant lands just after the wait expires", async () => {
		const state = { accessibility: false, screenRecording: true, automation: {} };
		const mac = fake({
			state,
			onRequest: {},
			switchesOn: [],
		});
		const deps: GrantDependencies = {
			...mac.deps,
			waitFor: async () => {
				state.accessibility = true;
				mac.deps.read();
				return false;
			},
		};
		const outcome = await grantPermissions({ mode: "terminal", openPanes: false, extraAutomationTargets: [] }, deps);

		expect(outcome).toEqual({ granted: ["Accessibility"], missing: [], optionalMissing: [], notAsked: [] });
	});
});

describe("#given Accessibility and Screen Recording on and Automation of Finder refused #when the person leaves it off #then only the optional list holds it", () => {
	it("opens the Automation pane, waits once, and reports no required grant as missing", async () => {
		const mac: FakeMac = {
			state: { accessibility: true, screenRecording: true, automation: { "com.apple.finder": "denied" } },
			onRequest: {},
			switchesOn: [false],
		};
		const { deps, calls } = fake(mac);

		const outcome = await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, deps);

		expect(calls).toEqual([
			"request automation:com.apple.finder",
			`open ${PRIVACY_PANES.automation}`,
			"wait",
			"request automation-status:com.apple.finder",
		]);
		expect(outcome).toEqual({
			granted: [],
			missing: [],
			optionalMissing: ["Automation of Finder"],
			notAsked: [],
		});
	});
});

describe("#given an Accessibility switch that shows on for an earlier build of the helper #when the guide asks #then it clears that stale decision first", () => {
	// On bob-mini (macOS 26.7) the TCC row for dev.opencua.mcp read auth_value 2 (on) with the csreq of the previous
	// ad-hoc build, so System Settings showed the switch on while macOS refused the rebuilt helper.
	it("resets Accessibility before the request and ends with it granted", async () => {
		let stale = true;
		let pending = false;
		const mac: FakeMac = {
			state: { accessibility: false, screenRecording: true, automation: {} },
			onRequest: {
				accessibility: () => {
					pending = !stale;
				},
				"switch-on": () => {
					if (pending) mac.state.accessibility = true;
				},
			},
			switchesOn: [true],
		};
		const { deps, calls } = fake(mac);

		const outcome = await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: [] },
			{
				...deps,
				resetDecision: (service) => {
					calls.push(`reset ${service}`);
					stale = false;
				},
			},
		);

		expect(calls.slice(0, 2)).toEqual(["reset Accessibility", "request accessibility"]);
		expect(outcome.granted).toEqual(["Accessibility"]);
	});

	it("never clears a decision when the helper's report could not be read", async () => {
		const mac: FakeMac = {
			state: { accessibility: true, screenRecording: true, automation: {} },
			onRequest: {},
			switchesOn: [false, false],
		};
		const { deps, calls } = fake(mac);
		let reads = 0;
		// The first read answers, so the guide starts; every later read fails, as a helper that timed out would.
		const read = () => (reads++ === 0 ? deps.read() : undefined);

		await grantPermissions(
			{ mode: "terminal", openPanes: false, extraAutomationTargets: [] },
			{ ...deps, read, resetDecision: (service) => calls.push(`reset ${service}`) },
		);

		expect(calls.filter((call) => call.startsWith("reset"))).toEqual([]);
	});
});

describe("#given an earlier Screen Recording decision on record #when the guide asks #then it clears that decision first so macOS shows its dialog", () => {
	function staleMac() {
		let stale = true;
		let pending = false;
		const mac: FakeMac = {
			state: { accessibility: true, screenRecording: false, automation: {} },
			onRequest: {
				// macOS answers without a dialog, and adds nothing to switch on, while the old decision stands.
				"screen-recording": () => {
					pending = !stale;
				},
				"switch-on": () => {
					if (pending) {
						mac.state.screenRecording = true;
					}
				},
			},
			switchesOn: [true],
		};
		const clear = (): void => {
			stale = false;
		};
		return { mac, clear };
	}

	it("resets ScreenCapture before the request and ends with Screen Recording granted", async () => {
		const { mac, clear } = staleMac();
		const { deps, calls } = fake(mac);
		const reset: GrantDependencies = {
			...deps,
			resetDecision: (service) => {
				calls.push(`reset ${service}`);
				clear();
			},
		};

		const outcome = await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, reset);

		expect(calls.slice(0, 2)).toEqual(["reset ScreenCapture", "request screen-recording"]);
		expect(outcome.granted).toEqual(["Screen Recording"]);
	});

	it("tells how to add the helper with + when macOS leaves it out of the list and there is no drag panel", async () => {
		const { mac } = staleMac();
		const { deps, calls, printed } = fake(mac);
		const helperApp = "/Users/someone/.opencua/app/packages/mcp/dist/opencua-mcp.app";

		await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: [], helperApp },
			{ ...deps, dragPanel: fakeDragPanel(calls, false) },
		);

		expect(printed()).toContain(`paste ${helperApp}, choose Open`);
	});

	it("never resets a permission that is already granted", async () => {
		const { mac } = staleMac();
		mac.state.screenRecording = true;
		const { deps, calls } = fake(mac);

		await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: [] },
			{ ...deps, resetDecision: (service) => calls.push(`reset ${service}`) },
		);

		expect(calls).not.toContain("reset ScreenCapture");
	});
});

describe("#given a helper macOS left out of the Screen Recording list after it asked (issue #69) #when the guide opens that pane #then the helper app is offered at the list", () => {
	it("starts the panel through the helper, which holds Accessibility by then, with the line that says to drag it in", async () => {
		const helperApp = "/Users/someone/.opencua/app/packages/mcp/dist/opencua-mcp.app";
		const mac: FakeMac = {
			state: { accessibility: true, screenRecording: false, automation: {} },
			onRequest: { "switch-on": () => switchOnOpenedPane(mac) },
			switchesOn: [true],
		};
		const { deps, calls } = fake(mac);
		const shown: ShownPanel[] = [];
		// macOS answers the request and still holds no entry for the helper.
		const read = (): HelperPermissions => ({
			...mac.state,
			automation: {},
			decisions: { accessibility: "granted", screenRecording: mac.state.screenRecording ? "granted" : "none" },
		});

		const outcome = await grantPermissions(
			{ mode: "watch", openPanes: true, extraAutomationTargets: [], helperApp },
			{ ...deps, read, dragPanel: fakeDragPanel(calls, true, shown) },
		);

		expect(calls).toEqual([
			"request screen-recording",
			`open ${PRIVACY_PANES.screenRecording}`,
			`show panel ${helperApp}`,
			"wait",
			"close panel",
		]);
		expect(shown).toEqual([
			{ app: helperApp, title: DRAG_PANEL_TITLE, options: { helperReadsLists: true, earlierBuildListed: false } },
		]);
		expect(outcome.granted).toEqual(["Screen Recording"]);
	});
});

describe("#given a helper missing from the privacy lists #when the guide opens each pane #then a drag panel is attached for each missing permission and closed once it is granted", () => {
	const helperApp = "/Users/someone/src/opencua/packages/mcp/dist/opencua-mcp.app";

	function missingBoth(switchesOn: boolean[]): FakeMac {
		const mac: FakeMac = {
			state: { accessibility: false, screenRecording: false, automation: {} },
			onRequest: { "switch-on": () => switchOnOpenedPane(mac) },
			switchesOn,
		};
		return mac;
	}

	const panelCalls = (calls: readonly string[]) =>
		calls.filter((call) => call.startsWith("open ") || call.includes("panel") || call === "wait");

	it("shows the panel after opening each missing pane and closes it when the switch is on", async () => {
		const { deps, calls, printed } = fake(missingBoth([true, true]));

		const outcome = await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: [], helperApp },
			{ ...deps, dragPanel: fakeDragPanel(calls, true) },
		);

		expect(panelCalls(calls)).toEqual([
			`open ${PRIVACY_PANES.accessibility}`,
			`show panel ${helperApp}`,
			"wait",
			"close panel",
			`open ${PRIVACY_PANES.screenRecording}`,
			`show panel ${helperApp}`,
			"wait",
			"close panel",
		]);
		expect(outcome.granted).toEqual(["Accessibility", "Screen Recording"]);
		expect(printed()).toContain('drag the "opencua-mcp" row');
		expect(printed()).not.toContain("Command-Shift-G");
	});

	it("shows no panel for a permission that is already granted, and closes it when the person skips", async () => {
		const mac = missingBoth([false]);
		mac.state.accessibility = true;
		const { deps, calls } = fake(mac);

		const outcome = await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: [], helperApp },
			{ ...deps, dragPanel: fakeDragPanel(calls, true) },
		);

		expect(panelCalls(calls)).toEqual([
			`open ${PRIVACY_PANES.screenRecording}`,
			`show panel ${helperApp}`,
			"wait",
			"close panel",
		]);
		expect(outcome.missing).toEqual(["Screen Recording"]);
	});

	it("falls back to the + instructions and selects the helper in Finder once when the panel binary is missing", async () => {
		const { deps, calls, printed } = fake(missingBoth([true, true]));

		const outcome = await grantPermissions(
			{ mode: "terminal", openPanes: true, extraAutomationTargets: [], helperApp },
			{ ...deps, dragPanel: fakeDragPanel(calls, false) },
		);

		expect(calls.filter((call) => call.includes("panel"))).toEqual([]);
		expect(calls.filter((call) => call.startsWith("reveal "))).toEqual([`reveal ${helperApp}`]);
		expect(printed()).toContain(`paste ${helperApp}, choose Open`);
		expect(outcome.granted).toEqual(["Accessibility", "Screen Recording"]);
	});

	it("starts the panel from the CLI for Accessibility and through the helper once the helper holds Accessibility", async () => {
		const { deps, calls } = fake(missingBoth([true, true]));
		const shown: ShownPanel[] = [];

		await grantPermissions(
			{ mode: "watch", openPanes: true, extraAutomationTargets: [], helperApp },
			{ ...deps, dragPanel: fakeDragPanel(calls, true, shown) },
		);

		expect(shown.map((panel) => panel.options.helperReadsLists)).toEqual([false, true]);
	});

	it("attaches nothing and opens no Finder window with --no-open or in report mode", async () => {
		for (const mode of ["terminal", "report"] as const) {
			const { deps, calls } = fake(missingBoth([false, false]));

			await grantPermissions(
				{ mode, openPanes: mode === "report", extraAutomationTargets: [], helperApp },
				{ ...deps, dragPanel: fakeDragPanel(calls, true) },
			);

			expect(calls.filter((call) => call.includes("panel") || call.startsWith("reveal "))).toEqual([]);
		}
	});
});

describe("#given all permissions are already granted #when the guide runs #then it short-circuits after one read without prompting or opening System Settings (G1)", () => {
	it("returns immediately with zero requests, pane opens, waits, or extra reads", async () => {
		const mac: FakeMac = {
			state: {
				accessibility: true,
				screenRecording: true,
				automation: { "com.apple.systemevents": "granted", "com.apple.finder": "granted" },
			},
			onRequest: {},
			switchesOn: [],
		};
		const { deps, calls, printed } = fake(mac);
		let readCount = 0;
		const countedDeps: GrantDependencies = {
			...deps,
			read: () => {
				readCount += 1;
				return deps.read();
			},
			dragPanel: fakeDragPanel(calls, true),
		};

		const outcome = await grantPermissions(
			{
				mode: "terminal",
				openPanes: true,
				extraAutomationTargets: [],
				helperApp: "/Applications/opencua-mcp.app",
			},
			countedDeps,
		);

		expect(readCount).toBe(1);
		expect(calls).toEqual([]);
		expect(outcome).toEqual({ granted: [], missing: [], optionalMissing: [], notAsked: [] });
		expect(printed()).toContain('ok  Accessibility is granted to "opencua-mcp".');
		expect(printed()).toContain('ok  Screen Recording is granted to "opencua-mcp".');
		expect(printed()).toContain('ok  "opencua-mcp" may control System Events.');
		expect(printed()).toContain('ok  "opencua-mcp" may control Finder.');
	});
});

describe("#given missing required permissions in interactive walk #when macOS popups and panes are guided #then it warns against clicking Open System Settings on popups, deduplicates pane opens, and numbers steps (G2, G3)", () => {
	it("tells the user to dismiss popups instead of choosing Open System Settings and prints Step 1/2 and Step 2/2", async () => {
		const mac: FakeMac = {
			state: { accessibility: false, screenRecording: false, automation: {} },
			onRequest: { "switch-on": () => switchOnOpenedPane(mac) },
			switchesOn: [true, true],
		};
		const { deps, printed } = fake(mac);

		await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, deps);

		const text = printed();
		expect(text).toContain('do not click "Open System Settings" on it');
		expect(text).not.toContain("choose Open System Settings");
		expect(text).toContain("Step 1/2: Accessibility lets");
		expect(text).toContain("Step 2/2: Screen Recording lets");
	});

	it("opens the Automation pane only once when two consecutive Automation targets are denied", async () => {
		const mac: FakeMac = {
			state: {
				accessibility: true,
				screenRecording: true,
				automation: { "com.apple.systemevents": "denied", "com.apple.finder": "denied" },
			},
			onRequest: {},
			switchesOn: [false, false],
		};
		const { deps, calls, printed } = fake(mac);

		await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, deps);

		const automationOpens = calls.filter((call) => call === `open ${PRIVACY_PANES.automation}`);
		expect(automationOpens).toHaveLength(1);
		expect(printed()).toContain("System Settings > Privacy & Security > Automation is already open.");
	});
});

describe("#given a non-SystemEvents Automation target is already not-running #when the guide runs #then it skips asking without printing choose Allow (G4)", () => {
	it("records Finder as notAsked without calling request or printing choose Allow, while still asking for System Events", async () => {
		const mac: FakeMac = {
			state: {
				accessibility: true,
				screenRecording: true,
				automation: { "com.apple.systemevents": "not-running", "com.apple.finder": "not-running" },
			},
			onRequest: {},
			switchesOn: [],
		};
		const { deps, calls, printed } = fake(mac);

		const outcome = await grantPermissions({ mode: "terminal", openPanes: true, extraAutomationTargets: [] }, deps);

		expect(calls).toEqual(["request automation:com.apple.systemevents"]);
		expect(outcome.notAsked).toEqual(["Automation of System Events", "Automation of Finder"]);
		expect(printed()).not.toContain('control "Finder", choose Allow');
	});
});

describe("#given opencua permissions request #when the permission is already authorized #then it does not trigger a macOS prompt (G6)", () => {
	it("skips request() when check() returns authorized and calls request() otherwise", async () => {
		const requested: string[] = [];
		const authorized = await requestPermissionIfNeeded(
			{
				check: async () => "authorized",
				request: async (kind) => {
					requested.push(kind);
				},
			},
			"accessibility",
		);
		expect(authorized).toEqual({ alreadyGranted: true });
		expect(requested).toEqual([]);

		const denied = await requestPermissionIfNeeded(
			{
				check: async () => "denied",
				request: async (kind) => {
					requested.push(kind);
				},
			},
			"accessibility",
		);
		expect(denied).toEqual({ alreadyGranted: false });
		expect(requested).toEqual(["accessibility"]);
	});
});

describe("#given buddy onboarding with includeMicrophone #when permissions are granted in HeyClicky order #then Microphone is requested first before Accessibility and Screen Recording drag-and-drop", () => {
	it("requests Microphone first, grants it via native dialog without opening Privacy_Microphone, then opens Accessibility and Screen Recording with drag panel", async () => {
		const mac: FakeMac = {
			state: {
				microphone: false,
				accessibility: false,
				screenRecording: false,
				automation: {},
			},
			onRequest: {
				microphone: () => {
					mac.state.microphone = true;
				},
				"switch-on": () => switchOnOpenedPane(mac),
			},
			switchesOn: [true, true],
		};
		const { deps, calls } = fake(mac);
		const shown: ShownPanel[] = [];
		const outcome = await grantPermissions(
			{
				mode: "terminal",
				openPanes: true,
				extraAutomationTargets: [],
				helperApp: "/Applications/opencua-mcp.app",
				includeMicrophone: true,
			},
			{ ...deps, dragPanel: fakeDragPanel(calls, true, shown) },
		);

		expect(calls[0]).toBe("request microphone");
		expect(calls).not.toContain(`open ${PRIVACY_PANES.microphone}`);
		expect(calls).toContain(`open ${PRIVACY_PANES.accessibility}`);
		expect(calls).toContain(`open ${PRIVACY_PANES.screenRecording}`);
		expect(shown.length).toBe(2);
		expect(outcome.granted).toEqual(["Microphone", "Accessibility", "Screen Recording"]);
		expect(outcome.missing).toEqual([]);
	});

	it("opens Privacy_Microphone and waits when the native Microphone prompt is denied", async () => {
		const mac: FakeMac = {
			state: {
				microphone: false,
				accessibility: true,
				screenRecording: true,
				automation: {},
			},
			onRequest: {
				"switch-on": () => switchOnOpenedPane(mac),
			},
			switchesOn: [true],
		};
		const { deps, calls } = fake(mac);

		const outcome = await grantPermissions(
			{
				mode: "terminal",
				openPanes: true,
				extraAutomationTargets: [],
				includeMicrophone: true,
			},
			deps,
		);

		expect(calls).toContain("request microphone");
		expect(calls).toContain(`open ${PRIVACY_PANES.microphone}`);
		expect(outcome.granted).toEqual(["Microphone"]);
		expect(outcome.missing).toEqual([]);
	});

	it("skips all prompts and opens zero panes when Microphone, Accessibility, and Screen Recording are already granted", async () => {
		const mac: FakeMac = {
			state: {
				microphone: true,
				accessibility: true,
				screenRecording: true,
				automation: {},
			},
			onRequest: {},
			switchesOn: [],
		};
		const { deps, calls, printed } = fake(mac);

		const outcome = await grantPermissions(
			{
				mode: "terminal",
				openPanes: true,
				extraAutomationTargets: [],
				includeMicrophone: true,
			},
			deps,
		);

		expect(calls).toEqual([]);
		expect(outcome.granted).toEqual([]);
		expect(outcome.missing).toEqual([]);
		expect(printed()).toContain("Microphone is granted");
	});
});
