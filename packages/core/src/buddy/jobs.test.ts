import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildBuddyDispatch } from "./agents.js";
import { beginBuddyJob, createBuddyJob, finishBuddyJob, getBuddyJob, stopBuddyJob } from "./jobs.js";

it("keeps a stopped attempt reserved until it exits and discards old results after resume", () => {
	const dir = mkdtempSync(join(process.cwd(), ".buddy-jobs-test-"));
	try {
		const { id } = createBuddyJob(dir, { agent: "claude", prompt: "independent task" });
		const first = beginBuddyJob(dir, id, { mode: "run" });
		if (first === undefined) throw new Error("job not found");
		stopBuddyJob(dir, id);
		expect(() => beginBuddyJob(dir, id, { mode: "resume" })).toThrow(/active attempt/);
		expect(finishBuddyJob(dir, first, { output: "stale" })).toMatchObject({ status: "stopped" });
		expect(getBuddyJob(dir, id)?.output).toBeUndefined();

		const retry = beginBuddyJob(dir, id, { mode: "resume" });
		if (retry === undefined) throw new Error("job not found");
		expect(finishBuddyJob(dir, first, { error: "late failure" })).toBeUndefined();
		expect(finishBuddyJob(dir, retry, { output: "current" })).toMatchObject({
			id,
			status: "done",
			output: "current",
		});
		expect(getBuddyJob(dir, id)?.attempt).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("does not auto-select a bot whose activity cannot be contained by a managed worker", () => {
	const onlyBot = (name: string): string | null => (name === "bop" ? "/bin/bop" : null);
	expect(() => buildBuddyDispatch("auto", "one job", { findBinary: onlyBot })).toThrow(/no installed background/);
	expect(() => buildBuddyDispatch("bop", "one job", { findBinary: onlyBot, background: true })).toThrow(
		/does not support managed background/,
	);
});
