import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import { profileDefaults } from "./observation-profile.js";
import type { ObservationProfile } from "./observation-profile.js";

const PROFILES: readonly (ObservationProfile | undefined)[] = [undefined, "fast", "visual", "full"];

describe("profileDefaults properties", () => {
	it("#given any profile or none #when resolving defaults #then no profile is a table with no image, full is empty, and fast or none never take a screenshot (fix 6d97e30)", () => {
		const run = exhaustive<[ObservationProfile | undefined]>([PROFILES], (profile) => {
			const defaults = profileDefaults(profile);
			if (profile === undefined) {
				expect(defaults.includeScreenshot).toBe(false);
				expect(defaults.elementFormat).toBe("table");
			}
			if (profile === "full") {
				expect(defaults).toEqual({});
			}
			if (profile === undefined || profile === "fast") {
				expect(defaults.includeScreenshot).toBe(false);
			}
		});
		expect(run.cases).toBe(4);
	});
});
