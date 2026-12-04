import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";

import {
	MASKED_CAPTURE_BUNDLE_IDS,
	MASKED_CAPTURE_OWNER_NAMES,
	isMaskedCaptureOwner,
	maskedCaptureWindows,
} from "./capture-mask.js";

const affix = gen.oneOf(
	gen.string({ min: 1, max: 12 }),
	gen.pick([".helper", "-launcher", "-helper", ".safari", " ", ".", "\u0000", "😀"]),
);

describe("capture-mask properties", () => {
	it("#given a masked bundle id with a non-empty prefix or suffix #when it is checked #then it is not masked (invariant inv-421)", () => {
		const run = forAll(
			gen.tuple(gen.pick(MASKED_CAPTURE_BUNDLE_IDS), affix, affix, gen.pick([0, 1, 2] as const)),
			([id, before, after, where]) => {
				const bundleId = where === 0 ? before + id : where === 1 ? id + after : before + id + after;
				expect(isMaskedCaptureOwner({ bundleId })).toBe(false);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given an owner name differing in case or padding #when it is checked without bundle id #then it is not masked while the upper case bundle id is (invariant inv-420)", () => {
		const variants: readonly ((name: string) => string)[] = [
			(name) => name.toLowerCase(),
			(name) => name.toUpperCase(),
			(name) => ` ${name}`,
			(name) => `${name} `,
			(name) => `${name}\t`,
			(name) => `${name}\n`,
		];
		const run = exhaustive([MASKED_CAPTURE_OWNER_NAMES, variants], (name, variant) => {
			const changed = variant(name);
			if (changed !== name) expect(isMaskedCaptureOwner({ name: changed })).toBe(false);
			expect(isMaskedCaptureOwner({ bundleId: "COM.APPLE.SECURITYAGENT" })).toBe(true);
		});
		expect(run.cases).toBe(MASKED_CAPTURE_OWNER_NAMES.length * variants.length);
	});

	it("#given windows with a SecurityAgent window and a pid whose lookup throws #when masked windows are picked #then the whole call throws (invariant inv-425)", () => {
		const window = gen.record({
			ownerPid: gen.int(1, 50),
			ownerName: gen.pick(["Safari", "1Password", "SecurityAgent", "coreautha", "", "é한"]),
		});
		const run = forAll(
			gen.tuple(gen.array(window, { max: 8 }), gen.int(0, 8), gen.int(0, 8)),
			([others, agentAt, badAt]) => {
				const windows = [...others];
				windows.splice(agentAt, 0, { ownerPid: 99, ownerName: "SecurityAgent" });
				windows.splice(badAt, 0, { ownerPid: 666, ownerName: "Gone" });
				expect(() =>
					maskedCaptureWindows(windows, (pid) => {
						if (pid === 666) throw new Error("process exited");
						return pid === 7 ? "com.1password.1password" : undefined;
					}),
				).toThrow("process exited");
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given every listed bundle id in any case and every listed owner name #when it is checked #then it is masked (invariant inv-418)", () => {
		const owners = [
			...MASKED_CAPTURE_BUNDLE_IDS.flatMap((id) => [
				{ bundleId: id },
				{ bundleId: id.toUpperCase() },
				{ bundleId: id.toLowerCase() },
			]),
			...MASKED_CAPTURE_OWNER_NAMES.map((name) => ({ name })),
		];
		const run = exhaustive([owners], (owner) => {
			expect(isMaskedCaptureOwner(owner)).toBe(true);
		});
		expect(run.cases).toBe(MASKED_CAPTURE_BUNDLE_IDS.length * 3 + MASKED_CAPTURE_OWNER_NAMES.length);
	});
});
