import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Gen, exhaustive, forAll } from "@opencua/test-support";
import {
	type LeaseAuditEntry,
	type LeaseProbes,
	type LeaseTool,
	MAX_AUDIT_LINE_BYTES,
	type WindowLease,
	appendLeaseAudit,
	findLiveLease,
	leaseAuditPath,
	leaseLiveness,
	parseLeaseFile,
	parseLeaseHolder,
	resolveLease,
} from "./window-lease.js";

const BASE = Date.parse("2026-11-08T05:00:00.000Z");
const TOOL_POOL: readonly LeaseTool[] = ["click", "type", "script"];
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function rawLease(id: string, holder: string, grantedAt: string, expiresAt: string): Record<string, unknown> {
	return {
		id,
		holder,
		target: { bundleId: "com.apple.TextEdit", pid: 4242, startedAt: "s1", windowId: 77 },
		tools: ["click"],
		grantedAt,
		expiresAt,
		grantedBy: "cli",
	};
}

const leaseGen: Gen<WindowLease> = (random) => {
	const tools = TOOL_POOL.filter(() => random.bool(0.5));
	const first = TOOL_POOL[random.int(0, TOOL_POOL.length - 1)] ?? "click";
	const base = {
		id: `L-${random.int(0, 999)}`,
		holder: random.pick(["h1", "h2"]),
		grantedAt: new Date(BASE).toISOString(),
		expiresAt: new Date(BASE + random.pick([60_000, 3_600_000])).toISOString(),
		grantedBy: "cli" as const,
		tools: tools.length === 0 ? [first] : tools,
	};
	const target = {
		bundleId: "com.example.App",
		pid: random.pick([1, 2]),
		startedAt: random.pick(["s1", "s2"]),
		windowId: random.pick([10, 11]),
	};
	return random.bool(0.4)
		? { ...base, target: { ...target, region: { x: 0, y: 0, width: 5, height: 5 } } }
		: { ...base, target };
};

const probesGen: Gen<LeaseProbes> = (random) => {
	const now = BASE + random.pick([-1000, 30_000, 120_000]);
	const starts = new Map<number, string>([
		[1, random.pick(["s1", "s2"])],
		[2, random.pick(["s1", "s2"])],
	]);
	const owners = new Map<number, number>([
		[10, random.pick([1, 2])],
		[11, random.pick([1, 2])],
	]);
	return {
		now,
		startTime: (pid) => starts.get(pid),
		windowOwner: (windowId) => owners.get(windowId),
	};
};

interface Scenario {
	readonly leases: WindowLease[];
	readonly holder: string;
	readonly pid: number;
	readonly windowId: number | undefined;
	readonly tool: LeaseTool | undefined;
	readonly probes: LeaseProbes;
}

const scenarioGen: Gen<Scenario> = (random, size) => ({
	leases: Array.from({ length: random.int(0, Math.min(6, size)) }, () => leaseGen(random, size)),
	holder: random.pick(["h1", "h2"]),
	pid: random.pick([1, 2]),
	windowId: random.pick([10, 11, undefined]),
	tool: random.pick<LeaseTool | undefined>([undefined, "click", "type", "script", "drag"]),
	probes: probesGen(random, size),
});

describe("#given window lease properties", () => {
	it.failing(
		"#given a lease file with odd holder strings #when parsed #then every holder is already a canonical holder (invariant inv-253)",
		() => {
			const holders = [" agent ", "agent\n", "a\u0007b", "x".repeat(200), "ok-holder", "agent\t", "agent"];
			const run = forAll(
				(random) => Array.from({ length: random.int(1, 4) }, () => random.pick(holders)),
				(list) => {
					const text = JSON.stringify({
						version: 1,
						leases: list.map((holder, index) =>
							rawLease(`L-${index}`, holder, "2026-11-08T05:00:00Z", "2026-11-08T06:00:00Z"),
						),
					});
					for (const lease of parseLeaseFile(text)) {
						expect(parseLeaseHolder(lease.holder)).toBe(lease.holder);
					}
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given lease arrays with region leases #when findLiveLease and resolveLease run for a window and no tool #then they agree (invariant inv-258)",
		() => {
			const run = forAll(scenarioGen, (scenario) => {
				const windowId = scenario.windowId ?? 10;
				const decision = resolveLease(
					scenario.leases,
					scenario.holder,
					{ pid: scenario.pid, windowId },
					undefined,
					scenario.probes,
				);
				const found = findLiveLease(
					scenario.leases,
					scenario.holder,
					{ pid: scenario.pid, windowId },
					scenario.probes,
				);
				const resolved = "lease" in decision;
				expect(resolved).toBe(found !== undefined);
			});
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given ISO shaped timestamps with impossible fields #when a lease file is parsed #then kept leases carry real canonical instants (invariant inv-254)",
		() => {
			const pairs: readonly (readonly [string, string])[] = [
				["2026-02-30T00:00:00Z", "2026-03-02T01:00:00Z"],
				["2026-04-31T00:00:00Z", "2026-05-01T01:00:00Z"],
				["2026-11-08T24:00:00Z", "2026-11-09T01:00:00Z"],
				["2026-02-29T00:00:00Z", "2026-03-01T01:00:00Z"],
				["2026-11-08T05:00:60Z", "2026-11-08T06:00:00Z"],
				["2026-11-08T05:00:00Z", "2026-11-08T06:00:00Z"],
			];
			const canonical = (value: string): boolean =>
				new Date(Date.parse(value)).toISOString().slice(0, 19) === value.slice(0, 19);
			const run = exhaustive([pairs], (pair) => {
				const [grantedAt, expiresAt] = pair;
				const leases = parseLeaseFile(
					JSON.stringify({ version: 1, leases: [rawLease("L-1", "agent", grantedAt, expiresAt)] }),
				);
				for (const lease of leases) {
					expect(canonical(lease.grantedAt)).toBe(true);
					expect(canonical(lease.expiresAt)).toBe(true);
				}
			});
			expect(run.cases).toBe(6);
		},
	);

	it("#given mixed lease arrays #when resolveLease grants #then the lease matches holder pid window has no region is live and allows the tool (invariant inv-257)", () => {
		const run = forAll(scenarioGen, (scenario) => {
			const target =
				scenario.windowId === undefined
					? { pid: scenario.pid }
					: { pid: scenario.pid, windowId: scenario.windowId };
			const decision = resolveLease(scenario.leases, scenario.holder, target, scenario.tool, scenario.probes);
			if ("lease" in decision) {
				const lease = decision.lease;
				expect(scenario.leases.includes(lease)).toBe(true);
				expect(lease.holder).toBe(scenario.holder);
				expect(lease.target.pid).toBe(scenario.pid);
				if (scenario.windowId !== undefined) expect(lease.target.windowId).toBe(scenario.windowId);
				expect(lease.target.region).toBeUndefined();
				expect(leaseLiveness(lease, scenario.probes).live).toBe(true);
				if (scenario.tool !== undefined) expect(lease.tools.includes(scenario.tool)).toBe(true);
			} else {
				expect(decision.detail.length).toBeGreaterThan(0);
			}
		});
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given audit entries with long astral reasons and holders #when appendLeaseAudit runs #then one valid bounded line is written to the right day or a RangeError precedes any write (invariant inv-260)",
		() => {
			const atGen: Gen<Date> = (random) =>
				random.pick([
					new Date(Date.UTC(2026, 10, 8, 23, 59, 59, 999)),
					new Date(Date.UTC(2026, 10, 9, 0, 0, 0, 0)),
					new Date(BASE + random.int(0, 86_400_000)),
					new Date(Number.NaN),
				]);
			const reasonGen: Gen<string | undefined> = (random) =>
				random.pick([
					undefined,
					`${"a".repeat(511)}😀${"b".repeat(random.int(0, 50))}`,
					"😀".repeat(random.int(0, 2500)),
					"short reason",
				]);
			const run = forAll(
				(random, size) => ({
					reason: reasonGen(random, size),
					holder: random.bool(0.2) ? "h".repeat(random.int(3000, 5000)) : "agent",
					at: atGen(random, size),
				}),
				(input) => {
					const dir = mkdtempSync(join(tmpdir(), "opencua-lease-prop-"));
					try {
						const entry: LeaseAuditEntry =
							input.reason === undefined
								? { event: "refuse", holder: input.holder, by: "server" }
								: { event: "refuse", holder: input.holder, reason: input.reason, by: "server" };
						let path: string;
						try {
							path = appendLeaseAudit(dir, entry, input.at);
						} catch (error) {
							expect(error instanceof RangeError).toBe(true);
							expect(existsSync(join(dir, "audit"))).toBe(false);
							return;
						}
						const text = readFileSync(path, "utf8");
						expect(text.endsWith("\n")).toBe(true);
						const line = text.slice(0, -1);
						expect(line.includes("\n")).toBe(false);
						expect(Buffer.byteLength(text, "utf8")).toBeLessThan(MAX_AUDIT_LINE_BYTES);
						const parsed: unknown = JSON.parse(line);
						expect(typeof parsed === "object" && parsed !== null).toBe(true);
						const record = parsed as Record<string, unknown>;
						expect(record["at"]).toBe(input.at.toISOString());
						expect(path).toBe(leaseAuditPath(dir, input.at));
						const reason = record["reason"];
						if (typeof reason === "string") expect(LONE_SURROGATE.test(reason)).toBe(false);
					} finally {
						rmSync(dir, { recursive: true, force: true });
					}
				},
				{ cases: 60 },
			);
			expect(run.cases).toBe(60);
		},
	);
});
