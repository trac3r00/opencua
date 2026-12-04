import { afterAll, expect, it, mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAllAsync, gen } from "@opencua/test-support";

const root = mkdtempSync(join(tmpdir(), "opencua-input-lock-prop-"));
const defaultDir = join(root, "default-state");

mock.module("./stop-switch.js", () => ({
	resolveStateDir: () => defaultDir,
}));

const { InputLock } = await import("./input-lock.js");

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

let counter = 0;

function freshDir(create: boolean): string {
	counter += 1;
	const dir = join(root, `case-${counter}`);
	if (create) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

it.failing(
	"#given a custom stateDir that does not exist yet #when acquire runs #then the lock record is written to this.path (invariant inv-490)",
	async () => {
		const run = await forAllAsync(
			gen.string({ chars: "abc_-é한XYZ019", min: 1, max: 8 }),
			async (name) => {
				const dir = join(freshDir(false), name);
				const lock = new InputLock(dir);
				const taken = await lock.acquire(0);
				const written = taken && existsSync(lock.path);
				lock.release();
				expect(written).toBe(true);
			},
			{ cases: 30 },
		);
		expect(run.cases).toBe(30);
	},
);

type Outcome = { readonly done: true; readonly result: boolean } | { readonly done: false };

it.failing(
	"#given a live foreign holder #when acquire runs with any numeric budget #then it returns false within roughly the budget (invariant inv-494)",
	async () => {
		const run = await forAllAsync(
			gen.pick([Number.NaN, -1, 0, 1, 3, Number.NEGATIVE_INFINITY]),
			async (budget) => {
				const dir = freshDir(true);
				const lock = new InputLock(dir);
				writeFileSync(lock.path, `${JSON.stringify({ pid: 1, startedAt: new Date().toISOString() })}\n`);
				const pending = lock.acquire(budget);
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timeout = new Promise<Outcome>((resolvePromise) => {
					timer = setTimeout(() => resolvePromise({ done: false }), 20);
				});
				const outcome = await Promise.race([pending.then((result): Outcome => ({ done: true, result })), timeout]);
				if (timer !== undefined) clearTimeout(timer);
				rmSync(lock.path, { force: true });
				const finalResult = await pending;
				if (finalResult) lock.release();
				expect(outcome).toEqual({ done: true, result: false });
			},
			{ cases: 30 },
		);
		expect(run.cases).toBe(30);
	},
);
