// Host boundaries only. The MCP SDK, validators, handlers and response pipeline are the real ones.
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

const core = { ...(await import("@opencua/core")) };
const listen = async (pid) => {
	assert.equal(pid, 1234);
	return { pid, peak: 0.25 };
};
mock.module("@opencua/core", () => ({
	...core,
	listenToSurface: listen,
	readUserPresence: () => ({ present: false, away: "idle", thresholdSeconds: 300 }),
}));
assert.equal((await import("@opencua/core")).listenToSurface, listen);

const { createHarness } = await import("../../packages/mcp/src/protocol-client-harness.ts");
const { FakeGuardedComputer } = await import("../../packages/mcp/src/protocol-test-harness.ts");

export async function connect(toolset, replies, dir, rows) {
	const computer = new FakeGuardedComputer();
	computer.delivery = "background";
	computer.syntheticRowCount = rows;
	computer.selectionVerified = true;
	computer.stateExtras = { windowId: 71 };
	const frame = { x: 0, y: 0, width: 1000, height: 800 };
	const host = Object.assign(computer, {
		pinch: async ({ scale }) => computer.effects.push({ kind: "pinch", scale }),
		setWindowFrame: async (_pid, _id, requested) => {
			computer.effects.push({ kind: "frame", requested });
			return { requested, applied: requested, verified: true, attempts: 1 };
		},
		readClipboard: () => ({ text: "local", types: ["public.utf8-plain-text"] }),
		windowRecorder: { list: () => [] },
	});
	const windows = async () => [{ id: 71, ownerPid: 1234, ownerName: "Finder", title: "Bench", bounds: frame }];
	const launcher = { background: true, launch: async () => assert.fail("Finder is already running") };
	const phoneClient = new core.PhoneClient({
		backend: new core.MockPhoneBackend({ deviceClass: "ipad" }),
		leasePath: join(dir, "phone-lease.json"),
	});
	const serverOptions = {
		toolset,
		replies,
		phoneClient,
		displayProbe: () => [{ id: 1, isMain: true, ...frame, scaleFactor: 2, activeSpaceId: 6 }],
		virtualSpaceSource: { list: () => [] },
		osascriptRunner: async (source) => {
			assert.equal(source, "return 42");
			return { exitCode: 0, stdout: "42\n", stderr: "", timedOut: false };
		},
	};
	const analysis = {
		elements: [
			{
				label: "Back",
				role: "button",
				interaction: "click",
				confidence: 0.9,
				frame: { x: 2, y: 2, width: 10, height: 10 },
			},
		],
		coverage: { top: true, middle: true, bottom: true },
		truncated: false,
	};
	return createHarness(host, windows, launcher, {
		serverOptions,
		capabilities: { elicitation: {}, sampling: {} },
		onElicit: () => ({ action: "accept", content: { choice: "Save" } }),
		onSample: () => ({
			role: "assistant",
			content: { type: "text", text: JSON.stringify(analysis) },
			model: "fixture",
		}),
	});
}
