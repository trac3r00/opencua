import { describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";

type ExecFileCallback = (error: Error | null) => void;

let finish: ExecFileCallback | undefined;
let requestDirectory: string | undefined;

mock.module("node:child_process", () => ({
	execFile: (_file: string, args: readonly string[], _options: unknown, callback: ExecFileCallback) => {
		requestDirectory = args.find((arg) => /\/opencua-password-[^/]+$/.test(arg));
		finish = callback;
	},
}));

const { runPasswordHelper } = await import("./password-fill.js");

async function waitForRequestDirectory(): Promise<string> {
	const deadline = Date.now() + 1000;
	while (Date.now() < deadline) {
		if (requestDirectory !== undefined && existsSync(requestDirectory)) return requestDirectory;
		await Bun.sleep(10);
	}
	throw new Error("password helper did not create a request directory");
}

async function waitUntilRemoved(directory: string): Promise<void> {
	const deadline = Date.now() + 1000;
	while (Date.now() < deadline) {
		if (!existsSync(directory)) return;
		await Bun.sleep(10);
	}
	throw new Error("password helper request directory was still present");
}

describe("#given a password fill whose helper is still running #when the call is aborted #then the request directory is removed before the helper wait ends", () => {
	it("removes the request directory on abort", async () => {
		requestDirectory = undefined;
		const controller = new AbortController();
		const pending = runPasswordHelper(["fill", "42"], "/tmp/opencua-mcp.app", 5_000, controller.signal);
		const directory = await waitForRequestDirectory();
		controller.abort();
		await waitUntilRemoved(directory);
		finish?.(null);
		await pending;
		expect(existsSync(directory)).toBe(false);
	});

	it("removes the request directory when the fill times out", async () => {
		requestDirectory = undefined;
		const pending = runPasswordHelper(["fill", "42"], "/tmp/opencua-mcp.app", 40);
		const directory = await waitForRequestDirectory();
		await waitUntilRemoved(directory);
		finish?.(null);
		await pending;
		expect(existsSync(directory)).toBe(false);
	});
});
