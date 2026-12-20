import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { resolveBuddyAgent } from "./agents.js";
import { buddyDir } from "./assistant.js";

export interface BuddyRoutine {
	readonly id: string;
	readonly name: string;
	readonly agent: string;
	readonly prompt: string;
	readonly schedule: string;
	readonly enabled: boolean;
	readonly scheduler?: "hud";
	readonly createdAt: string;
	readonly lastRunAt?: string;
}

const ROUTINES_FILE = "routines.json";

export function buddyRoutinesPath(stateDir: string): string {
	return join(buddyDir(stateDir), ROUTINES_FILE);
}

function readRoutines(stateDir: string): BuddyRoutine[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddyRoutinesPath(stateDir), "utf8"));
		return Array.isArray(parsed) ? (parsed as BuddyRoutine[]) : [];
	} catch {
		return [];
	}
}

function writeRoutines(stateDir: string, routines: readonly BuddyRoutine[]): void {
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddyRoutinesPath(stateDir), `${JSON.stringify(routines, null, "\t")}\n`);
}

const CRON_BOUNDS: readonly (readonly [number, number])[] = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 7],
];

function parseCronToken(token: string, min: number, max: number): Set<number> | null {
	const values = new Set<number>();
	for (const part of token.split(",")) {
		const [rangePart, stepPart, extra] = part.split("/");
		if (rangePart === undefined || extra !== undefined) return null;
		const step = stepPart === undefined ? 1 : Number(stepPart);
		if (!Number.isInteger(step) || step <= 0) return null;
		let start: number;
		let end: number;
		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (rangePart.includes("-")) {
			const [a, b, rest] = rangePart.split("-");
			if (a === undefined || b === undefined || rest !== undefined) return null;
			start = Number(a);
			end = Number(b);
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) return null;
		} else {
			start = Number(rangePart);
			end = start;
			if (!Number.isInteger(start) || start < min || start > max) return null;
		}
		for (let v = start; v <= end; v += step) {
			values.add(max === 7 && v === 7 ? 0 : v);
		}
	}
	return values.size > 0 ? values : null;
}

export function validateCronSchedule(schedule: string): readonly Set<number>[] {
	const fields = schedule.trim().split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(`invalid cron schedule "${schedule}"; expected 5 fields (min hour dom month dow)`);
	}
	const parsed: Set<number>[] = [];
	for (let i = 0; i < 5; i += 1) {
		const [min, max] = CRON_BOUNDS[i] ?? [0, 59];
		const field = fields[i] ?? "";
		const set = parseCronToken(field, min, max);
		if (set === null) {
			throw new Error(`invalid cron field "${field}" in schedule "${schedule}"`);
		}
		parsed.push(set);
	}
	return parsed;
}

export function isRoutineDue(routine: BuddyRoutine, now: Date = new Date()): boolean {
	if (!routine.enabled) return false;
	const [minutes, hours, doms, months, dows] = validateCronSchedule(routine.schedule);
	if (
		!minutes?.has(now.getMinutes()) ||
		!hours?.has(now.getHours()) ||
		!doms?.has(now.getDate()) ||
		!months?.has(now.getMonth() + 1) ||
		!dows?.has(now.getDay())
	) {
		return false;
	}
	if (routine.lastRunAt !== undefined) {
		const last = new Date(routine.lastRunAt);
		if (
			last.getFullYear() === now.getFullYear() &&
			last.getMonth() === now.getMonth() &&
			last.getDate() === now.getDate() &&
			last.getHours() === now.getHours() &&
			last.getMinutes() === now.getMinutes()
		) {
			return false;
		}
	}
	return true;
}

export function dueBuddyRoutines(stateDir: string, now: Date = new Date()): readonly BuddyRoutine[] {
	return readRoutines(stateDir).filter((routine) => {
		if (routine.scheduler === "hud") return false;
		try {
			return isRoutineDue(routine, now);
		} catch {
			return false;
		}
	});
}

export function listBuddyRoutines(stateDir: string): readonly BuddyRoutine[] {
	return readRoutines(stateDir);
}

export function addBuddyRoutine(
	stateDir: string,
	input: {
		readonly name: string;
		readonly agent: string;
		readonly prompt: string;
		readonly schedule: string;
		readonly now?: () => Date;
	},
): BuddyRoutine {
	const name = input.name.trim();
	const prompt = input.prompt.trim();
	const schedule = input.schedule.trim();
	if (name.length === 0) throw new Error("routine name must not be empty");
	if (prompt.length === 0) throw new Error("routine prompt must not be empty");
	validateCronSchedule(schedule);
	const spec = resolveBuddyAgent(input.agent);
	if (spec === undefined) throw new Error(`unknown buddy agent "${input.agent}"`);
	const routines = readRoutines(stateDir);
	if (routines.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
		throw new Error(`routine "${name}" already exists`);
	}
	const routine: BuddyRoutine = {
		id: `rtn_${randomUUID().slice(0, 8)}`,
		name,
		agent: spec.id,
		prompt,
		schedule,
		enabled: true,
		createdAt: (input.now?.() ?? new Date()).toISOString(),
	};
	routines.push(routine);
	writeRoutines(stateDir, routines);
	return routine;
}

export function findBuddyRoutine(stateDir: string, idOrName: string): BuddyRoutine | undefined {
	const key = idOrName.trim().toLowerCase();
	return readRoutines(stateDir).find((r) => r.id.toLowerCase() === key || r.name.toLowerCase() === key);
}

export function setBuddyRoutineEnabled(stateDir: string, idOrName: string, enabled: boolean): BuddyRoutine | undefined {
	const routines = readRoutines(stateDir);
	const key = idOrName.trim().toLowerCase();
	const index = routines.findIndex((r) => r.id.toLowerCase() === key || r.name.toLowerCase() === key);
	if (index === -1) return undefined;
	const existing = routines[index];
	if (existing === undefined) return undefined;
	const updated: BuddyRoutine = { ...existing, enabled };
	routines[index] = updated;
	writeRoutines(stateDir, routines);
	return updated;
}

export function recordBuddyRoutineRun(
	stateDir: string,
	idOrName: string,
	now: () => Date = () => new Date(),
): BuddyRoutine | undefined {
	const routines = readRoutines(stateDir);
	const key = idOrName.trim().toLowerCase();
	const index = routines.findIndex((r) => r.id.toLowerCase() === key || r.name.toLowerCase() === key);
	if (index === -1) return undefined;
	const existing = routines[index];
	if (existing === undefined) return undefined;
	const updated: BuddyRoutine = { ...existing, lastRunAt: now().toISOString() };
	routines[index] = updated;
	writeRoutines(stateDir, routines);
	return updated;
}

export function removeBuddyRoutine(stateDir: string, idOrName: string): boolean {
	const routines = readRoutines(stateDir);
	const key = idOrName.trim().toLowerCase();
	const filtered = routines.filter((r) => r.id.toLowerCase() !== key && r.name.toLowerCase() !== key);
	if (filtered.length === routines.length) return false;
	writeRoutines(stateDir, filtered);
	return true;
}
