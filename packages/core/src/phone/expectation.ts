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
	for (const { label, value, frame } of screen.elements) {
		if (frame.width <= 0 || frame.height <= 0 || frame.x >= screen.widthPt || frame.y >= screen.heightPt) continue;
		if (frame.x + frame.width <= 0 || frame.y + frame.height <= 0) continue;
		if (label?.normalize().includes(text) || value?.normalize().includes(text)) return "visible";
	}
	return "not_visible";
}

export async function verifyText(
	request: PhoneActionRequest,
	initial: PhoneAxScreen | undefined,
	read: () => Promise<PhoneAxScreen>,
): Promise<Pick<PhoneActionResult, "ok" | "outcome" | "expectation">> {
	if (request.expectText === undefined) return { ok: true, outcome: "sent" };
	const text = request.expectText.trim().normalize();
	const before = visibility(initial, text);
	const deadline = performance.now() + (request.expectTimeoutMs ?? 3000);
	for (;;) {
		let after: PhoneTextVisibility;
		try {
			after = visibility(await read(), text);
		} catch (error: unknown) {
			if (!(error instanceof Error)) throw error;
			return { ok: false, outcome: "sent", expectation: { before, after: "screen_unreadable" } };
		}
		const remaining = deadline - performance.now();
		if (after !== "not_visible" || remaining <= 0) {
			const ok = after === "visible";
			return { ok, outcome: ok && before === "not_visible" ? "verified" : "sent", expectation: { before, after } };
		}
		await delay(Math.min(150, remaining));
	}
}
