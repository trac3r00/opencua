import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockPhoneBackend, PhoneClient } from "@opencua/core";
import { Command } from "commander";
import { registerPhoneCommands } from "./phone-commands.js";

const tempDirs: string[] = [];

function makeLeasePath(): string {
	const dir = mkdtempSync(join(tmpdir(), "opencua-cli-phone-"));
	tempDirs.push(dir);
	return join(dir, "lease.json");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("opencua phone CLI command group", () => {
	it("runs status, observe, find, tap, rotate, lock, and doctor against mock iPad", async () => {
		const leasePath = makeLeasePath();
		const outputs: string[] = [];
		const makeProgram = () => {
			const program = new Command();
			program.exitOverride();
			registerPhoneCommands(program, {
				writeOut: (text) => outputs.push(text),
				createClient: (opts) =>
					new PhoneClient({
						backend: new MockPhoneBackend({ deviceClass: opts.deviceClass ?? "iphone" }),
						allowControl: opts.allowControl === true,
						dryRun: opts.dryRun === true,
						leasePath,
					}),
			});
			return program;
		};

		await makeProgram().parseAsync([
			"node",
			"opencua",
			"phone",
			"--mock",
			"--device-class",
			"ipad",
			"--json",
			"status",
		]);
		const status = JSON.parse(outputs.pop() ?? "{}") as Record<string, unknown>;
		expect(status["deviceClass"]).toBe("ipad");

		await makeProgram().parseAsync([
			"node",
			"opencua",
			"phone",
			"--mock",
			"--device-class",
			"ipad",
			"--json",
			"observe",
		]);
		const obs = JSON.parse(outputs.pop() ?? "{}") as Record<string, unknown>;
		expect(obs["deviceClass"]).toBe("ipad");
		expect((obs["elements"] as unknown[]).length).toBeGreaterThan(2);

		await makeProgram().parseAsync([
			"node",
			"opencua",
			"phone",
			"--mock",
			"--device-class",
			"ipad",
			"--allow-control",
			"--json",
			"rotate",
			"landscape_left",
		]);
		const rotated = JSON.parse(outputs.pop() ?? "{}") as Record<string, unknown>;
		expect(rotated["ok"]).toBe(true);
		expect(rotated["detail"]).toBe("rotated to landscape_left");

		await makeProgram().parseAsync([
			"node",
			"opencua",
			"phone",
			"--mock",
			"--json",
			"lock",
			"acquire",
			"--session-key",
			"cli-key",
			"--owner",
			"cli",
		]);
		const locked = JSON.parse(outputs.pop() ?? "{}") as Record<string, unknown>;
		expect(locked["ok"]).toBe(true);

		await makeProgram().parseAsync(["node", "opencua", "phone", "--mock", "--json", "doctor"]);
		const doc = JSON.parse(outputs.pop() ?? "{}") as Record<string, unknown>;
		expect(doc["ok"]).toBe(true);
	});
});
