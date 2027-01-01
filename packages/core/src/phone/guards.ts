/* Adapted from minpeter/agent-iphone v0.2.0 agent-iphone-vision/src/guards.rs & agent-iphone-mcp/src/server.rs (MIT License). */

import type { PhoneAxScreen, PhoneGuardAlerts } from "./types.js";

const CALL_BUNDLE_HINTS = ["com.apple.inCallService", "com.apple.incallservice", "com.apple.mobilephone"];
const CALL_LABEL_HINTS = ["incoming call", "accept", "decline", "수신 전화", "응답", "거절"];
const AUTH_LABEL_HINTS = ["face id", "touch id", "enter passcode", "apple pay", "double click to pay", "암호 입력"];
const BANNER_ID_HINTS = ["notification-short-look", "notificationbanner", "ncnotification"];

export class PhoneGuardError extends Error {
	readonly code: "STALE_OBSERVATION" | "INCOMING_CALL_ACTIVE" | "PUSH_BANNER_BLOCKING";
	readonly details: Readonly<Record<string, unknown>> | undefined;

	constructor(
		code: "STALE_OBSERVATION" | "INCOMING_CALL_ACTIVE" | "PUSH_BANNER_BLOCKING",
		message: string,
		details?: Readonly<Record<string, unknown>>,
	) {
		super(message);
		this.name = "PhoneGuardError";
		this.code = code;
		this.details = details;
	}
}

export function evaluatePhoneGuards(screen: PhoneAxScreen | undefined): PhoneGuardAlerts {
	if (screen === undefined) {
		return {
			incomingCall: false,
			pushBanner: false,
			authPrompt: false,
			lockScreen: false,
			details: [],
		};
	}

	const details: string[] = [];
	const bundleLower = (screen.bundleId ?? "").toLowerCase();
	const appLower = (screen.appName ?? "").toLowerCase();
	let incomingCall = CALL_BUNDLE_HINTS.some((hint) => bundleLower.includes(hint.toLowerCase()));
	let pushBanner = false;
	let authPrompt = false;
	let lockScreen =
		bundleLower.includes("coversheet") || appLower.includes("lock screen") || appLower.includes("coversheet");

	let callAnswerCount = 0;
	for (const el of screen.elements) {
		const id = (el.identifier ?? "").toLowerCase();
		const label = (el.label ?? "").normalize("NFC").toLowerCase();

		if (CALL_LABEL_HINTS.some((hint) => label.includes(hint))) {
			callAnswerCount += 1;
		}
		if (
			BANNER_ID_HINTS.some((hint) => id.includes(hint)) ||
			(el.frame.y >= 0 &&
				el.frame.y < screen.heightPt * 0.22 &&
				el.frame.width > screen.widthPt * 0.6 &&
				(el.role === "banner" || id.includes("banner")))
		) {
			pushBanner = true;
		}
		if (AUTH_LABEL_HINTS.some((hint) => label.includes(hint))) {
			authPrompt = true;
		}
		if (id.includes("coversheet") || id.includes("passcode-entry") || label.includes("swipe up to unlock")) {
			lockScreen = true;
		}
	}

	if (callAnswerCount >= 2) {
		incomingCall = true;
	}

	if (incomingCall) details.push("Incoming call detected; mutating actions should wait or hand off to human.");
	if (pushBanner) details.push("Top push notification banner detected in upper 22% of screen.");
	if (authPrompt) details.push("Authentication / Face ID / passcode prompt detected.");
	if (lockScreen) details.push("Lock screen / CoverSheet detected.");

	return { incomingCall, pushBanner, authPrompt, lockScreen, details };
}

export function assertFreshObservation(
	expectedObservationId: string | undefined,
	latestObservationId: string | undefined,
): void {
	if (expectedObservationId === undefined) return;
	if (latestObservationId === undefined || expectedObservationId !== latestObservationId) {
		throw new PhoneGuardError(
			"STALE_OBSERVATION",
			`Stale observation_id "${expectedObservationId}" (latest is "${latestObservationId ?? "none"}"). Call phone_observe again before acting.`,
			{ expectedObservationId, latestObservationId },
		);
	}
}
