import { setTimeout as delay } from "node:timers/promises";
import { PhoneSelectorError } from "./selector.js";
import type { PhoneActionRequest, PhoneActionResult, PhoneAxScreen, PhoneTextVisibility } from "./types.js";

export function validateExpectation({ expectText, expectTimeoutMs }: PhoneActionRequest): void {
	if (expectText !== undefined && (typeof expectText !== "string" || !expectText.trim())) {
		throw new PhoneSelectorError("INVALID_ARGUMENT", "expectText must contain visible text");
	}
	if (
		expectTimeoutMs !== undefined &&
		(expectText === undefined ||
			!Number.isInteger(expectTimeoutMs) ||
			expectTimeoutMs < 0 ||
			expectTimeoutMs > 30_000)
	) {
		throw new PhoneSelectorError("INVALID_ARGUMENT", "expectTimeoutMs requires expectText and 0 to 30000 ms");
	}
}

function visibility(screen: PhoneAxScreen | undefined, text: string): PhoneTextVisibility {
	if (!screen?.elements.length) return "screen_unreadable";
	if (![screen.widthPt, screen.heightPt].every(Number.isFinite)) return "screen_unreadable";
	let missing: PhoneTextVisibility = "not_visible";
	for (const { label, value, frame } of screen.elements) {
		if (!label?.normalize().includes(text) && !value?.normalize().includes(text)) continue;
		if (![frame.x, frame.y, frame.width, frame.height].every(Number.isFinite)) {
			missing = "screen_unreadable";
			continue;
		}
		if (frame.width <= 0 || frame.height <= 0 || frame.x >= screen.widthPt || frame.y >= screen.heightPt) continue;
		if (frame.x + frame.width <= 0 || frame.y + frame.height <= 0) continue;
		return "visible";
	}
	return missing;
}

export async function verifyText(
	request: PhoneActionRequest,
	initial: PhoneAxScreen | undefined,
	read: () => Promise<PhoneAxScreen>,
): Promise<{
	readonly result: Pick<PhoneActionResult, "ok" | "outcome" | "expectation">;
	/** A read had not settled at the deadline; another read now could wait on the same unresponsive device. */
	readonly readPending: boolean;
}> {
	if (request.expectText === undefined) return { result: { ok: true, outcome: "sent" }, readPending: false };
	const text = request.expectText.trim().normalize();
	const before = visibility(initial, text);
	const deadline = performance.now() + (request.expectTimeoutMs ?? 3000);
	let after: PhoneTextVisibility = "screen_unreadable";
	for (;;) {
		const timer = new AbortController();
		let screen: PhoneAxScreen | undefined;
		try {
			screen = await Promise.race([
				read(),
				delay(Math.max(0, deadline - performance.now()), undefined, { signal: timer.signal }),
			]);
		} catch (error: unknown) {
			if (!(error instanceof Error)) throw error;
			return {
				result: { ok: false, outcome: "sent", expectation: { before, after: "screen_unreadable" } },
				readPending: false,
			};
		} finally {
			timer.abort();
		}
		if (screen === undefined) {
			return { result: { ok: false, outcome: "sent", expectation: { before, after } }, readPending: true };
		}
		after = visibility(screen, text);
		const remaining = deadline - performance.now();
		if (after !== "not_visible" || remaining <= 0) {
			const ok = after === "visible";
			const outcome = ok && before === "not_visible" ? "verified" : "sent";
			return { result: { ok, outcome, expectation: { before, after } }, readPending: false };
		}
		await delay(Math.min(150, remaining));
	}
}
