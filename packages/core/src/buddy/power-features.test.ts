import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendBuddyHistory,
	buddyHistoryPath,
	createBuddyJob,
	getBuddyJob,
	listBuddyJobs,
	readBuddyHistory,
	stopBuddyJob,
	updateBuddyJob,
} from "./jobs.js";
import {
	MAX_ACTIVE_BUDDY_SKILLS,
	addBuddySkill,
	addDictionaryWord,
	composeBuddySystemContext,
	listBuddySkills,
	listDictionaryWords,
	removeBuddySkill,
	removeDictionaryWord,
	setBuddySkillActive,
} from "./knowledge.js";
import {
	addBuddyRoutine,
	dueBuddyRoutines,
	findBuddyRoutine,
	isRoutineDue,
	listBuddyRoutines,
	recordBuddyRoutineRun,
	removeBuddyRoutine,
	setBuddyRoutineEnabled,
	validateCronSchedule,
} from "./routines.js";

let stateDir = "";
afterEach(() => {
	if (stateDir !== "") rmSync(stateDir, { recursive: true, force: true });
	stateDir = "";
});

function freshDir(): string {
	stateDir = mkdtempSync(join(tmpdir(), "buddy-power-"));
	return stateDir;
}

describe("Buddy jobs & history #given a state folder", () => {
	it("#when jobs are created, updated, and stopped #then state persists in jobs.json", () => {
		const dir = freshDir();
		const job = createBuddyJob(dir, { agent: "openclaw", prompt: "summarize inbox" });
		expect(job.status).toBe("queued");
		expect(getBuddyJob(dir, job.id)?.prompt).toBe("summarize inbox");

		const running = updateBuddyJob(dir, job.id, { status: "running", pid: 12345 });
		expect(running?.status).toBe("running");
		expect(running?.pid).toBe(12345);

		const stopped = stopBuddyJob(dir, job.id);
		expect(stopped?.status).toBe("stopped");
		expect(listBuddyJobs(dir)).toHaveLength(1);
	});

	it("#when history entries are appended #then readBuddyHistory returns newest first", () => {
		const dir = freshDir();
		appendBuddyHistory(dir, { agent: "claude", prompt: "first", reply: "one" });
		appendBuddyHistory(dir, { agent: "openclaw", prompt: "second", reply: "two" });
		const items = readBuddyHistory(dir, 10);
		expect(items.map((e) => e.prompt)).toEqual(["second", "first"]);
	});

	it("counts only valid entries across long UTF-8 lines and a final line without LF", () => {
		const dir = freshDir();
		expect(readBuddyHistory(dir)).toEqual([]);
		const first = appendBuddyHistory(dir, { agent: "test", prompt: "first" });
		const long = appendBuddyHistory(dir, { agent: "test", prompt: "가🌲".repeat(40000) });
		const last = { ...first, id: "last", prompt: "last" };
		appendFileSync(buddyHistoryPath(dir), `malformed\r\n \n${JSON.stringify(last)}`);
		expect(readBuddyHistory(dir, 2)).toEqual([last, long]);
		expect(readBuddyHistory(dir, 0)).toEqual([last]);
		expect(readBuddyHistory(dir, Number.POSITIVE_INFINITY)).toEqual([last, long, first]);
	});
});

describe("Buddy routines #given a state folder", () => {
	it("#when routines are added, toggled, recorded, and removed #then routines.json stays consistent", () => {
		const dir = freshDir();
		const r = addBuddyRoutine(dir, {
			name: "Morning Brief",
			agent: "openclaw",
			prompt: "summarize today",
			schedule: "0 9 * * *",
		});
		expect(findBuddyRoutine(dir, "morning brief")?.id).toBe(r.id);
		expect(() => validateCronSchedule("whenever, maybe")).toThrow(/invalid cron schedule/);
		const nineAm = new Date(2026, 11, 10, 9, 0, 0);
		expect(isRoutineDue(r, nineAm)).toBe(true);
		expect(dueBuddyRoutines(dir, nineAm)).toHaveLength(1);
		expect(setBuddyRoutineEnabled(dir, r.id, false)?.enabled).toBe(false);
		expect(dueBuddyRoutines(dir, nineAm)).toHaveLength(0);
		expect(recordBuddyRoutineRun(dir, r.id, () => nineAm)?.lastRunAt).toBeDefined();
		expect(listBuddyRoutines(dir)).toHaveLength(1);
		expect(removeBuddyRoutine(dir, r.id)).toBe(true);
		expect(listBuddyRoutines(dir)).toHaveLength(0);
	});
});

describe("Buddy dictionary & 3-slot skills #given a state folder", () => {
	it("#when words and skills are managed #then max active slots and composed context are enforced", () => {
		const dir = freshDir();
		addDictionaryWord(dir, "OpenClaw");
		addDictionaryWord(dir, "openclaw");
		expect(listDictionaryWords(dir)).toEqual(["OpenClaw"]);

		addBuddySkill(dir, "Meeting Notes", "Format action items with owners");
		addBuddySkill(dir, "PR Reviewer", "Check edge cases first");
		addBuddySkill(dir, "Korean Polisher", "Keep prose natural");
		expect(listBuddySkills(dir).filter((s) => s.active)).toHaveLength(MAX_ACTIVE_BUDDY_SKILLS);
		expect(() => addBuddySkill(dir, "Fourth Skill", "Overflow", { active: true })).toThrow(/3 active skill slots/);

		const ctx = composeBuddySystemContext(dir);
		expect(ctx).toContain("Meeting Notes");
		expect(ctx).toContain("OpenClaw");

		expect(setBuddySkillActive(dir, "PR Reviewer", false)?.active).toBe(false);
		expect(removeBuddySkill(dir, "PR Reviewer")).toBe(true);
		expect(removeDictionaryWord(dir, "OpenClaw")).toBe(true);
		expect(listDictionaryWords(dir)).toEqual([]);
	});
});
