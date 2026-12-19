import { afterAll, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerInterface } from "@opencua/core";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";
import { Command } from "commander";
import type { CommandResult, ReadCommandHost } from "./read-commands.js";

let capturedStateOptions: Record<string, unknown> | undefined;
let windowsResult: unknown;

class FakeWindows {
	list(): unknown {
		return windowsResult;
	}
}

const fakeState = {
	app: "A",
	bundleId: "b",
	pid: 1,
	frontmost: true,
	axAvailable: true,
	elements: [],
	screenshotBase64: "",
};

mock.module("@opencua/core", () => ({
	getAppStateForApp: async (...args: unknown[]) => {
		const options = args[2];
		capturedStateOptions =
			typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
		return fakeState;
	},
	axUnavailableNote: () => "note",
	MacOSWindows: FakeWindows,
}));

const {
	parseInteger,
	parsePositiveInteger,
	registerAppsStateCommand,
	registerScreenshotCommand,
	registerWindowsListCommand,
	registerAppsListCommand,
} = await import("./read-commands.js");

const workDir = mkdtempSync(join(tmpdir(), "opencua-read-commands-"));

afterAll(() => {
	rmSync(workDir, { recursive: true, force: true });
});

function makeHost(json: boolean, computer: unknown, sink: CommandResult[]): ReadCommandHost {
	return {
		cwd: workDir,
		json: () => json,
		withComputer: <T>(action: (c: ComputerInterface) => Promise<T>) => action(computer as ComputerInterface),
		emit: (result: CommandResult) => {
			sink.push(result);
		},
	};
}

function quiet(command: Command): Command {
	return command.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
}

const junk = [
	"12abc",
	"1.9",
	"1e3",
	"0x10",
	"5 6",
	"3,4",
	"7px",
	"1_000",
	"95%",
	"2e2",
	"1.5",
	"0.5",
	"",
	"abc",
	"-5",
	"0",
	"42",
];

describe("read-commands properties", () => {
	it("#given any string #when parseInteger returns n #then the trimmed string is a canonical integer and Number(value) equals n (invariant inv-199)", () => {
		const run = forAll(
			gen.oneOf(gen.pick(junk), gen.string({ chars: "0123456789+-. exa,%_" })),
			(value) => {
				let n: number;
				try {
					n = parseInteger(value, "v");
				} catch {
					return true;
				}
				return /^[+-]?\d+$/.test(value.trim()) && Number(value) === n;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given decimal-looking strings #when parsePositiveInteger succeeds #then it returns a safe integer at least 1 equal to the typed number (invariant inv-200)", () => {
		const run = forAll(
			gen.oneOf(gen.pick(junk), gen.string({ chars: "0123456789.e%_", min: 1 })),
			(value) => {
				let n: number;
				try {
					n = parsePositiveInteger(value);
				} catch {
					return true;
				}
				return Number.isSafeInteger(n) && n >= 1 && Number(value) === n;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given apps state argv with --max-elements or --window-id #when the command runs #then getAppStateForApp receives a finite positive integer (invariant inv-202)", async () => {
		const run = await forAllAsync(
			gen.tuple(
				gen.pick(["--max-elements", "--window-id"]),
				gen.pick(["abc", "", "-5", "0", "1.7", "1e9", "12", "7px"]),
			),
			async ([flag, value]) => {
				capturedStateOptions = undefined;
				const sink: CommandResult[] = [];
				const apps = quiet(new Command("apps"));
				registerAppsStateCommand(apps, makeHost(true, {}, sink));
				try {
					await apps.parseAsync(["state", "Finder", `${flag}=${value}`], { from: "user" });
				} catch {
					return true;
				}
				const key = flag === "--max-elements" ? "maxElements" : "windowId";
				const delivered = capturedStateOptions?.[key];
				return typeof delivered === "number" && Number.isSafeInteger(delivered) && delivered >= 1;
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it("#given comma separated region tokens #when screenshot parses --region #then a region is positive and exact or the arity message is thrown (invariant inv-203)", async () => {
		const tokens = ["0", "1", "-10", "7", "1.5", "12abc", "x", "", " 3 ", "1e3"];
		const run = await forAllAsync(
			gen.map(gen.array(gen.pick(tokens), { min: 1, max: 6 }), (parts) => parts.join(",")),
			async (value) => {
				let region: unknown;
				const computer = {
					screenshot: async (options: { region?: unknown }) => {
						region = options.region;
						return { data: new Uint8Array([1]), mimeType: "image/png", width: 1, height: 1 };
					},
				};
				const parts = value.split(",").map((part) => part.trim());
				const numbers = parts.map((part) => (/^[+-]?\d+$/.test(part) ? Number(part) : Number.NaN));
				const valid =
					parts.length === 4 &&
					numbers.every((n) => Number.isSafeInteger(n)) &&
					(numbers[2] ?? 0) > 0 &&
					(numbers[3] ?? 0) > 0;
				const program = quiet(new Command());
				registerScreenshotCommand(program, makeHost(true, computer, []));
				try {
					await program.parseAsync(["screenshot", `--region=${value}`, "-o", "shot.png"], { from: "user" });
				} catch (error) {
					return !valid && error instanceof Error && error.message === "region must be x,y,width,height";
				}
				if (!valid || typeof region !== "object" || region === null) return false;
				const r = region as Record<string, unknown>;
				return (
					r["x"] === numbers[0] && r["y"] === numbers[1] && r["width"] === numbers[2] && r["height"] === numbers[3]
				);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given a window controller list result #when windows list runs in JSON mode #then stdout is one line of valid JSON (invariant inv-204)", async () => {
		const cyclic: Record<string, unknown> = { a: 1 };
		cyclic["self"] = cyclic;
		const values: unknown[] = [undefined, () => 1, Symbol("s"), { n: 1n }, cyclic, { a: 1 }, [1, "x"], "str", null];
		const cases: number[] = [];
		const results: Promise<boolean>[] = [];
		const run = exhaustive([values.map((_, index) => index)], (index) => {
			cases.push(index);
			return true;
		});
		for (const index of cases) {
			results.push(
				(async () => {
					windowsResult = values[index];
					const sink: CommandResult[] = [];
					const windows = quiet(new Command("windows"));
					registerWindowsListCommand(windows, makeHost(true, {}, sink));
					try {
						await windows.parseAsync(["list"], { from: "user" });
					} catch {
						return false;
					}
					const stdout = sink[0]?.stdout;
					if (stdout === undefined || !stdout.endsWith("\n") || stdout.slice(0, -1).includes("\n")) return false;
					try {
						JSON.parse(stdout);
						return true;
					} catch {
						return false;
					}
				})(),
			);
			await results[results.length - 1];
		}
		const outcomes = await Promise.all(results);
		const checked = exhaustive([outcomes.map((_, index) => index)], (index) => outcomes[index] === true);
		expect(checked.cases).toBe(values.length);
		expect(run.cases).toBe(values.length);
	});

	it("lists identities without retrieving usage for text, preserving usage in JSON", async () => {
		const app = { pid: 321, bundleId: "test.app", name: "Example" };
		let usageReads = 0;
		const computer = {
			listAppIdentities: async () => [app],
			listApps: async () => {
				usageReads++;
				return [{ ...app, useCount: 13 }];
			},
		};
		for (const json of [false, true]) {
			const sink: CommandResult[] = [];
			const apps = quiet(new Command("apps"));
			registerAppsListCommand(apps, makeHost(json, computer, sink));
			await apps.parseAsync(["list"], { from: "user" });
			const stdout = sink[0]?.stdout ?? "";
			if (json) expect(JSON.parse(stdout)).toEqual([{ ...app, useCount: 13 }]);
			else expect(stdout).toBe("321\ttest.app\tExample\n");
			expect(usageReads).toBe(Number(json));
		}
	});

	it.failing(
		"#given apps with names and bundle ids containing tabs or newlines #when apps list prints human output #then each app is one line of 3 tab fields (invariant inv-206)",
		async () => {
			const run = await forAllAsync(
				gen.array(gen.record({ pid: gen.int(1, 99999), bundleId: gen.string(), name: gen.string() }), { max: 5 }),
				async (list) => {
					const sink: CommandResult[] = [];
					const apps = quiet(new Command("apps"));
					registerAppsListCommand(apps, makeHost(false, { listApps: async () => list }, sink));
					await apps.parseAsync(["list"], { from: "user" });
					const stdout = sink[0]?.stdout ?? "";
					const body = stdout.slice(0, -1);
					const lines = body === "" ? [] : body.split("\n");
					return lines.length === list.length && lines.every((line) => line.split("\t").length === 3);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);
});
