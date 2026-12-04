import { describe, expect, it } from "bun:test";
import type { AutomationStatus } from "@opencua/core";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { parsePermissionRequests, requestPermissions } from "./self-check.js";
import type { PermissionRequest, PermissionRequestReport } from "./self-check.js";

const STATUSES: readonly AutomationStatus[] = ["granted", "denied", "not-determined", "not-running", "unknown"];

interface Step {
	readonly request: PermissionRequest;
	readonly status: AutomationStatus;
}

const stepGen = gen.oneOf<Step>(
	gen.map(gen.pick(["accessibility", "screen-recording"] as const), (kind) => ({
		request: { kind },
		status: "unknown",
	})),
	gen.map(
		gen.tuple(
			gen.pick(["com.apple.finder", "com.apple.Safari", "__proto__", "constructor", "x"]),
			gen.bool(),
			gen.pick(STATUSES),
		),
		([bundleId, ask, status]) => ({ request: { kind: "automation", bundleId, ask }, status }),
	),
);

describe("self-check permission properties", () => {
	it("#given automation items with whitespace around the colon #when parsed #then whitespace before the colon throws and elsewhere is accepted (invariant inv-1542)", () => {
		const ws = ["", " ", "\t"];
		const run = exhaustive([ws, ws, ws, ws] as const, (a: string, b: string, c: string, d: string) => {
			const input = `${a}automation${b}:${c}com.apple.finder${d}`;
			if (b !== "") {
				expect(() => parsePermissionRequests(input)).toThrow("unknown permission request");
			} else {
				expect(parsePermissionRequests(input)).toEqual([
					{ kind: "automation", bundleId: "com.apple.finder", ask: true },
				]);
			}
			return true;
		});
		expect(run.cases).toBe(81);
	});

	it("#given request lists with repeated kinds and bundle ids #when requestPermissions runs #then report keys match requested kinds and the last automation answer wins (invariant inv-1547)", () => {
		const run = forAll(gen.array(stepGen, { min: 0, max: 8 }), (steps) => {
			const queue = steps.filter((step) => step.request.kind === "automation").map((step) => step.status);
			const report: PermissionRequestReport = requestPermissions(
				steps.map((step) => step.request),
				{
					requestAccessibility: () => true,
					requestScreenRecording: () => false,
					automation: (_bundleId, ask) => (ask ? "granted" : (queue.shift() ?? "unknown")),
					launchSystemEvents: () => {},
					pause: () => {},
				},
			);
			const kinds = steps.map((step) => step.request.kind);
			expect(Object.hasOwn(report, "accessibility")).toBe(kinds.includes("accessibility"));
			expect(Object.hasOwn(report, "screenRecording")).toBe(kinds.includes("screen-recording"));
			const expected = new Map<string, AutomationStatus>();
			for (const step of steps) {
				if (step.request.kind !== "automation") continue;
				const final = step.status === "not-determined" && step.request.ask ? "granted" : step.status;
				expected.set(step.request.bundleId, final);
			}
			if (expected.size === 0) {
				expect(Object.hasOwn(report, "automation")).toBe(false);
				return true;
			}
			const automation = report.automation ?? {};
			expect(Object.keys(automation).sort()).toEqual([...expected.keys()].sort());
			for (const [bundleId, status] of expected) {
				expect(Object.getOwnPropertyDescriptor(automation, bundleId)?.value).toBe(status);
			}
			return true;
		});
		expect(run.cases).toBe(200);
	});
});
