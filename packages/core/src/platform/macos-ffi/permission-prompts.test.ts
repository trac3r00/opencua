import { describe, expect, it, mock } from "bun:test";

// Fakes only: no framework is loaded and no permission is read from this Mac.
const TCC_FRAMEWORK = "/System/Library/PrivateFrameworks/TCC.framework/TCC";
const fake = {
	tccLoads: false,
	answers: new Map<string, number>(),
};

mock.module("./koffi.js", () => ({
	koffi: {
		load: (path: string) => {
			if (path === TCC_FRAMEWORK && !fake.tccLoads) {
				throw new Error("Failed to load shared library");
			}
			return {
				func: (name: string) => {
					if (name === "CFStringCreateWithCString") {
						return (_allocator: null, value: string) => ({ value });
					}
					if (name === "TCCAccessPreflight") {
						return (service: { readonly value: string }) => fake.answers.get(service.value) ?? 99;
					}
					return () => 0;
				},
			};
		},
		pointer: () => ({}),
		opaque: () => ({}),
	},
}));

const { tccDecision } = await import("./permission-prompts.js");

describe("#given macOS's permission store #when the helper reads its decision without asking #then a switched-off entry, a missing one and an unreadable one are told apart", () => {
	it("answers unknown while the private framework cannot be loaded, and binds it on the next call", () => {
		fake.answers.set("kTCCServiceScreenCapture", 2);

		expect(tccDecision("screen-recording")).toBe("unknown");

		fake.tccLoads = true;
		expect(tccDecision("screen-recording")).toBe("none");
	});

	it("maps the preflight's granted, denied and no-decision answers per service, and any other answer to unknown", () => {
		fake.tccLoads = true;
		fake.answers.set("kTCCServiceAccessibility", 0);
		fake.answers.set("kTCCServiceScreenCapture", 1);

		expect(tccDecision("accessibility")).toBe("granted");
		expect(tccDecision("screen-recording")).toBe("denied");

		fake.answers.delete("kTCCServiceScreenCapture");
		expect(tccDecision("screen-recording")).toBe("unknown");
	});
});
