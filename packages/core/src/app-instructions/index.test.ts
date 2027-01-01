import { describe, expect, it } from "bun:test";

import { resolveAppInstructions } from "./index.js";

describe("#given a known app bundle id #when resolving instructions #then the playbook is returned", () => {
	it("returns Clock guidance by bundle id", () => {
		const instructions = resolveAppInstructions("Clock", "com.apple.clock");

		expect(instructions).toContain("World Clock");
	});

	it("matches case-insensitively by bundle id", () => {
		expect(resolveAppInstructions("Clock", "COM.APPLE.CLOCK")).toContain("Timer");
	});

	it("returns iPhone Mirroring guidance by bundle id and app name", () => {
		const byBundle = resolveAppInstructions("iPhone Mirroring", "com.apple.ScreenContinuity");
		const byUpper = resolveAppInstructions("Other", "COM.APPLE.SCREENCONTINUITY");
		const byName = resolveAppInstructions("iPhone Mirroring", "unknown.bundle");

		for (const instructions of [byBundle, byUpper, byName]) {
			expect(instructions).toContain("visual");
			expect(instructions).toContain("Home Screen");
			expect(instructions).toContain("App Switcher");
			expect(instructions).toContain("Spotlight");
			expect(instructions).toContain("mirroring.state");
			expect(instructions).toContain("retryButton");
			expect(instructions).toContain("ask_user");
		}
	});
});

describe("#given an unknown app #when resolving instructions #then nothing is returned", () => {
	it("returns undefined for apps without a playbook", () => {
		expect(resolveAppInstructions("Calculator", "com.apple.calculator")).toBeUndefined();
	});
});
