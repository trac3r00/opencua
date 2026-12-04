import { afterAll, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAllAsync, gen } from "@opencua/test-support";
import { Command } from "commander";
import type { Layout } from "./layout.js";

const home = mkdtempSync(join(tmpdir(), "opencua-uninstall-prop-"));
const realFs = await import("node:fs");
const realLayout = await import("./layout.js");
const realUninstall = await import("./uninstall.js");

const state = { answer: "n", executed: 0, gathered: 0 };

mock.module("node:fs", () => ({
	...realFs,
	openSync: (path: string, flags: string) => {
		if (path === "/dev/tty") {
			throw new Error("no terminal in tests");
		}
		return realFs.openSync(path, flags);
	},
}));
mock.module("node:readline/promises", () => ({
	createInterface: () => ({
		question: async () => state.answer,
		close: () => undefined,
	}),
}));
const fakeLayout = {
	home,
	checkout: join(home, "checkout"),
	configPath: join(home, "config.json"),
} as unknown as Layout;
mock.module("./layout.js", () => ({
	...realLayout,
	resolveLayout: () => fakeLayout,
}));
mock.module("./uninstall.js", () => ({
	...realUninstall,
	gatherUninstallFacts: () => {
		state.gathered += 1;
		return {};
	},
	planUninstall: () => ({ removeCheckout: true }),
	formatPlan: () => "plan",
	executeUninstall: async () => {
		state.executed += 1;
		return { backups: [], failures: [] };
	},
}));

const { registerLifecycleCommands } = await import("./lifecycle-commands.js");

const stdinTty = process.stdin.isTTY;
const stdoutTty = process.stdout.isTTY;

function setTty(value: boolean): void {
	Object.defineProperty(process.stdin, "isTTY", { value, configurable: true, writable: true });
	Object.defineProperty(process.stdout, "isTTY", { value, configurable: true, writable: true });
}

afterAll(() => {
	Object.defineProperty(process.stdin, "isTTY", { value: stdinTty, configurable: true, writable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: stdoutTty, configurable: true, writable: true });
	process.exitCode = 0;
	rmSync(home, { recursive: true, force: true });
});

const flagValues: readonly (boolean | undefined)[] = [true, undefined];
const combos: {
	yes: boolean | undefined;
	dryRun: boolean | undefined;
	purge: boolean | undefined;
	interactive: boolean;
	confirmed: boolean;
}[] = [];
for (const yes of flagValues) {
	for (const dryRun of flagValues) {
		for (const purge of flagValues) {
			for (const interactive of [true, false]) {
				for (const confirmed of [true, false]) {
					combos.push({ yes, dryRun, purge, interactive, confirmed });
				}
			}
		}
	}
}

describe("uninstall consent", () => {
	it("#given uninstall flags terminal and answer #when opencua uninstall runs #then it executes only with consent and no dry run and returns the documented code (invariant inv-181)", async () => {
		const run = await forAllAsync(
			gen.pick(combos),
			async (combo) => {
				state.executed = 0;
				state.answer = combo.confirmed ? "y" : "n";
				setTty(combo.interactive);
				process.exitCode = 0;
				const program = new Command();
				registerLifecycleCommands(program, { isJsonOutput: () => false });
				const argv = ["node", "opencua", "uninstall"];
				if (combo.yes === true) argv.push("--yes");
				if (combo.dryRun === true) argv.push("--dry-run");
				if (combo.purge === true) argv.push("--purge");
				await program.parseAsync(argv);
				const consent = combo.yes === true || (combo.interactive && combo.confirmed);
				const shouldRun = combo.dryRun !== true && consent;
				expect(state.executed).toBe(shouldRun ? 1 : 0);
				const expectedCode = combo.dryRun === true ? 0 : shouldRun ? 0 : 1;
				expect(process.exitCode ?? 0).toBe(expectedCode);
			},
			{ cases: 120 },
		);
		expect(run.cases).toBe(120);
	});
});
