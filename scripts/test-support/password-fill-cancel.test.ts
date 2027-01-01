import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot } from "./ts-sources.js";

const FIX =
	"A password fill must stop the helper when the call is aborted or times out. packages/core/src/platform/password-fill.ts removed the request directory only after execFile returned, so the helper kept the directory and could continue. packages/core/native/password-fill.m waited after the confirm press without calling requested(). Remove the request directory on abort and timeout, and recheck requested() while waiting for the prompt to close.";

describe("#given a password fill #when the call is aborted or times out #then the helper is told to stop", () => {
	it("removes the request directory before the helper wait ends and rechecks the stop while confirming", () => {
		const root = repositoryRoot();
		const fill = readFileSync(join(root, "packages/core/src/platform/password-fill.ts"), "utf8");
		const native = readFileSync(join(root, "packages/core/native/password-fill.m"), "utf8");
		const problems: string[] = [];
		const abortAt = fill.indexOf('signal?.addEventListener("abort"');
		const alreadyAbortedAt = fill.indexOf("if (signal?.aborted) stopHelper();");
		const timerAt = fill.indexOf("setTimeout(stopHelper, stopAfter)");
		const waitAt = fill.indexOf("execFile(run.command");
		if (
			abortAt < 0 ||
			alreadyAbortedAt < 0 ||
			timerAt < 0 ||
			waitAt < 0 ||
			abortAt > waitAt ||
			alreadyAbortedAt > waitAt ||
			timerAt > waitAt ||
			!fill.includes('timeout ?? (args[0] === "fill" ? FILL_TIMEOUT_MILLISECONDS : undefined)')
		) {
			problems.push("password fill removes the request directory only after the helper wait ends");
		}
		const confirm = native.indexOf("kAXPressAction");
		const loop = native.indexOf("for (int check = 0; check < 20; check++)", confirm);
		const recheck = native.indexOf('if (!requested()) return refuse(@"cancelled");', loop);
		const sleep = native.indexOf("usleep(100000);", loop);
		if (confirm < 0 || loop < 0 || recheck < 0 || sleep < 0 || recheck > sleep) {
			problems.push("password helper does not recheck requested() after the confirm press");
		}
		expect(problems, FIX).toEqual([]);
	});
});
