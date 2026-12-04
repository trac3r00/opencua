import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolFailure } from "@opencua/core";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { type SharedWorkerClaim, fileWorkerRegistry } from "./worker-registry.js";

const running = (): string => "boot";
const starts: Readonly<Record<number, string>> = { 111: "s111", 222: "s222", 333: "s333" };
const known = (pid: number): string | undefined => starts[pid];

function withDir<T>(work: (directory: string) => T): T {
	const directory = mkdtempSync(join(tmpdir(), "opencua-workers-prop-"));
	try {
		return work(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function fileText(directory: string): string {
	return readFileSync(join(directory, "registry.json"), "utf8");
}

function claimOf(workerId: string, appPid: number, ownerPid: number): SharedWorkerClaim {
	return { worker_id: workerId, task: "t", app: "App", appPid, ownerPid };
}

describe("worker registry properties", () => {
	it.failing(
		"#given one registry #when a batch with any worker ids is claimed #then no worker id is stored twice (invariant inv-1729)",
		() => {
			const run = exhaustive(
				[
					["a", "b"],
					["a", "b"],
					[1, 2],
					[1, 2],
				],
				(first: string, second: string, pidOne: number, pidTwo: number) =>
					withDir((directory) => {
						const registry = fileWorkerRegistry(directory, { identify: running, ownerPid: 111 });
						registry.claim([claimOf(first, pidOne, 111), claimOf(second, pidTwo, 111)]);
						const parsed: unknown = JSON.parse(fileText(directory));
						const workers: unknown =
							typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "workers") : [];
						const ids = Array.isArray(workers)
							? workers.map((w: unknown) =>
									typeof w === "object" && w !== null ? Reflect.get(w, "worker_id") : undefined,
								)
							: [];
						expect(new Set(ids).size).toBe(ids.length);
					}),
			);
			expect(run.cases).toBe(16);
		},
	);

	it.failing(
		"#given a claim with a malformed appPid or windowId #when it is claimed #then later reads still succeed (invariant inv-1731)",
		() => {
			const run = exhaustive(
				[
					[1, 1.5, Number.NaN, 2 ** 53],
					[undefined, 0, -1, 1.5],
				],
				(appPid: number, windowId: number | undefined) =>
					withDir((directory) => {
						const registry = fileWorkerRegistry(directory, { identify: running, ownerPid: 111 });
						const base = claimOf("w", appPid, 111);
						registry.claim([windowId === undefined ? base : { ...base, windowId }]);
						expect(() => registry.find("w")).not.toThrow();
					}),
			);
			expect(run.cases).toBe(16);
		},
	);

	it("#given claims by live owner processes #when claim returns #then find sees every claimed worker (invariant inv-1732)", () => {
		const generator = gen.record({
			owner: gen.pick([111, 222]),
			claims: gen.array(
				gen.record({
					id: gen.pick(["a", "b", "", "é한😀"]),
					appPid: gen.pick([1, 2, 3]),
					ownerPid: gen.pick([111, 222, 333]),
				}),
				{ min: 1, max: 4 },
			),
		});
		const run = forAll(
			generator,
			({ owner, claims }) =>
				withDir((directory) => {
					const registry = fileWorkerRegistry(directory, { identify: known, ownerPid: owner });
					registry.claim(claims.map((c) => claimOf(c.id, c.appPid, c.ownerPid)));
					for (const c of claims) expect(registry.find(c.id)?.worker_id).toBe(c.id);
				}),
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it.failing(
		"#given a worker running in another process #when its owner claims it again #then a second run is still refused (invariant inv-1733)",
		() => {
			const run = exhaustive(
				[
					["w", "é한"],
					[1, 2],
				],
				(workerId: string, appPid: number) =>
					withDir((directory) => {
						const owner = fileWorkerRegistry(directory, { identify: running, ownerPid: 111 });
						const other = fileWorkerRegistry(directory, { identify: running, ownerPid: 222 });
						owner.claim([claimOf(workerId, appPid, 111)]);
						other.beginRun(workerId);
						owner.claim([claimOf(workerId, appPid, 111)]);
						expect(() => owner.beginRun(workerId)).toThrow();
					}),
			);
			expect(run.cases).toBe(4);
		},
	);

	it("#given another process holds a worker #when a batch conflicting with it is claimed #then a ToolFailure is thrown and nothing is written (invariant inv-1735)", () => {
		const run = exhaustive(
			[
				["same-id", "same-app"],
				[true, false],
			],
			(kind: string, conflictFirst: boolean) =>
				withDir((directory) => {
					const first = fileWorkerRegistry(directory, { identify: running, ownerPid: 111 });
					const second = fileWorkerRegistry(directory, { identify: running, ownerPid: 222 });
					first.claim([claimOf("a", 1, 111)]);
					const before = fileText(directory);
					const conflict = kind === "same-id" ? claimOf("a", 9, 222) : claimOf("z", 1, 222);
					const fine = claimOf("c", 5, 222);
					let caught: unknown;
					try {
						second.claim(conflictFirst ? [conflict, fine] : [fine, conflict]);
					} catch (error: unknown) {
						caught = error;
					}
					expect(caught).toBeInstanceOf(ToolFailure);
					expect(fileText(directory)).toBe(before);
					expect(second.find("c")).toBeUndefined();
				}),
		);
		expect(run.cases).toBe(4);
	});
});
