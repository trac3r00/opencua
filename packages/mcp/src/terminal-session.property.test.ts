import { describe, expect, it, mock } from "bun:test";
import type { HostCapabilities, StopStatusSource } from "@opencua/core";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { AppLeaseGate } from "./lease-gate.js";
import type { TerminalCommandSource, TerminalGuardOptions } from "./terminal-session.js";

const realCore = await import("@opencua/core");

mock.module("@opencua/core", () => ({
	...realCore,
	describeUserStop: () => "stopped by user",
	dispatchTerminalCommand: async () => {
		throw new Error("real dispatch blocked in tests");
	},
	readVisibleText: () => {
		throw new Error("real read blocked in tests");
	},
}));

const { TerminalGuardSession } = await import("./terminal-session.js");

type StopKind = "none" | "stopped" | "running";
type AllowKind = "undef" | "empty" | "terminal" | "other";
type LeaseKind = "absent" | "allow" | "refuse";

interface State {
	readonly closed: boolean;
	readonly stop: StopKind;
	readonly allow: AllowKind;
	readonly acc: boolean;
	readonly locked: boolean;
	readonly delivery: "attended" | "background";
	readonly onConsole: boolean | undefined;
	readonly lease: LeaseKind;
}

const allStates: readonly State[] = [false, true].flatMap((closed) =>
	(["none", "stopped", "running"] as const).flatMap((stop) =>
		(["undef", "empty", "terminal", "other"] as const).flatMap((allow) =>
			[false, true].flatMap((acc) =>
				[false, true].flatMap((locked) =>
					(["attended", "background"] as const).flatMap((delivery) =>
						[true, false, undefined].flatMap((onConsole) =>
							(["absent", "allow", "refuse"] as const).map(
								(lease): State => ({ closed, stop, allow, acc, locked, delivery, onConsole, lease }),
							),
						),
					),
				),
			),
		),
	),
);

function allowList(kind: AllowKind): readonly string[] | undefined {
	if (kind === "undef") return undefined;
	if (kind === "empty") return [];
	if (kind === "terminal") return ["COM.apple.terminal"];
	return ["com.example.other"];
}

function build(state: State) {
	const calls: string[] = [];
	let leaseCalls = 0;
	const dispatch: TerminalCommandSource = async (command) => {
		calls.push(command);
		return { dispatched: true, marker: "m" };
	};
	const stopSwitch = {
		status: () => ({ stopped: state.stop === "stopped" }),
	} as unknown as StopStatusSource;
	const leases = {
		refuse: () => {
			leaseCalls += 1;
			return state.lease === "refuse" ? { reason: "lease-refused-test", message: "no lease" } : undefined;
		},
	} as unknown as AppLeaseGate;
	const options: TerminalGuardOptions = {
		allowedBundleIds: allowList(state.allow),
		delivery: state.delivery,
		probeHost: () =>
			({
				permissions: { accessibility: state.acc },
				session: { screenLocked: state.locked, onConsole: state.onConsole },
			}) as unknown as HostCapabilities,
		dispatch,
		readText: () => "visible",
		...(state.stop === "none" ? {} : { stopSwitch }),
		...(state.lease === "absent" ? {} : { leases }),
	};
	const session = new TerminalGuardSession(options);
	if (state.closed) session.close();
	return { session, calls, leaseCount: () => leaseCalls };
}

function policyOk(state: State): boolean {
	return (
		!state.closed &&
		state.stop !== "stopped" &&
		(state.allow === "undef" || state.allow === "terminal") &&
		state.acc &&
		!state.locked
	);
}

describe("TerminalGuardSession properties", () => {
	it.failing(
		"#given a dispatch stub that executes or fails #when run reports terminal-run-failed #then the command was not executed (invariant inv-1583)",
		async () => {
			const run = await forAllAsync(gen.pick<string>(["reject", "ok", "circular", "bigint"]), async (kind) => {
				let executed = false;
				const dispatch = (async () => {
					if (kind === "reject") throw new Error("could not dispatch");
					executed = true;
					if (kind === "circular") {
						const circular: Record<string, unknown> = { dispatched: true, marker: "c" };
						circular["self"] = circular;
						return circular;
					}
					if (kind === "bigint") return { dispatched: true, marker: "b", windowId: 2n };
					return { dispatched: true, marker: "ok" };
				}) as unknown as TerminalCommandSource;
				const session = new TerminalGuardSession({
					allowedBundleIds: undefined,
					delivery: "attended",
					probeHost: () =>
						({
							permissions: { accessibility: true },
							session: { screenLocked: false, onConsole: true },
						}) as unknown as HostCapabilities,
					dispatch,
					readText: () => "",
				});
				const result = await session.run("echo hi");
				if (JSON.stringify(result).includes("terminal-run-failed")) expect(executed).toBe(false);
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given every policy, lease and command combination #when run is called #then dispatch runs at most once with the exact command and only when every guard passes (invariant inv-1585)", () => {
		const commands: readonly unknown[] = ["echo hi", "  padded cmd  ", "   ", 42];
		const run = exhaustive<[State, unknown]>([allStates, commands], (state, command) => {
			const { session, calls } = build(state);
			void session.run(command).catch(() => undefined);
			const allowed =
				policyOk(state) &&
				state.delivery === "attended" &&
				state.onConsole === true &&
				typeof command === "string" &&
				command.trim() !== "" &&
				state.lease !== "refuse";
			expect(calls.length).toBe(allowed ? 1 : 0);
			if (allowed) expect(calls[0]).toBe(command);
		});
		expect(run.cases).toBe(6912);
	});

	it("#given every policy state #when run passes policy #then read also passes policy (invariant inv-1586)", () => {
		const run = exhaustive<[State]>([allStates], (state) => {
			const runSide = build({ ...state, lease: "absent" });
			void runSide.session.run("echo hi").catch(() => undefined);
			if (runSide.calls.length === 1) {
				const readSide = build(state);
				expect(readSide.session.read(undefined)).toBe("visible");
			}
		});
		expect(run.cases).toBe(1728);
	});

	it("#given simultaneously failing conditions #when run is called #then the first reason in fixed precedence is reported and leases are consulted only for valid commands past policy (invariant inv-1588)", async () => {
		const run = await forAllAsync(
			gen.tuple<[State, unknown]>(gen.pick(allStates), gen.pick<unknown>(["echo hi", "", "  ", 42, null])),
			async ([state, command]) => {
				const { session, leaseCount } = build(state);
				const result = await session.run(command);
				const valid = typeof command === "string" && command.trim() !== "";
				let expected: string;
				if (state.closed) expected = "terminal-session-closed";
				else if (state.stop === "stopped") expected = "user-stopped";
				else if (state.allow === "empty" || state.allow === "other") expected = "terminal-not-approved";
				else if (!state.acc) expected = "accessibility-permission-required";
				else if (state.locked) expected = "screen-locked";
				else if (state.delivery !== "attended" || state.onConsole !== true)
					expected = "terminal-mutation-unavailable";
				else if (!valid) expected = "terminal-invalid-command";
				else if (state.lease === "refuse") expected = "lease-refused-test";
				else expected = "dispatched";
				expect(JSON.stringify(result)).toContain(expected);
				const consulted =
					state.lease !== "absent" &&
					policyOk(state) &&
					state.delivery === "attended" &&
					state.onConsole === true &&
					valid;
				expect(leaseCount()).toBe(consulted ? 1 : 0);
			},
			{ cases: 400 },
		);
		expect(run.cases).toBe(400);
	});
});
