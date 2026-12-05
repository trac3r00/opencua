import { describe, expect, it, mock } from "bun:test";
import type { GuardedComputerInterface } from "@opencua/core";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";

interface Scope {
	readonly target: { readonly pid: number; readonly windowId?: number };
}

let scope: Scope | undefined;
let decision: unknown = { code: "lease-required", detail: "none" };
const seen: unknown[] = [];

mock.module("@opencua/core", () => ({
	ToolFailure: class extends Error {
		readonly info: unknown;
		constructor(message: string, info: unknown) {
			super(message);
			this.info = info;
		}
	},
	appendLeaseAudit: () => undefined,
	currentInputScope: () => scope,
	getRunningApplications: () => [],
	isOwnedSurfacePid: () => false,
	leaseHolderFromEnvironment: () => undefined,
	listWindows: () => [],
	processStartTime: () => undefined,
	readLeases: () => [],
	resolveLease: (...args: unknown[]) => {
		seen.push(args[2]);
		return decision;
	},
	resolveStateDir: () => "/nonexistent-opencua-test",
	withLease: async (...args: unknown[]) => {
		const run = args[1];
		return typeof run === "function" ? await Reflect.apply(run, undefined, []) : undefined;
	},
}));

const { withWindowLeases, appLeaseGate } = await import("./lease-gate.js");

const stateDir = "/nonexistent-opencua-test";

describe("lease-gate properties", () => {
	it.failing(
		"#given a lease guarded computer #when an Object.prototype method is called through the proxy #then it behaves as the plain method and is not gated (invariant inv-1381)",
		() => {
			scope = undefined;
			decision = { code: "lease-required", detail: "none" };
			const computer = {
				preflightInput: async () => ({ ok: true }),
				getInputObservation: () => undefined,
			};
			const proxy = withWindowLeases(computer as unknown as GuardedComputerInterface, {
				holder: "h",
				stateDir,
				owned: () => false,
			});
			const run = exhaustive(
				[["toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString"]],
				(name: string) => {
					const direct: unknown = Reflect.get(computer, name);
					const via: unknown = Reflect.get(proxy, name);
					if (typeof direct !== "function" || typeof via !== "function") throw new Error("not a function");
					const expected: unknown = Reflect.apply(direct, computer, ["x"]);
					const actual: unknown = Reflect.apply(via, proxy, ["x"]);
					if (actual instanceof Promise) actual.catch(() => undefined);
					expect(actual instanceof Promise).toBe(false);
					expect(typeof actual).toBe(typeof expected);
				},
			);
			expect(run.cases).toBe(6);
		},
	);

	it("#given running processes of one app and no leases #when refuse is asked #then it allows only when every process is an owned surface (invariant inv-1383)", () => {
		decision = { code: "lease-required", detail: "none" };
		const run = forAll(gen.array(gen.bool(), { min: 1, max: 4 }), (flags) => {
			const apps = flags.map((_, index) => ({ name: "App", bundleId: "com.example.thing", pid: 100 + index }));
			const gate = appLeaseGate({
				holder: "h",
				stateDir,
				owned: (pid) => flags[pid - 100] === true,
				apps: () => apps,
			});
			if (gate === undefined) throw new Error("no gate");
			expect(gate.refuse("App", "click") === undefined).toBe(flags.every((flag) => flag));
		});
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given a running app whose name or bundle id normalises to the request #when refuse is asked with a granted lease #then the app is found and allowed (invariant inv-1384)",
		() => {
			decision = { lease: {} };
			const run = forAll(
				gen.record({
					base: gen.string({ chars: "abcXYZ", min: 1, max: 8 }),
					byBundle: gen.bool(),
					candSuffix: gen.bool(),
					candSpace: gen.pick(["", " ", "\t"]),
					reqUpper: gen.bool(),
					reqSpace: gen.pick(["", " ", "  "]),
					reqSuffix: gen.pick(["", ".app", ".APP"]),
				}),
				(c) => {
					const field = `${c.candSpace}${c.base}${c.candSuffix ? ".app" : ""}${c.candSpace}`;
					const app = c.byBundle
						? { name: "zzz-other", bundleId: field, pid: 7 }
						: { name: field, bundleId: "zzz.other", pid: 7 };
					const gate = appLeaseGate({ holder: "h", stateDir, owned: () => false, apps: () => [app] });
					if (gate === undefined) throw new Error("no gate");
					const request = `${c.reqSpace}${c.reqUpper ? c.base.toUpperCase() : c.base}${c.reqSuffix}${c.reqSpace}`;
					expect(gate.refuse(request, "click")).toBeUndefined();
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given an addressed input and an input scope #when the gate checks the lease #then the window is the scope window only for the same pid and otherwise the latest observation (invariant inv-1387)", async () => {
		decision = { lease: {} };
		const run = await forAllAsync(
			gen.record({
				pid: gen.int(1, 50),
				obsWindow: gen.int(1, 1000),
				scopeWindow: gen.int(1001, 2000),
				kind: gen.pick(["none", "same", "sameNoWindow", "other"]),
			}),
			async (c) => {
				const computer = {
					preflightInput: async () => ({ ok: true }),
					getInputObservation: () => ({ windowId: c.obsWindow }),
					setValue: async () => "ok",
				};
				const proxy = withWindowLeases(computer as unknown as GuardedComputerInterface, {
					holder: "h",
					stateDir,
					owned: () => false,
				});
				scope =
					c.kind === "none"
						? undefined
						: c.kind === "same"
							? { target: { pid: c.pid, windowId: c.scopeWindow } }
							: c.kind === "sameNoWindow"
								? { target: { pid: c.pid } }
								: { target: { pid: c.pid + 100, windowId: c.scopeWindow } };
				const setValue: unknown = Reflect.get(proxy, "setValue");
				if (typeof setValue !== "function") throw new Error("not a function");
				seen.length = 0;
				await Reflect.apply(setValue, proxy, [c.pid, "v"]);
				scope = undefined;
				const expected = c.kind === "same" ? c.scopeWindow : c.obsWindow;
				expect(seen[seen.length - 1]).toEqual({ pid: c.pid, windowId: expected });
			},
		);
		expect(run.cases).toBe(200);
	});
});
