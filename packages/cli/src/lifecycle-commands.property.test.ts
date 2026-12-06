import { describe, expect, it } from "bun:test";
import type { CursorMotionConfig } from "@opencua/core";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";
import { Command } from "commander";
import { CLIENT_NAMES, type ClientName } from "./clients.js";
import {
	type ConfigCommandOptions,
	askForChanges,
	asksToSkip,
	registerLifecycleCommands,
	requestedChange,
} from "./lifecycle-commands.js";
import { DEFAULT_SETTINGS, type Settings } from "./settings.js";

const SAVED: Settings = { ...DEFAULT_SETTINGS, cursorMotion: { style: "magnetic", timing: "fitts" } };

function referenceSkip(typed: string): boolean {
	return typed.split(/\r\n|\r|\n/).some((line) => {
		const value = line.trim().toLowerCase();
		return value === "s" || value === "skip";
	});
}

const LINES = ["", " ", "\t", "  \t ", "y", "ss", "skipp", "yes", "sk", "x s", "s", " S ", "SKIP", "\tSkip ", "sKiP"];
const TERMINATORS = ["\n", "\r", "\r\n"];

describe("#given typed terminal text #when asksToSkip reads it #then only an explicit s or skip line skips", () => {
	it("#given any lines joined by any terminators #when asksToSkip runs #then it is true exactly when a trimmed line is s or skip (fix 5ef799c)", () => {
		const typedGen = gen.map(
			gen.array(gen.tuple(gen.pick(LINES), gen.pick(TERMINATORS)), { min: 0, max: 8 }),
			(parts) => parts.map(([line, end]) => `${line}${end}`).join(""),
		);
		const run = forAll(
			typedGen,
			(typed) => {
				expect(asksToSkip(typed)).toBe(referenceSkip(typed));
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given strings over a skip alphabet #when asksToSkip runs and text is appended after a skip line #then it matches the line rule and stays true (invariant inv-170)", () => {
		const chars = "skipSKP \t\r\nx";
		const run = forAll(
			gen.tuple(gen.string({ chars, max: 12 }), gen.string({ chars, max: 12 })),
			([typed, more]) => {
				expect(asksToSkip(typed)).toBe(referenceSkip(typed));
				const completed = `${typed}\n`;
				if (asksToSkip(completed)) {
					expect(asksToSkip(completed + more)).toBe(true);
				}
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});
});

describe("#given config options #when requestedChange builds a change #then it reflects exactly what was given", () => {
	it("#given each option absent, empty or set #when requestedChange runs #then it is undefined iff nothing was given and off maps to null (invariant inv-168)", () => {
		const motions: (CursorMotionConfig | "off" | null | undefined)[] = [undefined, "off", null, { style: "classic" }];
		const run = exhaustive(
			[
				[undefined, [], ["TextEdit"]] as (string[] | undefined)[],
				[undefined, [], ["codex"]] as (ClientName[] | undefined)[],
				[undefined, "attended"] as ("attended" | undefined)[],
				[undefined, "lean"] as ("lean" | undefined)[],
				motions,
				[DEFAULT_SETTINGS, SAVED],
			],
			(allow, register, delivery, toolset, cursorMotion, current) => {
				const options: ConfigCommandOptions = {
					...(allow === undefined ? {} : { allow }),
					...(register === undefined ? {} : { register }),
					...(delivery === undefined ? {} : { delivery }),
					...(toolset === undefined ? {} : { toolset }),
					...(cursorMotion === undefined ? {} : { cursorMotion }),
				};
				const given =
					(allow ?? []).length > 0 ||
					(register ?? []).length > 0 ||
					delivery !== undefined ||
					toolset !== undefined ||
					cursorMotion !== undefined;
				const change = requestedChange(options, current);
				expect(change === undefined).toBe(!given);
				if (cursorMotion === "off" || cursorMotion === null) {
					expect(change?.cursorMotion).toBeNull();
				}
			},
		);
		expect(run.cases).toBe(288);
	});

	it("#given timing, duration and base motion combinations #when requestedChange runs #then it throws when tuning a disabled motion and never without tuning (invariant inv-169)", () => {
		const timings: (NonNullable<CursorMotionConfig["timing"]> | undefined)[] = [
			undefined,
			"native",
			"fitts",
			"fixed",
		];
		const motions: (CursorMotionConfig | "off" | null | undefined)[] = [undefined, "off", null, { style: "classic" }];
		const run = exhaustive(
			[timings, [undefined, 0, 250, 5000] as (number | undefined)[], motions, [DEFAULT_SETTINGS, SAVED]],
			(timing, duration, cursorMotion, current) => {
				const options: ConfigCommandOptions = {
					...(timing === undefined ? {} : { cursorMotionTiming: timing }),
					...(duration === undefined ? {} : { cursorMotionDuration: duration }),
					...(cursorMotion === undefined ? {} : { cursorMotion }),
				};
				const tuned = timing !== undefined || duration !== undefined;
				const disabled =
					cursorMotion === "off" ||
					cursorMotion === null ||
					(cursorMotion === undefined && current.cursorMotion === undefined);
				if (tuned && disabled) {
					expect(() => requestedChange(options, current)).toThrow();
				}
				if (!tuned) {
					expect(() => requestedChange(options, current)).not.toThrow();
				}
			},
		);
		expect(run.cases).toBe(128);
	});
});

describe("#given scripted answers #when askForChanges asks #then the change is valid and Enter keeps values", () => {
	it("#given any answer queue and settings #when askForChanges resolves #then names and choices are valid and all-Enter changes nothing (invariant inv-171)", async () => {
		const omo: ClientName[] = ["omo"];
		const installed: ClientName[] = ["omo", "claude"];
		const settingsPool: Settings[] = [
			DEFAULT_SETTINGS,
			{ ...DEFAULT_SETTINGS, allowedApps: ["com.apple.TextEdit"] },
			{ ...DEFAULT_SETTINGS, clients: omo },
			{
				...DEFAULT_SETTINGS,
				allowedApps: ["com.apple.TextEdit"],
				clients: omo,
				delivery: "attended",
				toolset: "lean",
			},
		];
		const pool = ["", "", "codex", "Codex", "none", "omo,claude", "codex,codex", "windsurf", "attended", "LEAN", "x"];
		const run = await forAllAsync(
			gen.tuple(gen.pick(settingsPool), gen.array(gen.pick(pool), { max: 10 }), gen.bool(0.4)),
			async ([settings, answers, allEmpty]) => {
				const queue = allEmpty ? [] : [...answers];
				const change = await askForChanges(
					settings,
					async () => queue.shift() ?? "",
					() => undefined,
					installed,
				);
				const names: readonly string[] = CLIENT_NAMES;
				for (const name of [...(change.register ?? []), ...(change.unregister ?? [])]) {
					expect(names.includes(name)).toBe(true);
				}
				expect(["background", "attended"]).toContain(change.delivery ?? "");
				expect(["standard", "full", "lean"]).toContain(change.toolset ?? "");
				if (allEmpty) {
					expect(change.allow).toEqual([]);
					expect(change.disallow).toEqual([]);
					expect(change.delivery).toBe(settings.delivery);
					expect(change.toolset).toBe(settings.toolset);
					expect(change.unregister).toEqual([]);
					if (settings.clients.length > 0) {
						expect(change.register).toEqual([]);
					}
				}
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});

describe("#given a commander program #when lifecycle commands are registered #then only permissions is reused", () => {
	it("#given a program with or without permissions #when registerLifecycleCommands runs twice #then permissions is reused once and the second call duplicates or throws (invariant inv-175)", () => {
		const run = exhaustive([[false, true]], (prePermissions) => {
			const program = new Command();
			if (prePermissions) {
				program.command("permissions");
			}
			registerLifecycleCommands(program, { isJsonOutput: () => false });
			expect(program.commands.filter((command) => command.name() === "permissions").length).toBe(1);
			let threw = false;
			try {
				registerLifecycleCommands(program, { isJsonOutput: () => false });
			} catch {
				threw = true;
			}
			const namesList = program.commands.map((command) => command.name());
			expect(threw || new Set(namesList).size < namesList.length).toBe(true);
		});
		expect(run.cases).toBe(2);
	});
});
