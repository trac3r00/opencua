import { describe, expect, it, mock } from "bun:test";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { AutomationStatus } from "../platform/macos-ffi/permission-prompts.js";
import type { PermissionKind } from "./interface.js";

const state = {
	authResult: "authorized" as unknown,
	authCalls: [] as string[],
	asks: [] as string[],
	autoCalls: [] as [string, boolean][],
	autoResult: "granted" as string,
};

function reset(): void {
	state.authResult = "authorized";
	state.authCalls = [];
	state.asks = [];
	state.autoCalls = [];
	state.autoResult = "granted";
}

mock.module("node-mac-permissions", () => {
	const m = {
		getAuthStatus: (kind: string): unknown => {
			state.authCalls.push(kind);
			return state.authResult;
		},
		askForScreenCaptureAccess: (): Promise<void> => {
			state.asks.push("screen");
			return Promise.resolve();
		},
		askForAccessibilityAccess: (): Promise<void> => {
			state.asks.push("accessibility");
			return Promise.resolve();
		},
		askForInputMonitoringAccess: (): Promise<void> => {
			state.asks.push("input-monitoring");
			return Promise.resolve();
		},
	};
	return { default: m, ...m };
});

mock.module("../platform/macos-ffi/permission-prompts.js", () => ({
	automationPermission: (bundleId: string, ask: boolean): string => {
		state.autoCalls.push([bundleId, ask]);
		return state.autoResult;
	},
}));

const { MacOSPermissions } = await import("./macos.js");

const KIND_SET: Record<PermissionKind, true> = {
	"apple-events": true,
	screen: true,
	accessibility: true,
	"input-monitoring": true,
};
const KINDS = Object.keys(KIND_SET) as PermissionKind[];
const MAC_NAMES: readonly string[] = ["screen", "accessibility", "input-monitoring"];
const NATIVE_KINDS = KINDS.filter((kind) => kind !== "apple-events");

const AUTOMATION_SET: Record<AutomationStatus, true> = {
	granted: true,
	denied: true,
	"not-determined": true,
	"not-running": true,
	unknown: true,
};
const AUTOMATION_STATUSES = Object.keys(AUTOMATION_SET) as AutomationStatus[];

const NATIVE_STATUSES: readonly string[] = ["not-determined", "not determined", "denied", "authorized", "restricted"];
const MALFORMED_STATUSES: readonly string[] = ["unknown", "", "Authorized"];
const PUBLIC_STATUSES: readonly string[] = ["not-determined", "denied", "authorized", "restricted", "unknown"];

type Outcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };

async function settle(promise: Promise<unknown>): Promise<Outcome> {
	try {
		return { ok: true, value: await promise };
	} catch (error) {
		return { ok: false, error };
	}
}

describe("#given macos permissions with mocked native modules", () => {
	it("#given every PermissionKind #when check runs #then getAuthStatus only receives a MacPermissionName (invariant inv-370)", async () => {
		const seen = new Map<PermissionKind, string[]>();
		for (const kind of KINDS) {
			reset();
			await settle(new MacOSPermissions().check(kind));
			seen.set(kind, [...state.authCalls]);
		}
		const run = exhaustive([KINDS], (kind) => {
			const calls = seen.get(kind) ?? [];
			if (kind === "apple-events") {
				expect(calls).toEqual([]);
				return;
			}
			expect(calls).toEqual([kind]);
			expect(MAC_NAMES.includes(calls[0] ?? "")).toBe(true);
		});
		expect(run.cases).toBe(4);
	});

	it("#given an out-of-domain kind string #when request runs #then it resolves silently while check reaches native code (invariant inv-371)", async () => {
		const known = new Set<string>(KINDS);
		const kindGen = gen.map(
			gen.oneOf(gen.string(), gen.pick(["", "Screen", "apple-events ", "😀", "input monitoring", "default"])),
			(s) => (known.has(s) ? `${s}?` : s),
		);
		const run = await forAllAsync(kindGen, async (raw) => {
			const kind = raw as PermissionKind;
			reset();
			const requested = await settle(new MacOSPermissions().request(kind));
			expect(requested).toEqual({ ok: true, value: undefined });
			expect(state.asks).toEqual([]);
			expect(state.autoCalls).toEqual([]);
			expect(state.authCalls).toEqual([]);
			await settle(new MacOSPermissions().check(kind));
			expect(state.authCalls).toEqual([raw]);
		});
		expect(run.cases).toBe(200);
	});

	it("#given native kinds with any native status and apple-events with any automation status #when check runs #then native never yields unknown, apple-events never yields restricted, and malformed native status rejects (invariant inv-373)", async () => {
		type Entry = { readonly kind: PermissionKind; readonly status: string; readonly outcome: Outcome };
		const entries: Entry[] = [];
		for (const kind of NATIVE_KINDS) {
			for (const status of [...NATIVE_STATUSES, ...MALFORMED_STATUSES]) {
				reset();
				state.authResult = status;
				entries.push({ kind, status, outcome: await settle(new MacOSPermissions().check(kind)) });
			}
		}
		for (const status of AUTOMATION_STATUSES) {
			reset();
			state.autoResult = status;
			entries.push({
				kind: "apple-events",
				status,
				outcome: await settle(new MacOSPermissions().check("apple-events")),
			});
		}
		const run = exhaustive([entries], (entry) => {
			if (entry.kind === "apple-events") {
				expect(entry.outcome.ok).toBe(true);
				if (entry.outcome.ok) expect(entry.outcome.value).not.toBe("restricted");
				return;
			}
			if (NATIVE_STATUSES.includes(entry.status)) {
				expect(entry.outcome.ok).toBe(true);
				if (entry.outcome.ok) expect(entry.outcome.value).not.toBe("unknown");
			} else {
				expect(entry.outcome.ok).toBe(false);
			}
		});
		expect(run.cases).toBe(29);
	});

	it("#given every AutomationStatus #when check apple-events runs #then the result is a defined PermissionStatus (invariant inv-374)", async () => {
		const results = new Map<AutomationStatus, Outcome>();
		for (const status of AUTOMATION_STATUSES) {
			reset();
			state.autoResult = status;
			results.set(status, await settle(new MacOSPermissions().check("apple-events")));
		}
		const run = exhaustive([AUTOMATION_STATUSES], (status) => {
			const outcome = results.get(status);
			expect(outcome?.ok).toBe(true);
			if (outcome?.ok) expect(PUBLIC_STATUSES.includes(String(outcome.value))).toBe(true);
		});
		expect(run.cases).toBe(5);
	});

	it("#given every native status #when mapped twice through check #then the second mapping equals the first (invariant inv-375)", async () => {
		const pairs = new Map<string, [Outcome, Outcome]>();
		for (const status of NATIVE_STATUSES) {
			reset();
			state.authResult = status;
			const first = await settle(new MacOSPermissions().check("screen"));
			state.authResult = first.ok ? first.value : undefined;
			const second = await settle(new MacOSPermissions().check("screen"));
			pairs.set(status, [first, second]);
		}
		const run = exhaustive([NATIVE_STATUSES], (status) => {
			const pair = pairs.get(status);
			expect(pair?.[0].ok).toBe(true);
			expect(pair?.[1]).toEqual(pair?.[0]);
		});
		expect(run.cases).toBe(5);
	});

	it("#given each kind, operation and bundleId #when check or request runs #then automationPermission is called only for apple-events with ask matching the operation (invariant inv-376)", async () => {
		const ops = ["check", "request"] as const;
		const bundles: readonly (string | null)[] = [null, "com.apple.Safari", ""];
		const calls = new Map<string, [string, boolean][]>();
		for (const kind of KINDS) {
			for (const op of ops) {
				for (const bundle of bundles) {
					reset();
					const permissions = new MacOSPermissions();
					if (op === "check") {
						await settle(bundle === null ? permissions.check(kind) : permissions.check(kind, bundle));
					} else {
						await settle(bundle === null ? permissions.request(kind) : permissions.request(kind, bundle));
					}
					calls.set(`${kind}|${op}|${String(bundle)}`, [...state.autoCalls]);
				}
			}
		}
		const run = exhaustive([KINDS, ops, bundles], (kind, op, bundle) => {
			const got = calls.get(`${kind}|${op}|${String(bundle)}`);
			if (kind === "apple-events") {
				expect(got).toEqual([[bundle ?? "com.apple.finder", op === "request"]]);
			} else {
				expect(got).toEqual([]);
			}
		});
		expect(run.cases).toBe(24);
	});
});
