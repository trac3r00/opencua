import { afterEach, describe, expect, it } from "bun:test";
import { forAllAsync, gen, vi } from "@opencua/test-support";

const createdDeliveries: string[] = [];
const probeCalls: { includeOffscreen?: boolean }[] = [];

const actualCore = { ...(await import("@opencua/core")) };
vi.mock("@opencua/core", () => ({
	...actualCore,
	listTopLevelWindows: async (options: { includeOffscreen?: boolean }) => {
		probeCalls.push(options);
		return [];
	},
	MacOSHostComputer: class {
		constructor(options: { delivery: string }) {
			createdDeliveries.push(options.delivery);
		}
		async close(): Promise<void> {}
	},
}));

const { createNativeComputer, createNativeWindowProbe } = await import("./native-policy.js");

afterEach(() => {
	vi.unstubAllEnvs();
	createdDeliveries.length = 0;
	probeCalls.length = 0;
});

type ProbeOptions = { includeOffscreen?: boolean } | undefined;

const deliveryValues: readonly (string | undefined)[] = [undefined, "attended", " ATTENDED ", "background", "", "x😀"];
const probeOptions: readonly ProbeOptions[] = [undefined, {}, { includeOffscreen: true }, { includeOffscreen: false }];

describe("#given the native window probe #when delivery changes between construction and probing #then the probe follows the computer", () => {
	it.failing(
		"#given a computer built under one OPENCUA_DELIVERY #when the env changes and the probe is called #then includeOffscreen is the explicit value or matches the computer delivery (invariant inv-1428)",
		async () => {
			const original = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
			try {
				const run = await forAllAsync(
					gen.tuple(gen.pick(deliveryValues), gen.pick(deliveryValues), gen.pick(probeOptions)),
					async ([atConstruction, atCall, options]) => {
						createdDeliveries.length = 0;
						probeCalls.length = 0;
						vi.stubEnv("OPENCUA_LEASE_HOLDER", undefined);
						vi.stubEnv("OPENCUA_DELIVERY", atConstruction);
						createNativeComputer("darwin");
						const computerDelivery = createdDeliveries[0];
						expect(computerDelivery).toBeDefined();
						const probe = createNativeWindowProbe();
						expect(probe).toBeDefined();
						vi.stubEnv("OPENCUA_DELIVERY", atCall);
						if (probe === undefined) return;
						await probe(options);
						const call = probeCalls[0];
						expect(call?.includeOffscreen).toBe(options?.includeOffscreen ?? computerDelivery === "background");
					},
				);
				expect(run.cases).toBe(200);
			} finally {
				if (original !== undefined) Object.defineProperty(process, "platform", original);
			}
		},
	);
});
