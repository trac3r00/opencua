import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { forAllAsync, gen } from "@opencua/test-support";
import { GuardedSession } from "./guarded-session.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import { WorkerCoordinator } from "./worker-coordinator.js";
import type { WorkerRegistry } from "./worker-registry.js";

type Entry = {
	worker_id: string;
	task: string;
	app: string;
	agent_name?: string;
	parent_agent_name?: string;
	appPid: number;
	windowId?: number;
	ownerPid: number;
	lease?: string;
	busy?: { run: string };
};

class FakeRegistry {
	readonly ownerPid = 4242;
	readonly entries = new Map<string, Entry>();

	claim(list: readonly Entry[]): Entry[] {
		return list.map((item) => {
			const entry: Entry = { ...item, lease: randomUUID() };
			this.entries.set(entry.worker_id, entry);
			return entry;
		});
	}

	release(key: string): void {
		this.entries.delete(key);
	}

	find(key: string): Entry | undefined {
		return this.entries.get(key);
	}

	holder(pid: number): Entry | undefined {
		return [...this.entries.values()].find((entry) => entry.appPid === pid);
	}

	beginRun(key: string): { run: string } {
		const run = { run: randomUUID() };
		const entry = this.entries.get(key);
		if (entry !== undefined) entry.busy = run;
		return run;
	}

	endRun(key: string): void {
		const entry = this.entries.get(key);
		if (entry === undefined) return;
		const { busy, ...rest } = entry;
		if (busy !== undefined) this.entries.set(key, rest);
	}
}

async function pidOf(computer: FakeGuardedComputer, name: string): Promise<number> {
	const app = (await computer.listApps()).find((candidate) => candidate.name === name);
	if (app === undefined) throw new Error(`missing app ${name}`);
	return app.pid;
}

const ids = gen.string({ chars: "abcxyz019_-", min: 1, max: 12 });

describe("WorkerCoordinator property tests", () => {
	it("#given coordinators sharing one registry #when one assigns and another observes, closes and the assigner releases #then the worker is observable until released and closing an adopter keeps the claim (fix 0be5808)", async () => {
		const run = await forAllAsync(
			gen.record({
				id: ids,
				task: gen.string({ chars: "abc XYZ", min: 0, max: 20 }),
				agent: gen.oneOf<string | undefined>(
					gen.constant(undefined),
					gen.string({ chars: "abcXYZ", min: 1, max: 8 }),
				),
				closeB: gen.bool(),
			}),
			async ({ id, task, agent, closeB }) => {
				const computer = new FakeGuardedComputer();
				computer.delivery = "background";
				const registry = new FakeRegistry();
				const shared = registry as unknown as WorkerRegistry;
				const a = new WorkerCoordinator(new GuardedSession(computer), computer, shared);
				const b = new WorkerCoordinator(new GuardedSession(computer), computer, shared);
				const c = new WorkerCoordinator(new GuardedSession(computer), computer, shared);
				try {
					await a.assign([
						{ worker_id: id, task, app: "Finder", ...(agent === undefined ? {} : { agent_name: agent }) },
					]);
					const seen = await b.observe(id);
					expect(seen.worker_id).toBe(id);
					if (closeB) {
						await b.close();
						expect(registry.find(id)).toBeDefined();
					}
					a.release(id);
					expect(registry.find(id)).toBeUndefined();
					await expect(c.observe(id)).rejects.toThrow(/not assigned/);
					if (!closeB) await expect(b.observe(id)).rejects.toThrow(/not assigned/);
				} finally {
					await a.close();
					await b.close();
					await c.close();
				}
			},
			{ cases: 15 },
		);
		expect(run.cases).toBe(15);
	});

	it.failing(
		"#given an adopted worker whose registry entry has no lease #when the entry is removed and the worker is observed again #then lookup no longer returns the stale worker (invariant inv-1693)",
		async () => {
			const run = await forAllAsync(
				gen.record({ id: ids, task: gen.string({ chars: "abc ", min: 0, max: 10 }) }),
				async ({ id, task }) => {
					const computer = new FakeGuardedComputer();
					computer.delivery = "background";
					const registry = new FakeRegistry();
					registry.entries.set(id, {
						worker_id: id,
						task,
						app: "Finder",
						appPid: await pidOf(computer, "Finder"),
						ownerPid: 1,
					});
					const b = new WorkerCoordinator(
						new GuardedSession(computer),
						computer,
						registry as unknown as WorkerRegistry,
					);
					try {
						await b.observe(id);
						registry.entries.delete(id);
						await expect(b.observe(id)).rejects.toThrow(/not assigned/);
					} finally {
						await b.close();
					}
				},
				{ cases: 15 },
			);
			expect(run.cases).toBe(15);
		},
	);
});
