import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exhaustive } from "@opencua/test-support";
import { hudStarter } from "./activity-feed.js";

const MISSING = "<missing>";
const contents: readonly string[] = [
	MISSING,
	"",
	"abc",
	"0",
	"-5",
	"12abc",
	"1e3",
	" 42\n",
	"99999999999999999999",
	"123",
];

function wellFormedPid(text: string): number | undefined {
	if (!/^\s*[1-9][0-9]*\s*$/.test(text)) return undefined;
	const value = Number(text.trim());
	return Number.isSafeInteger(value) ? value : undefined;
}

function ownReader(text: string): number | undefined {
	const value = Number.parseInt(text, 10);
	return Number.isInteger(value) && value > 0 ? value : undefined;
}

it.failing(
	"#given any pid file content and liveness #when the hud starter runs #then it spawns at most once while alive, exactly once otherwise, records the pid and never throws (invariant inv-385)",
	() => {
		const run = exhaustive<[string, boolean, number | undefined, boolean]>(
			[contents, [true, false], [9, undefined], [true, false]],
			(content, alive, childPid, dirExists) => {
				const root = mkdtempSync(join(tmpdir(), "hud-starter-prop-"));
				try {
					const dir = dirExists ? root : join(root, "absent");
					if (dirExists && content !== MISSING) writeFileSync(join(dir, ".hud.pid"), content);
					let spawns = 0;
					const start = hudStarter("/bin/buddy-hud", {
						env: {},
						isAlive: () => alive,
						spawn: () => {
							spawns += 1;
							return childPid === undefined
								? { unref: () => undefined }
								: { pid: childPid, unref: () => undefined };
						},
					});
					expect(start).toBeDefined();
					let threw = false;
					try {
						start?.(dir);
					} catch {
						threw = true;
					}
					expect(threw).toBe(false);
					const recorded = dirExists && content !== MISSING ? wellFormedPid(content) : undefined;
					if (recorded !== undefined && alive) {
						expect(spawns).toBeLessThanOrEqual(1);
					} else {
						expect(spawns).toBe(1);
					}
					if (spawns === 1 && childPid !== undefined) {
						const pidFile = join(dir, ".hud.pid");
						expect(existsSync(pidFile)).toBe(true);
						expect(ownReader(readFileSync(pidFile, "utf8"))).toBe(childPid);
					}
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			},
		);
		expect(run.cases).toBe(contents.length * 8);
	},
);
