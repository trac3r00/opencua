import { expect, it, mock } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";

type Parser = (value: string, previous?: unknown) => unknown;
type Handler = (...args: unknown[]) => unknown;
type StateResult = { shown: boolean; mode?: string } | null;
type StateFn = () => Promise<StateResult>;

const parsers = new Map<string, Parser>();
const actions = new Map<string, Handler>();
const globalOpts: Record<string, unknown> = {};
const sentIndices: number[] = [];
const scratch = join(tmpdir(), "opencua-cli-property-unused");

class FakeCommand {
	private label = "";
	name(label: string): this {
		this.label = label;
		return this;
	}
	description(): this {
		return this;
	}
	version(): this {
		return this;
	}
	argument(): this {
		return this;
	}
	allowExcessArguments(): this {
		return this;
	}
	alias(): this {
		return this;
	}
	hook(): this {
		return this;
	}
	option(flags: string, _description?: string, parser?: unknown): this {
		if (typeof parser === "function" && !parsers.has(flags)) parsers.set(flags, parser as Parser);
		return this;
	}
	requiredOption(flags: string, _description?: string, parser?: unknown): this {
		return this.option(flags, _description, parser);
	}
	command(spec: string): FakeCommand {
		const child = new FakeCommand();
		child.label = spec.split(" ")[0] ?? spec;
		return child;
	}
	action(handler: Handler): this {
		actions.set(this.label, handler);
		return this;
	}
	opts(): Record<string, unknown> {
		return globalOpts;
	}
	async parseAsync(): Promise<this> {
		return this;
	}
}

class FakeHostComputer {
	setTarget(): void {}
	async close(): Promise<void> {}
	async setValue(_pid: number, index: number): Promise<void> {
		sentIndices.push(index);
	}
}

const noop = (): void => {};

mock.module("commander", () => ({ Command: FakeCommand }));
mock.module("@opencua/core", () => ({
	MacOSHostComputer: FakeHostComputer,
	NOOP_POINTER_OVERLAY: { setMode: noop },
	agentCursorEnabled: () => false,
	getAppStateForApp: async () => ({ pid: 4242 }),
	setElementValue: async (computer: FakeHostComputer, pid: number, index: number) => {
		await computer.setValue(pid, index);
		return { typed: false };
	},
	createCursorOverlay: () => ({ setMode: noop }),
}));
// The real module stays underneath the overrides: a command module another test in this worker already loaded keeps
// every export it links against when this mock replaces the module.
const realLight = await import("@opencua/core/light");
mock.module("@opencua/core/light", () => ({
	...realLight,
	AppApprovalStore: class {},
	StopSwitch: class {},
	resolveStateDir: () => scratch,
}));
mock.module("./daemon-commands.js", () => ({ registerDaemonCommands: noop }));
mock.module("./daemon.js", () => ({ forwardToDaemon: async () => undefined }));
mock.module("./helper-route.js", () => ({
	IN_HELPER_ENV: "OPENCUA_PROPERTY_TEST_IN_HELPER",
	needsHelperPermissions: () => false,
}));
mock.module("./host-computer.js", () => ({
	deliveryFromEnv: () => undefined,
	approvalFromEnv: () => ({}),
	createHostComputer: async () => new FakeHostComputer(),
	resolveTargetPid: async () => undefined,
}));
mock.module("./hud-commands.js", () => ({ registerHudCommands: noop }));
mock.module("./knowledge-commands.js", () => ({ registerKnowledgeCommands: noop }));
mock.module("./layout.js", () => ({
	resolveLayout: () => ({ configPath: join(scratch, "config.json"), helperExecutable: join(scratch, "none") }),
}));
mock.module("./lease-commands.js", () => ({ registerLeaseCommands: noop }));
mock.module("./lifecycle-commands.js", () => ({
	registerLifecycleCommands: noop,
	resolveCursorMotion: () => undefined,
	runBuddyPermissionsGrant: async () => ({ granted: [], missing: [], optionalMissing: [], notAsked: [] }),
}));
const { parseInteger, parsePositiveInteger } = await import("./read-commands.js");
mock.module("./read-commands.js", () => ({
	parseInteger,
	parsePositiveInteger,
	registerAppsListCommand: noop,
	registerAppsStateCommand: noop,
	registerCursorCommand: noop,
	registerScreenCommand: noop,
	registerScreenshotCommand: noop,
	registerWindowsListCommand: noop,
}));
mock.module("./skills-command.js", () => ({ registerSkillsCommands: noop }));
mock.module("./space-commands.js", () => ({ registerSpaceCommands: noop }));
mock.module("./stop-gate.js", () => ({
	commandPathOf: () => "",
	isInputCommand: () => false,
	stopRefusalFor: () => undefined,
}));

const { waitForCursorOverlayAck } = await import("./cli.js");

function parserFor(flags: string): Parser {
	const parser = parsers.get(flags);
	if (parser === undefined) throw new Error(`no parser registered for ${flags}`);
	return parser;
}

function outcome(run: () => unknown): { ok: boolean; value: unknown } {
	try {
		return { ok: true, value: run() };
	} catch (error) {
		return { ok: false, value: error instanceof Error ? error.message : String(error) };
	}
}

const modes = ["pointer", "scroll", "thinking"] as const;

it.failing(
	"#given any pollMs and an advancing clock #when waitForCursorOverlayAck polls #then sleep only gets positive durations (invariant inv-111)",
	async () => {
		const run = await forAllAsync(
			gen.record({
				pollMs: gen.oneOf(gen.pick([-100, 0, Number.NaN]), gen.int(1, 1000)),
				timeoutMs: gen.int(0, 5000),
				step: gen.int(1, 50),
			}),
			async (c) => {
				let t = 0;
				const slept: number[] = [];
				const state: StateFn = async () => ({ shown: false, mode: "none" });
				await waitForCursorOverlayAck(
					{ setMode: noop, state },
					{
						requestedMode: "pointer",
						timeoutMs: c.timeoutMs,
						pollMs: c.pollMs,
						now: () => {
							t += c.step;
							return t;
						},
						sleep: async (ms) => {
							slept.push(ms);
							t += Number.isFinite(ms) && ms > 0 ? ms : 0;
						},
					},
				);
				expect(slept.every((ms) => ms > 0)).toBe(true);
			},
		);
		expect(run.cases).toBe(200);
	},
);

it.failing(
	"#given any timeoutMs and slow states #when waitForCursorOverlayAck resolves #then it never returns true at or after the deadline (invariant inv-112)",
	async () => {
		const run = await forAllAsync(
			gen.record({
				timeoutMs: gen.oneOf(gen.pick([Number.NaN, -50, 0]), gen.int(1, 5000)),
				delay: gen.int(0, 300),
				match: gen.bool(0.5),
			}),
			async (c) => {
				const start = 1000;
				let t = start;
				const state: StateFn = async () => {
					t += c.delay;
					return { shown: true, mode: c.match ? "scroll" : "pointer" };
				};
				const result = await waitForCursorOverlayAck(
					{ setMode: noop, state },
					{
						requestedMode: "scroll",
						timeoutMs: c.timeoutMs,
						now: () => t,
						sleep: async (ms) => {
							t += Number.isFinite(ms) && ms > 0 ? ms : 0;
						},
					},
				);
				if (result) expect(t < start + c.timeoutMs).toBe(true);
			},
		);
		expect(run.cases).toBe(200);
	},
);

it("#given a sequence of polled states or the noop overlay #when waitForCursorOverlayAck runs with a requested mode #then it is true iff a polled state matched before the deadline (invariant inv-114)", async () => {
	const stateGen = gen.oneOf<StateResult>(
		gen.constant(null),
		gen.record({ shown: gen.bool(), mode: gen.pick(["pointer", "scroll", "thinking", "other"]) }),
	);
	const run = await forAllAsync(
		gen.record({
			states: gen.array(stateGen, { max: 15 }),
			requested: gen.pick(modes),
			timeoutMs: gen.int(1, 2000),
			pollMs: gen.int(1, 300),
			noop: gen.bool(0.25),
		}),
		async (c) => {
			let t = 0;
			let slept = 0;
			let index = 0;
			const state: StateFn = async () => {
				const value = c.states[index] ?? null;
				index += 1;
				return value;
			};
			const options = {
				requestedMode: c.requested,
				timeoutMs: c.timeoutMs,
				pollMs: c.pollMs,
				now: () => t,
				sleep: async (ms: number) => {
					slept += ms;
					t += ms;
				},
			};
			if (c.noop) {
				const result = await waitForCursorOverlayAck({ setMode: noop }, options);
				expect(result).toBe(false);
				expect(slept).toBe(c.timeoutMs);
				return;
			}
			const result = await waitForCursorOverlayAck({ setMode: noop, state }, options);
			const polls = Math.ceil(c.timeoutMs / c.pollMs);
			const expected = c.states.slice(0, polls).some((s) => s !== null && s.mode === c.requested);
			expect(result).toBe(expected);
		},
	);
	expect(run.cases).toBe(200);
});

it("#given strings with a numeric prefix and junk #when the integer option parsers run #then only whole canonical decimal integers are accepted (invariant inv-115)", () => {
	const flags = ["-x, --x <x>", "-y, --y <y>", "--target-pid <pid>", "-d, --duration <ms>"];
	const run = forAll(
		gen.record({
			flag: gen.pick(flags),
			text: gen.oneOf(
				gen.pick(["12abc", "1.9", "1e3", "0x10", "5,6", " 7 ", "100px", "", "-3", "007"]),
				gen.string({ chars: "0123456789 -+.ex,abc", max: 8 }),
			),
		}),
		(c) => {
			const parse = parserFor(c.flag);
			const result = outcome(() => parse(c.text));
			if (!result.ok) return;
			expect(/^\s*[+-]?\d+\s*$/.test(c.text)).toBe(true);
			expect(Number(c.text.trim())).toBe(result.value as number);
		},
	);
	expect(run.cases).toBe(200);
});

it("#given element index strings #when apps set-value runs #then only safe decimal ids are sent and reported (invariant inv-118)", async () => {
	const setValue = actions.get("set-value");
	if (setValue === undefined) throw new Error("set-value action not registered");
	const run = await forAllAsync(
		gen.oneOf(
			gen.pick(["", " ", "1e3", "0x10", "1.0", "9007199254740993", "1e21", "-0", "007", "-1", "abc", "2.5"]),
			gen.string({ chars: "0123456789e.x-", max: 6 }),
		),
		async (raw) => {
			sentIndices.length = 0;
			const captured: string[] = [];
			const original = process.stdout.write;
			globalOpts["json"] = true;
			process.stdout.write = ((chunk: unknown) => {
				captured.push(String(chunk));
				return true;
			}) as unknown as typeof process.stdout.write;
			let accepted = true;
			try {
				await setValue("Calculator", raw, "v");
			} catch {
				accepted = false;
			} finally {
				process.stdout.write = original;
				globalOpts["json"] = false;
			}
			const valid = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw));
			expect(accepted).toBe(valid);
			expect(sentIndices).toEqual(valid ? [Number(raw)] : []);
			if (!accepted) return;
			const line = captured.join("").trim();
			const written = JSON.parse(line) as { elementIndex: unknown };
			const sent = sentIndices[0];
			expect(written.elementIndex).toBe(sent);
			expect(Number.isSafeInteger(sent) && (sent ?? -1) >= 0).toBe(true);
		},
	);
	expect(run.cases).toBe(200);
});

it.each(["menu", "pinch"])("#given apps commands #then %s is registered on the CLI", (verb) => {
	expect(actions.has(verb)).toBe(true);
});

it("#given each option parser #when called with a previous value as Commander does #then the result depends on the argument alone (invariant inv-116)", () => {
	const flags = [
		"-x, --x <x>",
		"-y, --y <y>",
		"--target-pid <pid>",
		"-d, --duration <ms>",
		"-b, --button <button>",
		"-d, --direction <direction>",
	];
	const run = exhaustive<[string, string, unknown]>(
		[flags, ["0", "3", "-1", "500", "left", "right", "up", "abc"], [undefined, 500, 3, "left"]],
		(flag, value, previous) => {
			const parse = parserFor(flag);
			expect(outcome(() => parse(value, previous))).toEqual(outcome(() => parse(value)));
		},
	);
	expect(run.cases).toBe(192);
});
