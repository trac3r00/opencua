/** Keep an open menu and display awake between calls independently of the visible marks. */
export const DEFAULT_TASK_HOLD_MILLISECONDS = 120_000;
const MIN_TASK_HOLD_MILLISECONDS = 1_000;
const MAX_TASK_HOLD_MILLISECONDS = 3_600_000;

/** Idle fallback for the cursor and border when the client does not explicitly end the task. */
export const DEFAULT_MARK_HOLD_MILLISECONDS = 10_000;

function holdMilliseconds(value: string | undefined, fallback: number): number {
	if (value === undefined || !/^\d+$/.test(value.trim())) return fallback;
	const parsed = Number(value.trim());
	return parsed >= MIN_TASK_HOLD_MILLISECONDS && parsed <= MAX_TASK_HOLD_MILLISECONDS ? parsed : fallback;
}

/** OPENCUA_TASK_HOLD_MS when it is a whole number of milliseconds from 1 s to 1 h, else the default. */
export function taskHoldMilliseconds(value: string | undefined = process.env["OPENCUA_TASK_HOLD_MS"]): number {
	return holdMilliseconds(value, DEFAULT_TASK_HOLD_MILLISECONDS);
}

/** OPENCUA_MARK_HOLD_MS when it is a whole number of milliseconds from 1 s to 1 h, else the default. */
export function markHoldMilliseconds(value: string | undefined = process.env["OPENCUA_MARK_HOLD_MS"]): number {
	return holdMilliseconds(value, DEFAULT_MARK_HOLD_MILLISECONDS);
}
