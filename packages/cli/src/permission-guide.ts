import type { AutomationStatus } from "@opencua/core";
import {
	GRANT_COMMAND,
	HELPER_DISPLAY_NAME,
	PRIVACY_PANES,
	type PermissionDecisions,
	accessibilityPane,
	automationAppName,
	grantsControlPerApp,
} from "./doctor.js";
import { type DragPanel, type DragPanelLauncher, type DragPanelOptions, nativeDragPanel } from "./permission-drag.js";
import {
	type CodeIdentity,
	type EntryNotes,
	type EntryState,
	type TccService,
	entryState,
	planEntry,
	withEntryNote,
} from "./permission-entries.js";

/** What the helper holds, read without raising a prompt (server.js --doctor through the helper). */
export interface HelperPermissions {
	readonly accessibility: boolean;
	readonly screenRecording: boolean;
	readonly automation: Readonly<Record<string, AutomationStatus>>;
	/** Optional Microphone permission for Buddy voice / push-to-talk onboarding. */
	readonly microphone?: boolean | undefined;
	/** macOS's decision on record per permission; absent from a server that predates the check. */
	readonly decisions?: PermissionDecisions | undefined;
}

/** What server.js --request-permissions answered; only the kinds that were asked for are present. */
export interface PermissionRequestAnswer {
	readonly accessibility?: boolean;
	readonly screenRecording?: boolean;
	readonly microphone?: boolean;
	readonly automation?: Readonly<Record<string, AutomationStatus>>;
}

export interface GrantDependencies {
	readonly read: () => HelperPermissions | undefined;
	/**
	 * Has the helper ask macOS, which shows its dialog and lists the helper in System Settings; an Automation dialog
	 * blocks until it is answered.
	 */
	readonly request: (kinds: readonly string[]) => PermissionRequestAnswer | undefined;
	/** Shows a System Settings pane, in the System Settings that is running or a new one; it never quits it. */
	readonly openUrl: (url: string) => Promise<boolean>;
	/**
	 * Clears the helper's own entry for a TCC service, so macOS makes a fresh one for this build. An entry made for an
	 * earlier build keeps its switch on in System Settings while macOS refuses the rebuilt helper (its code requirement
	 * no longer matches). The guide calls this only while System Settings is closed, and once per build (planEntry).
	 */
	readonly resetDecision?: (service: TccService) => void;
	/** The helper's code identity as codesign reads it now; undefined when it cannot be read. */
	readonly identity: () => CodeIdentity | undefined;
	/** opencua's notes of the helper build each permission entry belongs to. */
	readonly notes: { readonly read: () => EntryNotes; readonly write: (notes: EntryNotes) => void };
	/** This Mac's macOS version, which decides what System Settings calls each list. */
	readonly macosVersion: () => string;
	/** Whether System Settings is running: its privacy lists keep what they read when it opened. */
	readonly settingsRunning: () => boolean;
	/** Quits System Settings; true once it is gone. Called only after the person said yes to `confirm`. */
	readonly quitSettings: () => Promise<boolean>;
	/** A yes/no question to the person at the terminal; asked only in `terminal` mode. */
	readonly confirm: (question: string) => Promise<boolean>;
	/** Re-checks until `granted` holds or the person skips; true when it holds. */
	readonly waitFor: (granted: () => boolean) => Promise<boolean>;
	readonly print: (text: string) => void;
	/**
	 * The panel at the bottom of a privacy list in System Settings that a person drags the helper app from into that
	 * list, used when GrantOptions.helperApp is set. Defaults to the native permission-drag binary.
	 */
	readonly dragPanel?: DragPanelLauncher;
}

/**
 * How the guide reaches a person. `terminal`: someone at the terminal, who can type s to skip a permission. `watch`:
 * no terminal, as when an agent runs setup or doctor --fix, but someone at the Mac: the guide opens each pane and moves
 * on by itself once the switch is on. `register`: nobody is waiting (setup --yes, --no-wait), so the helper only asks
 * macOS to list it and the guide says what is left. `report`: nobody can answer a dialog either (CI, a locked
 * screen), so it only lists what is missing.
 */
export type GrantMode = "terminal" | "watch" | "register" | "report";

export interface GrantOptions {
	readonly mode: GrantMode;
	readonly openPanes: boolean;
	/** Apps beyond the helper's own Automation targets to ask about, e.g. approved browsers. */
	readonly extraAutomationTargets: readonly string[];
	/** The helper app's path, for adding it by hand when macOS leaves it out of a privacy list. */
	readonly helperApp?: string;
	/**
	 * When true (Buddy onboarding), ask for Microphone permission first via macOS's native prompt (falling back to
	 * System Settings > Privacy & Security > Microphone only if denied/dismissed), before Accessibility & Screen
	 * Recording drag-and-drop.
	 */
	readonly includeMicrophone?: boolean;
}

export interface GrantOutcome {
	readonly granted: readonly string[];
	/** Grants opencua cannot work without (Accessibility, Screen Recording). */
	readonly missing: readonly string[];
	/** Automation still off: opencua falls back to slower ways, as the doctor's warning says, so it blocks nothing. */
	readonly optionalMissing: readonly string[];
	readonly notAsked: readonly string[];
}

const NAME = `"${HELPER_DISPLAY_NAME}"`;
const SYSTEM_EVENTS_BUNDLE_ID = "com.apple.systemevents";

/** The one line on the drag panel, which is the row under the list's last row (a card under the window otherwise). */
export const DRAG_PANEL_TITLE = "Drag this into the list above";

/**
 * The panel's line for an entry that may belong to an earlier build. Without a terminal the panel is the one place a
 * person at the Mac reads an instruction, and it holds one short line.
 */
export const STALE_SWITCH_PANEL_TITLE = "Already on? Switch it off and on once.";

/** How a missing permission's line names where its entry stands. */
const ENTRY_TEXT: Readonly<Record<EntryState, string>> = {
	"not-listed": " (not in the list in System Settings)",
	"earlier-build": " (its entry was made for an earlier build of the helper)",
	off: " (in the list, switched off)",
	unverified: "",
};

interface RequiredGrant {
	readonly label: string;
	readonly pane: (macosVersion: string) => string;
	readonly url: string;
	readonly kind: string;
	readonly tccService: TccService;
	readonly why: string;
	readonly has: (current: HelperPermissions | undefined) => boolean;
	readonly decision: (current: HelperPermissions) => PermissionDecisions[keyof PermissionDecisions] | undefined;
}

const REQUIRED_GRANTS: readonly RequiredGrant[] = [
	{
		label: "Accessibility",
		pane: accessibilityPane,
		url: PRIVACY_PANES.accessibility,
		kind: "accessibility",
		tccService: "Accessibility",
		why: "read app windows and send clicks and keys",
		has: (current) => current?.accessibility === true,
		decision: (current) => current.decisions?.accessibility,
	},
	{
		label: "Screen Recording",
		pane: () => "Screen & System Audio Recording",
		url: PRIVACY_PANES.screenRecording,
		kind: "screen-recording",
		tccService: "ScreenCapture",
		why: "take screenshots of app windows",
		has: (current) => current?.screenRecording === true,
		decision: (current) => current.decisions?.screenRecording,
	},
];

/**
 * Walks a person through every permission the helper needs. It first settles the helper's entries while System
 * Settings is closed: the helper asks macOS for every required permission macOS has no entry for, which lists it
 * (issue #69), and an entry made for an earlier build is cleared and asked for again, once per build. Only then does
 * it open each pane in turn and move on as soon as the helper reads the permission as granted. Nothing is cleared
 * under an open System Settings, which would keep showing the old switch (issue #70). In `register` mode it stops
 * after asking macOS, and in `report` mode it only lists what is missing.
 */
export async function grantPermissions(options: GrantOptions, deps: GrantDependencies): Promise<GrantOutcome> {
	const state = deps.read();
	const macosVersion = deps.macosVersion();
	const granted: string[] = [];
	const missing: string[] = [];
	const optionalMissing: string[] = [];
	const notAsked: string[] = [];
	if (state === undefined) {
		deps.print(`Cannot read the permissions of ${NAME}: the helper app did not answer. Run opencua doctor.`);
		return {
			granted,
			missing: ["Accessibility", "Screen Recording"],
			optionalMissing,
			notAsked,
		};
	}
	const targets = [
		...new Set([...Object.keys(state.automation), ...options.extraAutomationTargets.map((id) => id.toLowerCase())]),
	];
	const walks = options.mode === "terminal" || options.mode === "watch";
	const waiting =
		options.mode === "terminal"
			? "  Waiting until it is on (type s and press Enter to skip)..."
			: "  Watching for the switch; this moves on by itself as soon as it is on...";
	const notInTime =
		options.mode === "terminal" ? "  skipped" : "  not switched on in time (the guide gives up after five minutes)";
	let openedPaneUrl: string | undefined;
	const open = async (url: string, pane: string) => {
		if (!options.openPanes) {
			deps.print(`  Open System Settings > Privacy & Security > ${pane} with: open "${url}"`);
			return;
		}
		if (openedPaneUrl === url) {
			deps.print(`  System Settings > Privacy & Security > ${pane} is already open.`);
			return;
		}
		if (await deps.openUrl(url)) {
			openedPaneUrl = url;
			deps.print(`  Opened System Settings > Privacy & Security > ${pane}.`);
		} else {
			deps.print(`  Open System Settings > Privacy & Security > ${pane} with: open "${url}"`);
		}
	};
	let launcher: DragPanelLauncher | undefined;
	const dragPanel = (): DragPanelLauncher => {
		launcher ??= deps.dragPanel ?? nativeDragPanel(deps.print);
		return launcher;
	};
	const showHelperPanel = (title: string, panel: DragPanelOptions): DragPanel | undefined =>
		options.helperApp !== undefined && options.openPanes
			? dragPanel().show(options.helperApp, title, panel)
			: undefined;
	let revealed = false;
	// macOS can leave the helper out of the list: say how to drag it in from the panel at the list, or else how to add
	// it with + and show it selected in Finder.
	const describeHelperApp = (panelShown: boolean, listed: boolean) => {
		const app = options.helperApp;
		if (app === undefined) {
			return;
		}
		const lead = listed ? `If ${NAME} is not in the list` : `macOS has not added ${NAME} to this list`;
		if (panelShown) {
			deps.print(
				`  ${lead}: drag the ${NAME} row this guide shows at the bottom of the list (under the window where the list cannot be read) into the list, then switch it on.`,
			);
			return;
		}
		deps.print(`  ${lead}: click + below it, press Command-Shift-G, paste ${app}, choose Open, then switch it on.`);
		if (options.openPanes && !revealed) {
			revealed = true;
			dragPanel().reveal(app);
			deps.print(`  Finder shows ${NAME} selected; you can also drag it from there into the list.`);
		}
	};

	const identity = deps.identity();
	let notes = deps.notes.read();
	const note = (service: TccService, isGranted: boolean) => {
		if (identity === undefined) {
			return;
		}
		const next = withEntryNote(notes, service, identity, isGranted);
		if (next !== notes) {
			notes = next;
			deps.notes.write(notes);
		}
	};
	for (const grant of REQUIRED_GRANTS) {
		if (grant.has(state)) {
			note(grant.tccService, true);
		}
	}

	// The permissions the guide walks through whose entry may belong to an earlier build and was left as it is, because
	// System Settings is open.
	const leftAlone = new Set<TccService>();
	const off = REQUIRED_GRANTS.filter((grant) => !grant.has(state));
	const needsMicrophone = options.includeMicrophone === true && state.microphone !== true;
	const allAutomationGranted = targets.every((bundleId) => state.automation[bundleId] === "granted");
	if (!needsMicrophone && off.length === 0 && allAutomationGranted) {
		if (options.includeMicrophone === true) {
			deps.print(`ok  Microphone is granted to ${NAME}.`);
		}
		for (const grant of REQUIRED_GRANTS) {
			deps.print(`ok  ${grant.label} is granted to ${NAME}.`);
		}
		for (const bundleId of targets) {
			deps.print(`ok  ${NAME} may control ${automationAppName(bundleId)}.`);
		}
		return { granted, missing, optionalMissing, notAsked };
	}

	// Buddy onboarding: ask Microphone first via macOS's native dialog before opening System Settings
	// for Accessibility & Screen Recording drag-and-drop. Already-granted Microphone is skipped cleanly.
	if (options.includeMicrophone === true) {
		if (state.microphone === true) {
			deps.print(`ok  Microphone is granted to ${NAME}.`);
		} else if (!walks) {
			if (options.mode === "register") {
				const answer = deps.request(["microphone"]);
				if (answer?.microphone === true || deps.read()?.microphone === true) {
					deps.print(`ok  Microphone is granted to ${NAME}.`);
					granted.push("Microphone");
				} else {
					deps.print(`missing  Microphone for ${NAME}: run ${GRANT_COMMAND} while you are at this Mac.`);
					missing.push("Microphone");
				}
			} else {
				deps.print(`missing  Microphone for ${NAME}: run ${GRANT_COMMAND} while you are at this Mac.`);
				missing.push("Microphone");
			}
		} else {
			deps.print(`\nMicrophone lets ${NAME} hear your voice when you hold the Buddy push-to-talk shortcut.`);
			deps.print(`  If macOS asks to allow ${NAME} to access the microphone, choose Allow.`);
			const answer = deps.request(["microphone"]);
			if (answer?.microphone === true || deps.read()?.microphone === true) {
				deps.print("  ok  Microphone is granted.");
				granted.push("Microphone");
			} else {
				deps.print(`  Turn ${NAME} on in System Settings > Privacy & Security > Microphone.`);
				await open(PRIVACY_PANES.microphone, "Microphone");
				deps.print(waiting);
				await deps.waitFor(() => deps.read()?.microphone === true);
				if (deps.read()?.microphone === true) {
					deps.print("  ok  Microphone is granted.");
					granted.push("Microphone");
				} else {
					deps.print(`${notInTime}: the latest check from ${NAME} still reports Microphone off.`);
					missing.push("Microphone");
				}
			}
		}
	}
	if (options.mode !== "report" && off.length > 0) {
		const plan = (settingsOpen: boolean) =>
			off.map((grant) => ({
				grant,
				...planEntry({
					decision: grant.decision(state),
					note: notes[grant.tccService],
					identity,
					settingsOpen,
					mayReset: walks && deps.resetDecision !== undefined,
				}),
			}));
		const whenClosed = plan(false);
		let settingsOpen = deps.settingsRunning();
		if (settingsOpen && options.mode === "terminal" && whenClosed.some((step) => step.reset || step.request)) {
			deps.print(
				`System Settings is open. Its privacy lists keep what they read when it opened, so ${NAME} can be missing there or show a switch that macOS no longer honors.`,
			);
			if (await deps.confirm("Quit System Settings now, so this guide reopens it with its lists up to date")) {
				settingsOpen = !(await deps.quitSettings());
				if (settingsOpen) {
					deps.print("  System Settings did not quit, so the guide leaves the entries in it as they are.");
				}
			}
		}
		const steps = settingsOpen ? plan(true) : whenClosed;
		for (const step of steps) {
			if (step.reset) {
				deps.resetDecision?.(step.grant.tccService);
			}
			if (walks && settingsOpen && !step.request && step.state !== "off") {
				leftAlone.add(step.grant.tccService);
			}
		}
		const asked = steps.filter((step) => step.request);
		if (asked.length > 0) {
			const dialogAdvice =
				walks && options.openPanes
					? 'dismiss or close each popup (do not click "Open System Settings" on it) - this guide opens each pane for you in order.'
					: walks
						? "dismiss or close each popup, then open each pane listed below in order."
						: "it only adds the entry, and the switch stays yours to turn on.";
			deps.print(
				`Asking macOS to list ${NAME} under ${asked.map((step) => step.grant.pane(macosVersion)).join(" and ")}. macOS may show a popup for each: ${dialogAdvice}`,
			);
			deps.request(asked.map((step) => step.grant.kind));
			for (const step of asked) {
				note(step.grant.tccService, false);
			}
		}
		if (leftAlone.size > 0) {
			deps.print(
				"System Settings is open, so the guide changes no entry that is already in it: an entry cleared under an open list leaves a switch on screen that does nothing.",
			);
		}
	}

	let stepNumber = 0;
	const totalSteps = off.length;
	for (const grant of REQUIRED_GRANTS) {
		// Permissions can change while the guide is open. Never use the initial report to decide whether a later
		// permission still needs a pane; --doctor starts a fresh helper process and reads TCC again.
		const current = deps.read();
		if (grant.has(current)) {
			deps.print(`ok  ${grant.label} is granted to ${NAME}.`);
			note(grant.tccService, true);
			if (!grant.has(state)) {
				granted.push(grant.label);
			}
			continue;
		}
		if (current === undefined) {
			deps.print(`Could not read the current ${grant.label} status from ${NAME}; run opencua doctor to check it.`);
		}
		const entry: EntryState =
			current === undefined ? "unverified" : entryState(grant.decision(current), notes[grant.tccService], identity);
		if (!walks) {
			deps.print(
				`missing  ${grant.label} for ${NAME}${ENTRY_TEXT[entry]}: run ${GRANT_COMMAND} while you are at this Mac.`,
			);
			missing.push(grant.label);
			continue;
		}
		stepNumber += 1;
		const stepPrefix = totalSteps > 1 ? `Step ${stepNumber}/${totalSteps}: ` : "";
		const mayBeStale = leftAlone.has(grant.tccService);
		deps.print(`\n${stepPrefix}${grant.label} lets ${NAME} ${grant.why}.`);
		await open(grant.url, grant.pane(macosVersion));
		deps.print(
			mayBeStale
				? `  If the switch of ${NAME} already shows on, macOS made it for an earlier build and refuses this one: switch it off and on once.`
				: `  Switch on ${NAME} in that list.`,
		);
		if (grant.kind === "accessibility" && grantsControlPerApp(macosVersion)) {
			deps.print(
				`  If macOS asks which apps ${NAME} may control: Choose Apps limits agents to the apps you pick, and Bypass System Protections lets them work in every app.`,
			);
		}
		if (grant.kind === "screen-recording") {
			deps.print(
				`  If macOS then offers to Quit & Reopen ${NAME}, choose Later: this guide checks with a fresh process, and agents that are already running get Screen Recording once you restart your MCP clients.`,
			);
		}
		const panel = showHelperPanel(mayBeStale ? STALE_SWITCH_PANEL_TITLE : DRAG_PANEL_TITLE, {
			helperReadsLists: current?.accessibility === true,
			earlierBuildListed: mayBeStale || entry === "earlier-build",
		});
		try {
			describeHelperApp(panel !== undefined, entry !== "not-listed");
			deps.print(waiting);
			await deps.waitFor(() => grant.has(deps.read()));
		} finally {
			panel?.close();
		}
		// The final fresh helper report is authoritative: it catches a grant made as the deadline elapsed and
		// reports an unreadable response separately from a permission that the helper still says is off.
		const finalState = deps.read();
		if (grant.has(finalState)) {
			deps.print(`  ok  ${grant.label} is granted.`);
			granted.push(grant.label);
			note(grant.tccService, true);
		} else {
			deps.print(
				finalState === undefined
					? `Could not verify ${grant.label}: the helper did not return a fresh permission report. Run opencua doctor.`
					: `${notInTime}: the latest check from ${NAME} still reports ${grant.label} off. Grant it later with ${GRANT_COMMAND}`,
			);
			if (finalState !== undefined && mayBeStale) {
				deps.print(
					`  If you did switch it off and on: quit System Settings (Command-Q), then run ${GRANT_COMMAND} again. With System Settings closed the guide clears the old entry, and macOS then shows the real switch.`,
				);
			}
			missing.push(grant.label);
		}
	}

	for (const bundleId of targets) {
		const app = automationAppName(bundleId);
		const label = `Automation of ${app}`;
		const statusOf = (ask: boolean) =>
			deps.request([`${ask ? "automation" : "automation-status"}:${bundleId}`])?.automation?.[bundleId] ?? "unknown";
		const latestAutomation = deps.read()?.automation[bundleId];
		if (latestAutomation === "granted") {
			deps.print(`ok  ${NAME} may control ${app}.`);
			continue;
		}
		if (!walks) {
			deps.print(`optional  ${label} for ${NAME}: run ${GRANT_COMMAND} while you are at this Mac.`);
			optionalMissing.push(label);
			continue;
		}
		if (latestAutomation === "not-running" && bundleId !== SYSTEM_EVENTS_BUNDLE_ID) {
			deps.print(`  not asked: ${app} is not running; macOS asks the first time an agent uses it.`);
			notAsked.push(label);
			continue;
		}
		deps.print(`\n${NAME} sends Apple Events to ${app}; macOS asks once whether it may.`);
		deps.print(`  If macOS asks "${HELPER_DISPLAY_NAME}" wants access to control "${app}", choose Allow.`);
		const status = statusOf(true);
		if (status === "granted") {
			deps.print(`  ok  ${NAME} may control ${app}.`);
			granted.push(label);
		} else if (status === "not-running" || status === "unknown") {
			deps.print(`  not asked: ${app} is not running; macOS asks the first time an agent uses it.`);
			notAsked.push(label);
		} else if (status === "not-determined") {
			deps.print(`  macOS recorded no answer (the dialog was closed); run ${GRANT_COMMAND} to be asked again.`);
			optionalMissing.push(label);
		} else {
			deps.print(`  ${NAME} is not allowed to control ${app}; switch ${app} on under ${NAME}.`);
			await open(PRIVACY_PANES.automation, "Automation");
			deps.print(waiting);
			if (await deps.waitFor(() => statusOf(false) === "granted")) {
				deps.print(`  ok  ${NAME} may control ${app}.`);
				granted.push(label);
			} else {
				deps.print(`${notInTime}: switch it on later in System Settings > Privacy & Security > Automation`);
				optionalMissing.push(label);
			}
		}
	}

	if (granted.length > 0) {
		deps.print("\nRestart your MCP clients so running opencua servers pick up the new permissions.");
	}
	return { granted, missing, optionalMissing, notAsked };
}

/**
 * Checks a single permission before requesting it, so `opencua permissions request` never shows a macOS prompt for a
 * permission that is already authorized.
 */
export async function requestPermissionIfNeeded<Kind extends string>(
	permissions: {
		readonly check: (kind: Kind, bundleId?: string) => Promise<string>;
		readonly request: (kind: Kind, bundleId?: string) => Promise<void>;
	},
	kind: Kind,
	bundleId?: string,
): Promise<{ readonly alreadyGranted: boolean }> {
	if ((await permissions.check(kind, bundleId)) === "authorized") {
		return { alreadyGranted: true };
	}
	await permissions.request(kind, bundleId);
	return { alreadyGranted: false };
}
