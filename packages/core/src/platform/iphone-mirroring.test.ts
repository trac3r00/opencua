import { describe, expect, it } from "bun:test";
import type { AXTreeElement } from "../accessibility/types.js";
import {
	IPHONE_MIRRORING_BUNDLE_ID,
	classifyIphoneMirroringState,
	isIphoneMirroringBundle,
	planHidKeystrokes,
} from "./iphone-mirroring.js";

function ax(id: number, role: string, label: string | null = null, value: string | null = null): AXTreeElement {
	return {
		id,
		role,
		label,
		value,
		frame: { x: 0, y: 0, width: 100, height: 30 },
		actions: role === "AXButton" ? ["AXPress"] : [],
		children: [],
	};
}

describe("isIphoneMirroringBundle", () => {
	it("matches com.apple.ScreenContinuity case-insensitively and rejects others", () => {
		expect(isIphoneMirroringBundle(IPHONE_MIRRORING_BUNDLE_ID)).toBe(true);
		expect(isIphoneMirroringBundle("com.apple.screencontinuity")).toBe(true);
		expect(isIphoneMirroringBundle("COM.APPLE.SCREENCONTINUITY")).toBe(true);
		expect(isIphoneMirroringBundle("com.apple.finder")).toBe(false);
		expect(isIphoneMirroringBundle(undefined)).toBe(false);
	});
});

describe("classifyIphoneMirroringState", () => {
	it("reports connected when only macOS window chrome elements exist", () => {
		const elements = [
			ax(0, "AXWindow", "iPhone Mirroring"),
			ax(1, "AXButton", "Close"),
			ax(2, "AXButton", "Minimize"),
			ax(3, "AXButton", "Zoom"),
		];
		expect(classifyIphoneMirroringState(elements)).toEqual({
			state: "connected",
			connected: true,
		});
	});

	it("reports connected when homeScreenMenuEnabled is true", () => {
		const status = classifyIphoneMirroringState([ax(0, "AXStaticText", null, "Status")], {
			homeScreenMenuEnabled: true,
		});
		expect(status.state).toBe("connected");
		expect(status.connected).toBe(true);
	});

	it("reports no_window when hasWindow is false", () => {
		expect(classifyIphoneMirroringState([], { hasWindow: false })).toEqual({
			state: "no_window",
			connected: false,
		});
	});

	it("extracts model when connecting", () => {
		const elements = [ax(0, "AXStaticText", null, "Connecting to"), ax(1, "AXStaticText", null, "iPhone 16 Pro")];
		expect(classifyIphoneMirroringState(elements)).toEqual({
			state: "connecting",
			connected: false,
			model: "iPhone 16 Pro",
		});
	});

	it("detects not_found, timed_out, and paused with actionable retryButton", () => {
		const notFound = classifyIphoneMirroringState([
			ax(0, "AXStaticText", null, "iPhone Not Found"),
			ax(1, "AXStaticText", null, "Make sure your iPhone is nearby."),
			ax(2, "AXButton", "Try Again"),
		]);
		expect(notFound).toEqual({
			state: "not_found",
			connected: false,
			message: ["iPhone Not Found", "Make sure your iPhone is nearby."],
			retryButton: { id: 2, label: "Try Again" },
		});

		const timedOut = classifyIphoneMirroringState([
			ax(0, "AXStaticText", null, "Connection timed out"),
			ax(3, "AXButton", "Connect"),
		]);
		expect(timedOut.state).toBe("timed_out");
		expect(timedOut.retryButton).toEqual({ id: 3, label: "Connect" });

		const paused = classifyIphoneMirroringState([
			ax(0, "AXStaticText", null, "Connection Paused"),
			ax(4, "AXButton", "Resume"),
		]);
		expect(paused.state).toBe("paused");
		expect(paused.retryButton).toEqual({ id: 4, label: "Resume" });
	});

	it("extracts device name from curly or ASCII quotes for in_use, needs_unlock, and needs_auth", () => {
		const inUse = classifyIphoneMirroringState([
			ax(0, "AXStaticText", null, "iPhone in Use"),
			ax(1, "AXStaticText", null, "Lock \u201cMinseo\u2019s iPhone\u201d to continue."),
		]);
		expect(inUse.state).toBe("in_use");
		expect(inUse.connected).toBe(false);
		expect(inUse.device).toBe("Minseo\u2019s iPhone");

		const unlock = classifyIphoneMirroringState([
			ax(0, "AXStaticText", null, 'Unlock "Work iPhone" to start mirroring.'),
		]);
		expect(unlock.state).toBe("needs_unlock");
		expect(unlock.device).toBe("Work iPhone");

		expect(
			classifyIphoneMirroringState([ax(0, "AXStaticText", null, "Use Touch ID to unlock iPhone Mirroring")]).state,
		).toBe("needs_auth");
		expect(classifyIphoneMirroringState([ax(0, "AXStaticText", null, "Enter the Mac login password")]).state).toBe(
			"needs_auth",
		);
	});

	it("classifies disconnected, error, and unknown interstitials", () => {
		expect(classifyIphoneMirroringState([ax(0, "AXStaticText", null, "Mirroring Ended")]).state).toBe("disconnected");
		expect(classifyIphoneMirroringState([ax(0, "AXStaticText", null, "Unable to connect to iPhone")]).state).toBe(
			"error",
		);
		expect(classifyIphoneMirroringState([ax(0, "AXStaticText", null, "Something unexpected")]).state).toBe("unknown");
		expect(classifyIphoneMirroringState([], { homeScreenMenuEnabled: false }).state).toBe("unknown");
	});
});

describe("planHidKeystrokes", () => {
	it("maps lowercase, uppercase, digits, shifted symbols, whitespace, and newlines to physical keycodes", () => {
		const steps = planHidKeystrokes("Hi! 2\t@\r\n");
		expect(steps).toEqual([
			{ kind: "key", key: "h", keyCode: 4, shift: true },
			{ kind: "key", key: "i", keyCode: 34, shift: false },
			{ kind: "key", key: "1", keyCode: 18, shift: true },
			{ kind: "key", key: "space", keyCode: 49, shift: false },
			{ kind: "key", key: "2", keyCode: 19, shift: false },
			{ kind: "key", key: "tab", keyCode: 48, shift: false },
			{ kind: "key", key: "2", keyCode: 19, shift: true },
			{ kind: "key", key: "return", keyCode: 36, shift: false },
		]);
	});

	it("groups non-ASCII characters into unicode fallback steps without throwing", () => {
		const steps = planHidKeystrokes("a한글😊Z");
		expect(steps).toEqual([
			{ kind: "key", key: "a", keyCode: 0, shift: false },
			{ kind: "unicode", text: "한글😊" },
			{ kind: "key", key: "z", keyCode: 6, shift: true },
		]);
	});
});
