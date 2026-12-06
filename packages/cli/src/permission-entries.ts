import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TccDecision } from "@opencua/core";

/** The `tccutil` service names of the permissions the guide walks through. */
export type TccService = "Accessibility" | "ScreenCapture";

const NOTED_SERVICES: readonly TccService[] = ["Accessibility", "ScreenCapture"];

/**
 * What macOS binds a permission entry to: the helper's designated requirement. An ad-hoc signed helper's requirement
 * is its CDHash (`cdhash H"..."`), so every rebuild is another identity; one signed with the opencua dev certificate
 * keeps its requirement while its CDHash changes.
 */
export interface CodeIdentity {
	readonly cdhash: string;
	readonly requirement: string;
}

/** The helper build a permission entry was last made or seen granted for. */
export interface EntryNote extends CodeIdentity {
	/** The helper read the permission as granted under this build. */
	readonly granted: boolean;
}

/**
 * opencua's own record, per service, of the helper build its entry in System Settings belongs to
 * ($OPENCUA_HOME/permission-entries.json). macOS shows no build beside a switch, so this is what tells an entry made
 * for an earlier build from one that is simply off.
 */
export type EntryNotes = Readonly<Partial<Record<TccService, EntryNote>>>;

/**
 * Where a permission that reads off stands in System Settings. `not-listed`: macOS holds no entry, so the helper is
 * not in the list. `earlier-build`: the entry was made for an earlier build, so its switch can show on while macOS
 * refuses this one. `off`: the entry belongs to this build and is switched off. `unverified`: there may be an entry,
 * and opencua has no note of the build it belongs to.
 */
export type EntryState = "not-listed" | "earlier-build" | "off" | "unverified";

export function entryState(
	decision: TccDecision | undefined,
	note: EntryNote | undefined,
	identity: CodeIdentity | undefined,
): EntryState {
	const earlier = identity !== undefined && note !== undefined && note.requirement !== identity.requirement;
	if (decision === "none") {
		// macOS may answer "no decision" for an entry whose requirement no longer matches; a grant noted for an
		// earlier build is then still in the list, switched on.
		return earlier && note.granted ? "earlier-build" : "not-listed";
	}
	if (earlier) {
		return "earlier-build";
	}
	return identity !== undefined && note?.requirement === identity.requirement ? "off" : "unverified";
}

export interface EntryPlan {
	readonly state: EntryState;
	/** Clear the entry with tccutil, so macOS makes a fresh one for this build. */
	readonly reset: boolean;
	/** Have the helper ask macOS, which lists it in System Settings. */
	readonly request: boolean;
}

/**
 * What the guide changes for a permission that reads off. An open System Settings keeps showing the entries it read
 * when it opened, so an entry cleared or remade under it leaves an old switch on screen that changes nothing (issue
 * #70): while it stays open nothing is cleared, and macOS is asked only where it holds no entry at all.
 */
export function planEntry(input: {
	readonly decision: TccDecision | undefined;
	readonly note: EntryNote | undefined;
	readonly identity: CodeIdentity | undefined;
	readonly settingsOpen: boolean;
	/** Somebody is there to switch the permission on again after its entry is cleared. */
	readonly mayReset: boolean;
}): EntryPlan {
	const state = entryState(input.decision, input.note, input.identity);
	const foreign = state === "earlier-build" || state === "unverified";
	// Without an identity the clearing could not be noted, and the next run would clear again.
	const reset = input.mayReset && !input.settingsOpen && input.identity !== undefined && foreign;
	const unreadable = input.decision === undefined || input.decision === "unknown";
	return {
		state,
		reset,
		request: state === "not-listed" || reset || (state === "unverified" && unreadable && !input.settingsOpen),
	};
}

/** `notes` with the entry of `service` noted for `identity`; the same object when it already says so. */
export function withEntryNote(
	notes: EntryNotes,
	service: TccService,
	identity: CodeIdentity,
	granted: boolean,
): EntryNotes {
	const current = notes[service];
	if (
		current !== undefined &&
		current.requirement === identity.requirement &&
		current.cdhash === identity.cdhash &&
		current.granted === granted
	) {
		return notes;
	}
	return { ...notes, [service]: { cdhash: identity.cdhash, requirement: identity.requirement, granted } };
}

/** The notes in `path`; none when the file is missing or damaged, which only costs the earlier-build diagnosis. */
export function readEntryNotes(path: string): EntryNotes {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return {};
	}
	if (typeof parsed !== "object" || parsed === null) {
		return {};
	}
	const notes: Partial<Record<TccService, EntryNote>> = {};
	for (const service of NOTED_SERVICES) {
		const entry: unknown = Reflect.get(parsed, service);
		if (typeof entry !== "object" || entry === null) {
			continue;
		}
		const cdhash: unknown = Reflect.get(entry, "cdhash");
		const requirement: unknown = Reflect.get(entry, "requirement");
		const granted: unknown = Reflect.get(entry, "granted");
		if (typeof cdhash === "string" && typeof requirement === "string" && typeof granted === "boolean") {
			notes[service] = { cdhash, requirement, granted };
		}
	}
	return notes;
}

export function writeEntryNotes(path: string, notes: EntryNotes): void {
	mkdirSync(dirname(path), { recursive: true });
	const partial = `${path}.tmp-${process.pid}`;
	writeFileSync(partial, `${JSON.stringify(notes, null, "\t")}\n`);
	renameSync(partial, path);
}

/** The identity in `codesign -dvvv` (details) and `codesign -d -r-` (requirement) output; undefined when a part is missing. */
export function parseCodeIdentity(details: string, requirement: string): CodeIdentity | undefined {
	const cdhash = /^CDHash=([0-9a-f]+)$/m.exec(details)?.[1];
	const designated = /designated => (.+)$/m.exec(requirement)?.[1]?.trim();
	return cdhash === undefined || designated === undefined || designated === ""
		? undefined
		: { cdhash, requirement: designated };
}

/** Reads the code identity of the app at `app` with codesign, which changes nothing and raises no prompt. */
export function readCodeIdentity(app: string): CodeIdentity | undefined {
	const details = spawnSync("/usr/bin/codesign", ["-dvvv", app], { encoding: "utf8" });
	const requirement = spawnSync("/usr/bin/codesign", ["-d", "-r-", app], { encoding: "utf8" });
	return details.status === 0 && requirement.status === 0
		? parseCodeIdentity(details.stderr, requirement.stdout)
		: undefined;
}
