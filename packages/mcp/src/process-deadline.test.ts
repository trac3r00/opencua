import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

const moduleUrl = new URL("./process-deadline.ts", import.meta.url).href;

/** A process that arms the deadline, says so, and then blocks its only JavaScript thread for good. */
function stuckProcess(deadlineMs: number) {
	const script = `
		const { armProcessDeadline } = await import(${JSON.stringify(moduleUrl)});
		armProcessDeadline(${deadlineMs});
		// Written synchronously: a buffered write to the pipe would never flush once the thread blocks.
		require("node:fs").writeSync(1, "armed\\n");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
	`;
	return Bun.spawn([process.execPath, "-e", script], {
		cwd: fileURLToPath(new URL(".", import.meta.url)),
		stdout: "pipe",
		stderr: "pipe",
	});
}

describe("#given a process whose only thread is blocked in a call that never returns #when its deadline passes #then the process ends", () => {
	it("is killed by the deadline although no timer of its own can fire", async () => {
		const child = stuckProcess(2_000);

		const [exitCode, armed] = await Promise.all([child.exited, new Response(child.stdout).text()]);

		expect(armed).toBe("armed\n");
		expect({ exitCode, signal: child.signalCode }).toEqual({ exitCode: 137, signal: "SIGKILL" });
	}, 20_000);
});
