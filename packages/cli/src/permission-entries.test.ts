import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CodeIdentity,
	type EntryNote,
	entryState,
	parseCodeIdentity,
	planEntry,
	readEntryNotes,
	withEntryNote,
	writeEntryNotes,
} from "./permission-entries.js";

const OLD_BUILD: CodeIdentity = { cdhash: "56e55346", requirement: 'cdhash H"56e55346"' };
const THIS_BUILD: CodeIdentity = { cdhash: "9f34b353", requirement: 'cdhash H"9f34b353"' };
const note = (identity: CodeIdentity, granted: boolean): EntryNote => ({ ...identity, granted });

describe("#given macOS's decision, opencua's note and the helper's code identity #when an off permission is classified #then not listed, an earlier build's entry and a plain off switch are told apart", () => {
	it.each([
		{ decision: "none", note: undefined, expected: "not-listed" },
		{ decision: "none", note: note(THIS_BUILD, true), expected: "not-listed" },
		{ decision: "none", note: note(OLD_BUILD, false), expected: "not-listed" },
		{ decision: "none", note: note(OLD_BUILD, true), expected: "earlier-build" },
		{ decision: "denied", note: note(OLD_BUILD, true), expected: "earlier-build" },
		{ decision: "unknown", note: note(OLD_BUILD, false), expected: "earlier-build" },
		{ decision: "denied", note: note(THIS_BUILD, false), expected: "off" },
		{ decision: "denied", note: note(THIS_BUILD, true), expected: "off" },
		{ decision: "denied", note: undefined, expected: "unverified" },
		{ decision: undefined, note: undefined, expected: "unverified" },
	] as const)("decision $decision with note $note is $expected", ({ decision, note: entryNote, expected }) => {
		expect(entryState(decision, entryNote, THIS_BUILD)).toBe(expected);
	});

	it("calls an entry unverified when the helper's identity cannot be read, whatever the note says", () => {
		expect(entryState("denied", note(OLD_BUILD, true), undefined)).toBe("unverified");
		expect(entryState("none", note(OLD_BUILD, true), undefined)).toBe("not-listed");
	});

	it("keeps one identity for a helper signed with a stable certificate, whose CDHash changes with every build", () => {
		const signed = 'identifier "dev.opencua.mcp" and certificate root = H"8594d910"';
		const earlier: EntryNote = { cdhash: "5af6268f", requirement: signed, granted: true };

		expect(entryState("denied", earlier, { cdhash: "0c1d2e3f", requirement: signed })).toBe("off");
	});
});

describe("#given an entry and whether System Settings stays open #when the guide plans what to change #then it clears an old entry only with System Settings closed and asks macOS only for what is missing", () => {
	const plan = (
		decision: "denied" | "none" | "unknown",
		entryNote: EntryNote | undefined,
		settingsOpen: boolean,
		mayReset = true,
	) => {
		const { reset, request } = planEntry({
			decision,
			note: entryNote,
			identity: THIS_BUILD,
			settingsOpen,
			mayReset,
		});
		return { reset, request };
	};

	it("asks for a helper that is not listed, with System Settings open or closed, and resets nothing", () => {
		expect(plan("none", undefined, false)).toEqual({ reset: false, request: true });
		expect(plan("none", undefined, true)).toEqual({ reset: false, request: true });
	});

	it("clears an earlier build's entry and asks again only while System Settings is closed", () => {
		expect(plan("denied", note(OLD_BUILD, true), false)).toEqual({ reset: true, request: true });
		expect(plan("denied", note(OLD_BUILD, true), true)).toEqual({ reset: false, request: false });
		expect(plan("none", note(OLD_BUILD, true), true)).toEqual({ reset: false, request: false });
	});

	it("changes nothing for an entry of this build that is switched off", () => {
		expect(plan("denied", note(THIS_BUILD, false), false)).toEqual({ reset: false, request: false });
		expect(plan("denied", note(THIS_BUILD, false), true)).toEqual({ reset: false, request: false });
	});

	it("clears an entry of unknown origin once with System Settings closed, and leaves it alone while it is open", () => {
		expect(plan("denied", undefined, false)).toEqual({ reset: true, request: true });
		expect(plan("denied", undefined, true)).toEqual({ reset: false, request: false });
	});

	it("never clears an entry when nobody is there to switch it on again, but still asks for a helper the Mac may not list", () => {
		expect(plan("denied", note(OLD_BUILD, true), false, false)).toEqual({ reset: false, request: false });
		expect(plan("denied", undefined, false, false)).toEqual({ reset: false, request: false });
		expect(plan("unknown", undefined, false, false)).toEqual({ reset: false, request: true });
		expect(plan("unknown", undefined, true, false)).toEqual({ reset: false, request: false });
	});

	it("never clears an entry when the helper's identity cannot be read, because the clearing could not be remembered", () => {
		const { reset } = planEntry({
			decision: "denied",
			note: undefined,
			identity: undefined,
			settingsOpen: false,
			mayReset: true,
		});

		expect(reset).toBe(false);
	});
});

describe("#given the notes file #when notes are written and read #then they round-trip and a damaged file reads as no notes", () => {
	let directory = "";
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "opencua-entries-"));
	});
	afterEach(() => {
		rmSync(directory, { recursive: true, force: true });
	});

	it("round-trips both services through a file in a folder that does not exist yet", () => {
		const path = join(directory, "home/permission-entries.json");
		const notes = { Accessibility: note(THIS_BUILD, true), ScreenCapture: note(OLD_BUILD, false) };

		writeEntryNotes(path, notes);

		expect(readEntryNotes(path)).toEqual(notes);
	});

	it("reads a missing, unparsable or foreign file as no notes, and drops a malformed entry", () => {
		const path = join(directory, "permission-entries.json");
		expect(readEntryNotes(path)).toEqual({});

		writeFileSync(path, "{ not json");
		expect(readEntryNotes(path)).toEqual({});

		writeFileSync(
			path,
			JSON.stringify({
				Accessibility: note(THIS_BUILD, true),
				ScreenCapture: { cdhash: 7 },
				Camera: note(OLD_BUILD, true),
			}),
		);
		expect(readEntryNotes(path)).toEqual({ Accessibility: note(THIS_BUILD, true) });
	});

	it("returns the same notes object when a note already says what is being noted", () => {
		const notes = { Accessibility: note(THIS_BUILD, true) };

		expect(withEntryNote(notes, "Accessibility", THIS_BUILD, true)).toBe(notes);
		expect(withEntryNote(notes, "Accessibility", THIS_BUILD, false)).toEqual({
			Accessibility: note(THIS_BUILD, false),
		});
		expect(withEntryNote(notes, "ScreenCapture", OLD_BUILD, true)).toEqual({
			Accessibility: note(THIS_BUILD, true),
			ScreenCapture: note(OLD_BUILD, true),
		});
	});
});

describe("#given codesign's description of the helper #when its identity is parsed #then the CDHash and the designated requirement are read", () => {
	it("reads an ad-hoc build, whose requirement is its CDHash", () => {
		const details = ["Identifier=dev.opencua.mcp", "CDHash=9f34b353aa", "Signature=adhoc"].join("\n");

		expect(parseCodeIdentity(details, '# designated => cdhash H"9f34b353aa"\n')).toEqual({
			cdhash: "9f34b353aa",
			requirement: 'cdhash H"9f34b353aa"',
		});
	});

	it("reads a build signed with the opencua dev certificate", () => {
		const requirement =
			'identifier "dev.opencua.mcp" and certificate root = H"8594d9106f98280996a1d005e9171d261e1c9745"';

		expect(parseCodeIdentity("CDHash=5af6268f\n", `designated => ${requirement}\n`)).toEqual({
			cdhash: "5af6268f",
			requirement,
		});
	});

	it("answers undefined when either part is missing", () => {
		expect(parseCodeIdentity("Identifier=dev.opencua.mcp\n", 'designated => cdhash H"9f"\n')).toBeUndefined();
		expect(parseCodeIdentity("CDHash=9f34\n", "")).toBeUndefined();
	});
});
