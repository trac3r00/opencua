/**
 * How long one accessibility message may wait for its app to answer.
 *
 * Without a bound, an app that is busy — loading a page, sitting on a modal sheet, or simply not
 * scheduled — leaves the AX call blocked with no reply. That is the wedge: the observation never
 * returns, and everything queued behind it times out too. Two seconds is generous for a round trip
 * that normally takes microseconds, and finite.
 */
export const DEFAULT_AX_MESSAGING_TIMEOUT_SECONDS = 2;

/** The AX error an app returns when it did not answer inside the messaging timeout. */
export const AX_ERROR_CANNOT_COMPLETE = -25204;

/** True for the error an AX call throws when its app did not answer inside the messaging timeout. */
export function isAxMessagingTimeout(error: unknown): boolean {
	return error instanceof Error && error.message.includes(`AXError ${AX_ERROR_CANNOT_COMPLETE}`);
}

/**
 * AX errors an action can answer with although the app carried it out (the Open panel's AXOpen answered -25205,
 * its AXConfirm -25206): only the outcome tells, so the caller reads back. The code, or undefined for any other error.
 */
const AX_ERRORS_AFTER_ACTING: readonly number[] = [-25205, -25206];

export function axErrorAfterActing(error: unknown): number | undefined {
	if (!(error instanceof Error)) {
		return undefined;
	}
	return AX_ERRORS_AFTER_ACTING.find((code) => error.message.includes(`AXError ${code}`));
}

export function resolveAxMessagingTimeoutSeconds(environment: NodeJS.ProcessEnv = process.env): number {
	const raw = environment["OPENCUA_AX_TIMEOUT_SECONDS"];
	if (raw === undefined || raw.trim() === "") {
		return DEFAULT_AX_MESSAGING_TIMEOUT_SECONDS;
	}
	const parsed = Number.parseFloat(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_AX_MESSAGING_TIMEOUT_SECONDS;
}
