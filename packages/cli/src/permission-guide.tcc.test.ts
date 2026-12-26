import { describe, expect, it } from "bun:test";
import { PRIVACY_PANES } from "./doctor.js";
import type { DragPanelOptions } from "./permission-drag.js";
import type { CodeIdentity, EntryNotes, TccService } from "./permission-entries.js";
import {
	DRAG_PANEL_TITLE,
	type GrantDependencies,
	type GrantMode,
	type HelperPermissions,
	STALE_SWITCH_PANEL_TITLE,
	grantPermissions,
} from "./permission-guide.js";

const OLD_BUILD: CodeIdentity = { cdhash: "56e55346", requirement: 'cdhash H"56e55346"' };
const THIS_BUILD: CodeIdentity = { cdhash: "9f34b353", requirement: 'cdhash H"9f34b353"' };
const SERVICES: readonly TccService[] = ["Accessibility", "ScreenCapture"];
const SERVICE_OF_KIND: Readonly<Record<string, TccService>> = {
	accessibility: "Accessibility",
	"screen-recording": "ScreenCapture",
};
const SERVICE_OF_PANE: Readonly<Record<string, TccService>> = {
	[PRIVACY_PANES.accessibility]: "Accessibility",
	[PRIVACY_PANES.screenRecording]: "ScreenCapture",
};
const HELPER_APP = "/Users/someone/.opencua/app/packages/mcp/dist/opencua-mcp.app";

interface Row {
	readonly allowed: boolean;
	readonly requirement: string;
	/** Changes whenever tccd deletes and recreates the row, which is what an open System Settings does not follow. */
	readonly id: number;
}

/**
 * macOS's permission store as the tccd timelines of issues #69 and #70 show it: a row per service bound to a code
 * requirement, a request that creates a missing (or foreign) row as denied, and a System Settings that keeps the rows
 * it read when it opened, so a switch for a row tccd has replaced since changes nothing.
 */
class FakeTcc {
	readonly events: string[] = [];
	private readonly rows = new Map<TccService, Row>();
	private shown: Map<TccService, Row> | undefined;
	private nextId = 1;
	/** False for a session in which macOS cannot show its dialog, so a request registers nothing. */
	registersRequests = true;

	constructor(private readonly identity: CodeIdentity) {}

	grant(service: TccService, identity: CodeIdentity): void {
		this.rows.set(service, { allowed: true, requirement: identity.requirement, id: this.nextId++ });
	}

	decision(service: TccService): "granted" | "denied" | "none" {
		const row = this.rows.get(service);
		if (row === undefined) {
			return "none";
		}
		return row.allowed && row.requirement === this.identity.requirement ? "granted" : "denied";
	}

	reset(service: TccService): void {
		if (this.rows.delete(service)) {
			this.events.push(`Delete ${service}`);
		}
	}

	request(service: TccService): void {
		if (!this.registersRequests || this.rows.get(service)?.requirement === this.identity.requirement) {
			return;
		}
		this.rows.set(service, { allowed: false, requirement: this.identity.requirement, id: this.nextId++ });
		this.events.push(`Modify ${service} denied`);
	}

	get settingsRunning(): boolean {
		return this.shown !== undefined;
	}

	openSettings(): void {
		this.shown ??= new Map(this.rows);
	}

	quitSettings(): void {
		this.shown = undefined;
	}

	/** The switch the open pane shows for the helper: undefined when it is not in the list. */
	switchShown(service: TccService): boolean | undefined {
		return this.shown?.get(service)?.allowed;
	}

	/** The person turns the helper's switch on in the open pane (off and on when it already shows on). */
	switchOn(service: TccService): void {
		const shown = this.shown?.get(service);
		if (shown === undefined || shown.id !== this.rows.get(service)?.id) {
			return;
		}
		const row: Row = { allowed: true, requirement: this.identity.requirement, id: shown.id };
		this.rows.set(service, row);
		this.shown?.set(service, row);
		this.events.push(`Modify ${service} allowed`);
	}
}

interface GuideRun {
	readonly mode: GrantMode;
	readonly notes?: EntryNotes;
	/** The answers to the guide's yes/no questions, in order; a missing answer is no. */
	readonly answers?: readonly boolean[];
	/** What the person does while the guide waits on a pane; the default switches the helper on. */
	readonly person?: (service: TccService) => void;
	/** The native drag panel is missing, so the guide falls back to the + instructions. */
	readonly noDragPanel?: boolean;
}

function guide(tcc: FakeTcc, run: GuideRun) {
	const calls: string[] = [];
	const printed: string[] = [];
	const panelTitles: string[] = [];
	const panelOptions: DragPanelOptions[] = [];
	const answers = [...(run.answers ?? [])];
	let notes: EntryNotes = run.notes ?? {};
	let pane: TccService | undefined;
	const read = (): HelperPermissions => ({
		accessibility: tcc.decision("Accessibility") === "granted",
		screenRecording: tcc.decision("ScreenCapture") === "granted",
		automation: {},
		decisions: { accessibility: tcc.decision("Accessibility"), screenRecording: tcc.decision("ScreenCapture") },
	});
	const deps: GrantDependencies = {
		read,
		request: (kinds) => {
			calls.push(`request ${kinds.join(",")}`);
			for (const kind of kinds) {
				const service = SERVICE_OF_KIND[kind];
				if (service !== undefined) {
					tcc.request(service);
				}
			}
			return {};
		},
		openUrl: async (url) => {
			calls.push(`open ${url}`);
			tcc.openSettings();
			pane = SERVICE_OF_PANE[url];
			return true;
		},
		resetDecision: (service) => {
			calls.push(`reset ${service}`);
			tcc.reset(service);
		},
		identity: () => THIS_BUILD,
		notes: {
			read: () => notes,
			write: (next) => {
				notes = next;
			},
		},
		macosVersion: () => "26.4",
		settingsRunning: () => tcc.settingsRunning,
		quitSettings: async () => {
			calls.push("quit System Settings");
			tcc.quitSettings();
			return true;
		},
		confirm: async () => {
			calls.push("ask");
			return answers.shift() ?? false;
		},
		waitFor: async (granted) => {
			calls.push("wait");
			if (pane !== undefined) {
				(run.person ?? ((service) => tcc.switchOn(service)))(pane);
			}
			return granted();
		},
		print: (text) => {
			printed.push(text);
		},
		dragPanel: {
			show: (_app, title, options) => {
				panelTitles.push(title);
				panelOptions.push(options);
				return run.noDragPanel === true ? undefined : { close: () => undefined };
			},
			reveal: () => undefined,
		},
	};
	const start = () =>
		grantPermissions({ mode: run.mode, openPanes: true, extraAutomationTargets: [], helperApp: HELPER_APP }, deps);
	return { start, deps, calls, panelTitles, panelOptions, printed: () => printed.join("\n"), notes: () => notes };
}

const changes = (calls: readonly string[]) =>
	calls.filter((call) => call.startsWith("reset ") || call.startsWith("request ") || call.startsWith("quit "));

describe("#given a fresh install whose helper macOS has never been asked about (issue #69) #when the guide runs #then the helper asks for both permissions before anything can cut the run short", () => {
	it("asks for Accessibility and Screen Recording in one helper run under setup --yes, opens no pane and waits for nothing", async () => {
		const tcc = new FakeTcc(THIS_BUILD);
		const run = guide(tcc, { mode: "register" });

		const outcome = await run.start();

		expect(run.calls).toEqual(["request accessibility,screen-recording"]);
		expect(SERVICES.map((service) => tcc.decision(service))).toEqual(["denied", "denied"]);
		expect(outcome.missing).toEqual(["Accessibility", "Screen Recording"]);
	});

	it("asks nothing again on the next run, once macOS lists the helper", async () => {
		const tcc = new FakeTcc(THIS_BUILD);
		const first = guide(tcc, { mode: "register" });
		await first.start();

		const second = guide(tcc, { mode: "register", notes: first.notes() });
		await second.start();

		expect(second.calls).toEqual([]);
	});

	it("leaves Screen Recording listed when an agent's run is killed during the Accessibility wait", async () => {
		const tcc = new FakeTcc(THIS_BUILD);
		const run = guide(tcc, {
			mode: "watch",
			person: () => {
				throw new Error("the agent's command timed out");
			},
		});

		await expect(run.start()).rejects.toThrow("timed out");

		expect(tcc.decision("ScreenCapture")).toBe("denied");
		expect(run.calls.slice(0, 2)).toEqual([
			"request accessibility,screen-recording",
			`open ${PRIVACY_PANES.accessibility}`,
		]);
	});

	it("asks once and then walks both panes for a person at the terminal", async () => {
		const tcc = new FakeTcc(THIS_BUILD);
		const run = guide(tcc, { mode: "terminal" });

		const outcome = await run.start();

		expect(run.calls).toEqual([
			"request accessibility,screen-recording",
			`open ${PRIVACY_PANES.accessibility}`,
			"wait",
			`open ${PRIVACY_PANES.screenRecording}`,
			"wait",
		]);
		expect(outcome.granted).toEqual(["Accessibility", "Screen Recording"]);
	});

	it("shows no dialog where nobody can answer one (CI, a locked screen)", async () => {
		const tcc = new FakeTcc(THIS_BUILD);
		const run = guide(tcc, { mode: "report" });

		const outcome = await run.start();

		expect(run.calls).toEqual([]);
		expect(outcome.missing).toEqual(["Accessibility", "Screen Recording"]);
	});

	it("says how to add the helper by hand when macOS lists nothing even after being asked", async () => {
		const tcc = new FakeTcc(THIS_BUILD);
		tcc.registersRequests = false;
		const run = guide(tcc, { mode: "watch", noDragPanel: true });

		const outcome = await run.start();

		expect(outcome.missing).toEqual(["Accessibility", "Screen Recording"]);
		expect(run.printed()).toContain(`paste ${HELPER_APP}, choose Open`);
	});
});

describe("#given a rebuilt helper whose grants belong to the earlier build (issue #70) #when the guide runs while System Settings is open #then it changes no entry under the open pane", () => {
	const GRANTED_TO_OLD_BUILD: EntryNotes = {
		Accessibility: { ...OLD_BUILD, granted: true },
		ScreenCapture: { ...OLD_BUILD, granted: true },
	};

	function rebuiltHelper(settingsOpen: boolean): FakeTcc {
		const tcc = new FakeTcc(THIS_BUILD);
		for (const service of SERVICES) {
			tcc.grant(service, OLD_BUILD);
		}
		if (settingsOpen) {
			tcc.openSettings();
		}
		return tcc;
	}

	it("never resets, asks or quits System Settings for an agent, and the switch the person toggles is the real one", async () => {
		const tcc = rebuiltHelper(true);
		const run = guide(tcc, { mode: "watch", notes: GRANTED_TO_OLD_BUILD });

		const outcome = await run.start();

		expect(changes(run.calls)).toEqual([]);
		expect(run.calls).not.toContain("ask");
		expect(run.panelTitles).toEqual([STALE_SWITCH_PANEL_TITLE, STALE_SWITCH_PANEL_TITLE]);
		expect(tcc.events).toEqual(["Modify Accessibility allowed", "Modify ScreenCapture allowed"]);
		expect(outcome).toEqual({
			granted: ["Accessibility", "Screen Recording"],
			missing: [],
			optionalMissing: [],
			notAsked: [],
		});
		expect(run.notes()).toEqual({
			Accessibility: { ...THIS_BUILD, granted: true },
			ScreenCapture: { ...THIS_BUILD, granted: true },
		});
	});

	it("offers the helper app at both lists and keeps it there while the list names the earlier build's entry", async () => {
		const tcc = rebuiltHelper(true);
		const run = guide(tcc, { mode: "watch", notes: GRANTED_TO_OLD_BUILD });

		await run.start();

		// The helper holds no Accessibility at its own pane, and holds it by the time Screen Recording opens.
		expect(run.panelOptions).toEqual([
			{ helperReadsLists: false, earlierBuildListed: true },
			{ helperReadsLists: true, earlierBuildListed: true },
		]);
	});

	it("offers it as an app to add once the old entries were cleared with System Settings closed", async () => {
		const tcc = rebuiltHelper(false);
		const run = guide(tcc, { mode: "watch", notes: GRANTED_TO_OLD_BUILD });

		await run.start();

		expect(run.panelOptions.map((options) => options.earlierBuildListed)).toEqual([false, false]);
	});

	it("quits System Settings only after a yes at the terminal, then clears both old entries before it opens a pane", async () => {
		const tcc = rebuiltHelper(true);
		const run = guide(tcc, { mode: "terminal", notes: GRANTED_TO_OLD_BUILD, answers: [true] });

		const outcome = await run.start();

		expect(run.calls).toEqual([
			"ask",
			"quit System Settings",
			"reset Accessibility",
			"reset ScreenCapture",
			"request accessibility,screen-recording",
			`open ${PRIVACY_PANES.accessibility}`,
			"wait",
			`open ${PRIVACY_PANES.screenRecording}`,
			"wait",
		]);
		expect(outcome.granted).toEqual(["Accessibility", "Screen Recording"]);
	});

	it("leaves System Settings and both entries alone after a no", async () => {
		const tcc = rebuiltHelper(true);
		const run = guide(tcc, { mode: "terminal", notes: GRANTED_TO_OLD_BUILD, answers: [false] });

		await run.start();

		expect(run.calls.filter((call) => call === "ask")).toHaveLength(1);
		expect(changes(run.calls)).toEqual([]);
	});

	it("clears each old entry once with System Settings closed, and nothing on the next run when the switches were left off", async () => {
		const tcc = rebuiltHelper(false);
		const leaveOff = () => undefined;
		const first = guide(tcc, { mode: "watch", notes: GRANTED_TO_OLD_BUILD, person: leaveOff });

		const outcome = await first.start();

		expect(changes(first.calls)).toEqual([
			"reset Accessibility",
			"reset ScreenCapture",
			"request accessibility,screen-recording",
		]);
		expect(outcome.missing).toEqual(["Accessibility", "Screen Recording"]);
		expect(first.panelTitles).toEqual([DRAG_PANEL_TITLE, DRAG_PANEL_TITLE]);
		expect(tcc.switchShown("Accessibility")).toBe(false);

		tcc.quitSettings();
		const second = guide(tcc, { mode: "watch", notes: first.notes(), person: leaveOff });
		await second.start();

		expect(changes(second.calls)).toEqual([]);
	});

	it("reports a permission as granted only after a fresh check by the helper says so", async () => {
		const tcc = rebuiltHelper(true);
		const run = guide(tcc, { mode: "watch", notes: GRANTED_TO_OLD_BUILD });

		const outcome = await grantPermissions(
			{ mode: "watch", openPanes: true, extraAutomationTargets: [], helperApp: HELPER_APP },
			{ ...run.deps, waitFor: async () => true },
		);

		expect(outcome.granted).toEqual([]);
		expect(outcome.missing).toEqual(["Accessibility", "Screen Recording"]);
	});
});
