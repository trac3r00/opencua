/**
 * How long what a task attaches to the app it works in (the app told it is active, the drawn cursor and the window's
 * border, the Mac kept from idle sleep) stays attached without another call. An agent thinks for seconds between
 * calls, so a hold shorter than that detaches and re-attaches everything at every step: the border and cursor
 * blink out and back, and each re-activation spends a click. The task's end (apple.cleanUp, the client leaving)
 * releases it at once; this is only the bound for a task that never says it ended.
 */
export const DEFAULT_TASK_HOLD_MILLISECONDS = 120_000;
const MIN_TASK_HOLD_MILLISECONDS = 1_000;
const MAX_TASK_HOLD_MILLISECONDS = 3_600_000;

/** OPENCUA_TASK_HOLD_MS when it is a whole number of milliseconds from 1 s to 1 h, else the default. */
export function taskHoldMilliseconds(value: string | undefined = process.env["OPENCUA_TASK_HOLD_MS"]): number {
	if (value === undefined || !/^\d+$/.test(value.trim())) return DEFAULT_TASK_HOLD_MILLISECONDS;
	const parsed = Number(value.trim());
	return parsed >= MIN_TASK_HOLD_MILLISECONDS && parsed <= MAX_TASK_HOLD_MILLISECONDS
		? parsed
		: DEFAULT_TASK_HOLD_MILLISECONDS;
}
