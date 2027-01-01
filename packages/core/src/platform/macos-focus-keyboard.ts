import { readHidKeyDown } from "./macos-ffi/event-flags.js";
import { TYPING_PAUSE_SECONDS, secondsSinceKeyDown } from "./macos-physical-intent.js";

/** Only on a prospective restore. The HID idle clock covers taps but can lag a held physical key. */
export function keyboardBusy(): boolean {
	const seconds = secondsSinceKeyDown();
	if (!Number.isFinite(seconds) || seconds < TYPING_PAUSE_SECONDS) return true;
	// macOS virtual key codes, including ordinary letters, not just Command-Tab and Return.
	for (let code = 0; code < 128; code += 1) {
		if (readHidKeyDown(code)) return true;
	}
	return false;
}
