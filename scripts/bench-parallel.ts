#!/usr/bin/env bun
// bun scripts/bench-parallel.ts --runs 30
// Time only the in-memory MCP round trip, not harness setup or client-side verification.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { createHarness, jsonPayload } from "../packages/mcp/src/protocol-client-harness.js";
import { FakeGuardedComputer } from "../packages/mcp/src/protocol-test-harness.js";

const { values } = parseArgs({ options: { runs: { type: "string", default: "30" } } });
const runs = Number(values.runs);
assert(Number.isSafeInteger(runs) && runs > 0, "--runs must be a positive integer");

const targets = [
	{ name: "Finder", pid: 1234, id: 20 },
	{ name: "Other", pid: 5678, id: 21 },
] as const;

class CountingComputer extends FakeGuardedComputer {
	reads = { listApps: 0, listAppIdentities: 0 };
	drift = false;

	override listApps() {
		return this.enumerate("listApps");
	}

	listAppIdentities() {
		return this.enumerate("listAppIdentities");
	}

	private async enumerate(method: keyof CountingComputer["reads"]) {
		this.reads[method]++;
		const first = this.reads.listApps + this.reads.listAppIdentities === 1;
		const apps = await super.listApps();
		return this.drift && first ? apps.filter((app) => app.name !== "Finder") : apps;
	}
}

class Samples {
	readonly ms: number[] = [];
	readonly readsPerRequest = new Map<string, number>();
	failures = 0;

	record(ms: number, reads: CountingComputer["reads"]) {
		this.ms.push(ms);
		const key = `listApps=${reads.listApps},listAppIdentities=${reads.listAppIdentities}`;
		this.readsPerRequest.set(key, (this.readsPerRequest.get(key) ?? 0) + 1);
	}

	report(label: string) {
		const sorted = this.ms.sort((a, b) => a - b);
		const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]?.toFixed(3) ?? "n/a";
		const reads = [...this.readsPerRequest].map(([key, count]) => `(${key})x${count}`).join(" ");
		process.stdout.write(
			`${label} requests=${sorted.length} failures=${this.failures} p50_ms=${percentile(0.5)} ` +
				`p95_ms=${percentile(0.95)} reads/request=${reads}\n`,
		);
	}
}

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
	assert(typeof value === "object" && value !== null && !Array.isArray(value));
}

function successfulResult(entry: unknown, app: string | undefined, pid: number) {
	assertRecord(entry);
	assert.equal(entry["app"], app);
	assert.equal(entry["ok"], true);
	const result = entry["result"];
	assertRecord(result);
	assert.equal(result["pid"], pid);
	return result;
}

const computer = new CountingComputer();
computer.delivery = "background";
const harness = await createHarness(computer, undefined, undefined, {
	serverOptions: { toolset: "full", replies: "verbose" },
});

async function request(name: "observe_apps" | "run_parallel", args: Record<string, unknown>, samples?: Samples) {
	computer.reads = { listApps: 0, listAppIdentities: 0 };
	const start = performance.now();
	const response = await harness.client.callTool({ name, arguments: args }).finally(() => {
		samples?.record(performance.now() - start, computer.reads);
	});
	assert(response.isError !== true, `${name} failed`);
	const entries = jsonPayload(response)[name === "observe_apps" ? "apps" : "batches"];
	assert(Array.isArray(entries) && entries.length === targets.length);
	const rows: unknown[] = entries;
	return rows;
}

async function measure(mode: "named" | "numeric") {
	const apps = targets.map(({ name, pid }) => (mode === "named" ? name : String(pid)));
	const observations = new Samples();
	const actions = new Samples();
	for (let run = 0; run < runs; run++) {
		let current = observations;
		try {
			const observed = await request("observe_apps", { apps }, observations);
			const effects = targets.map(({ name, pid, id }) => ({ kind: "setValue", pid, id, value: `${name}-${run}` }));
			const batches = effects.map(({ pid, id, value }, i) => {
				const result = successfulResult(observed[i], apps[i], pid);
				const token = result["observation_token"];
				assert(typeof token === "string" && token.length > 0);
				return {
					app: apps[i],
					observation_token: token,
					steps: [{ type: "set_value", element_index: String(id), value }],
				};
			});
			current = actions;
			computer.effects.length = 0;
			const results = await request("run_parallel", { batches }, actions);
			for (const [i, target] of targets.entries()) {
				const result = successfulResult(results[i], apps[i], target.pid);
				const steps = result["runSteps"];
				assertRecord(steps);
				assert.equal(steps["completed"], 1);
			}
			assert.equal(computer.effects.length, effects.length);
			assert.deepEqual(new Set(computer.effects), new Set(effects));
		} catch (error) {
			if (current.failures++ === 0) process.stderr.write(`${mode} run ${run + 1}: ${String(error)}\n`);
			process.exitCode = 1;
		}
	}
	observations.report(`${mode} observe_apps`);
	actions.report(`${mode} run_parallel`);
}

try {
	await measure("named");
	await measure("numeric");
	// A second resolution after the distinct-target check can make a missing name alias the numeric PID.
	computer.drift = true;
	const entries = await request("observe_apps", { apps: ["Finder", "1234"] });
	const outcomes = entries.map((entry) => {
		assertRecord(entry);
		if (entry["ok"] !== true) return { app: entry["app"], ok: entry["ok"], pid: null };
		const result = entry["result"];
		assertRecord(result);
		return { app: entry["app"], ok: true, pid: result["pid"] };
	});
	process.stdout.write(`drift observe_apps ${JSON.stringify({ reads: computer.reads, outcomes })}\n`);
} finally {
	await harness.close();
}
