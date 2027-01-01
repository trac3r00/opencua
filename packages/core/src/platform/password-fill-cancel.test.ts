import { describe, expect, it, mock } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

type ExecFileCallback = (error: Error | null) => void;

let finish: ExecFileCallback | undefined;

mock.module("node:child_process", () => ({
	execFile: (_file: string, _args: readonly string[], _options: unknown, callback: ExecFileCallback) => {
		finish = callback;
	},
}));

const { runPasswordHelper } = await import("./password-fill.js");

function requestDirs(): string[] {
	return readdirSync(tmpdir()).filter((name) => name.startsWith("opencua-password-"));
}

async function waitForRequestDir(): Promise<void> {
	const deadline = Date.now() + 1000;
	while (Date.now() < deadline) {
		if (requestDirs().length > 0) return;
		await Bun.sleep(10);
	}
	throw new Error("password helper did not create a request directory");
}

describe("#given a password fill whose helper is still running #when the call is aborted #then the request directory is removed before the helper wait ends", () => {
	it("removes the request directory on abort", async () => {
		const before = new Set(requestDirs());
		const controller = new AbortController();
		const pending = runPasswordHelper(["fill", "42"], "/tmp/opencua-mcp.app", 5_000, controller.signal);
		await waitForRequestDir();
		controller.abort();
		await Bun.sleep(30);
		const leftover = requestDirs().filter((name) => !before.has(name));
		finish?.(null);
		await pending;
		expect(leftover).toEqual([]);
	});
});
