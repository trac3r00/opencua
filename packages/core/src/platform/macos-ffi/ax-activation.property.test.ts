import { describe, expect, it } from "bun:test";
import { type Gen, exhaustive, forAll, gen } from "@opencua/test-support";
import {
	AX_ACTIVATION_TTL_MS,
	type AxActivationDeps,
	type AxWalkObservation,
	bundlePathForExecutable,
	createAxActivation,
	detectAxToolkit,
} from "./ax-activation.js";

const SLACK = "/Applications/Slack.app/Contents/MacOS/Slack";
const BRAVE = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";

const FILES: ReadonlyMap<string, readonly string[]> = new Map([
	["/Applications/Slack.app/Contents/Frameworks", ["Electron Framework.framework", "Squirrel.framework"]],
	["/Applications/Slack.app/Contents/Frameworks/Electron Framework.framework", []],
	["/Applications/Brave Browser.app/Contents/Frameworks", ["Brave Browser Framework.framework"]],
	[
		"/Applications/Brave Browser.app/Contents/Frameworks/Brave Browser Framework.framework/Versions/Current/Helpers/chrome_crashpad_handler",
		[],
	],
]);

interface WriteRecord {
	readonly pid: number;
	readonly attribute: string;
	readonly value: boolean;
	readonly at: number;
	readonly accepted: boolean;
}

interface Host {
	readonly deps: AxActivationDeps;
	readonly writes: WriteRecord[];
	readonly attributes: Map<string, boolean>;
	readonly paths: Map<number, string | undefined>;
	clock: number;
	refuse: boolean;
	reflect: boolean;
}

function makeHost(paths: ReadonlyArray<readonly [number, string | undefined]>, reflect: boolean): Host {
	const host: Host = {
		writes: [],
		attributes: new Map(),
		paths: new Map(paths),
		clock: 1_000,
		refuse: false,
		reflect,
		deps: {
			executablePath: (pid) => host.paths.get(pid),
			pathExists: (path) => FILES.has(path),
			listDirectory: (path) => FILES.get(path) ?? [],
			readBooleanAttribute: (pid, attribute) =>
				host.reflect ? (host.attributes.get(`${pid}:${attribute}`) ?? false) : false,
			writeBooleanAttribute: (pid, attribute, value) => {
				const accepted = !host.refuse;
				host.writes.push({ pid, attribute, value, at: host.clock, accepted });
				if (accepted) {
					host.attributes.set(`${pid}:${attribute}`, value);
				}
				return accepted;
			},
			now: () => host.clock,
		},
	};
	return host;
}

function walk(overrides: Partial<AxWalkObservation> = {}): AxWalkObservation {
	return { budgetExhausted: false, depthTruncated: false, sizesTree: true, flat: true, ...overrides };
}

type RestoreOp =
	| { readonly kind: "before" }
	| { readonly kind: "after" }
	| { readonly kind: "tick"; readonly ms: number }
	| { readonly kind: "path"; readonly path: string | undefined }
	| { readonly kind: "restore" };

const restoreOps: Gen<RestoreOp[]> = gen.array(
	gen.oneOf<RestoreOp>(
		gen.constant<RestoreOp>({ kind: "before" }),
		gen.constant<RestoreOp>({ kind: "after" }),
		gen.map(
			gen.pick([0, 1, AX_ACTIVATION_TTL_MS - 1, AX_ACTIVATION_TTL_MS, 120_000]),
			(ms): RestoreOp => ({ kind: "tick", ms }),
		),
		gen.map(gen.pick<string | undefined>([SLACK, undefined]), (path): RestoreOp => ({ kind: "path", path })),
		gen.constant<RestoreOp>({ kind: "restore" }),
	),
);

type ThrottleOp =
	| { readonly kind: "before"; readonly pid: number }
	| { readonly kind: "after"; readonly pid: number; readonly observation: AxWalkObservation }
	| { readonly kind: "limits"; readonly pid: number }
	| { readonly kind: "toolkit"; readonly pid: number }
	| { readonly kind: "tick"; readonly ms: number };

const pidGen = gen.pick([10, 20]);
const observationGen: Gen<AxWalkObservation> = gen.record<{
	budgetExhausted: boolean;
	depthTruncated: boolean;
	sizesTree: boolean;
	flat: boolean;
}>({
	budgetExhausted: gen.bool(0.2),
	depthTruncated: gen.bool(0.2),
	sizesTree: gen.bool(),
	flat: gen.bool(0.8),
});

const throttleOps: Gen<ThrottleOp[]> = gen.array(
	gen.oneOf<ThrottleOp>(
		gen.map(pidGen, (pid): ThrottleOp => ({ kind: "before", pid })),
		gen.map(
			gen.tuple<[number, AxWalkObservation]>(pidGen, observationGen),
			([pid, observation]): ThrottleOp => ({
				kind: "after",
				pid,
				observation,
			}),
		),
		gen.map(pidGen, (pid): ThrottleOp => ({ kind: "limits", pid })),
		gen.map(pidGen, (pid): ThrottleOp => ({ kind: "toolkit", pid })),
		gen.map(
			gen.pick([0, 1, AX_ACTIVATION_TTL_MS - 1, AX_ACTIVATION_TTL_MS, 120_000, -30_000, -AX_ACTIVATION_TTL_MS]),
			(ms): ThrottleOp => ({ kind: "tick", ms }),
		),
	),
);

type PriorOp =
	| { readonly kind: "before" }
	| { readonly kind: "after" }
	| { readonly kind: "tick" }
	| { readonly kind: "restore"; readonly refuse: boolean }
	| { readonly kind: "reset" };

const priorOps: Gen<PriorOp[]> = gen.array(
	gen.oneOf<PriorOp>(
		gen.constant<PriorOp>({ kind: "before" }),
		gen.constant<PriorOp>({ kind: "after" }),
		gen.constant<PriorOp>({ kind: "tick" }),
		gen.map(gen.bool(), (refuse): PriorOp => ({ kind: "restore", refuse })),
		gen.constant<PriorOp>({ kind: "reset" }),
	),
);

type LimitOp =
	| { readonly kind: "grow" }
	| { readonly kind: "limits" }
	| { readonly kind: "tick"; readonly ms: number }
	| { readonly kind: "path"; readonly path: string | undefined };

const limitOps: Gen<LimitOp[]> = gen.array(
	gen.oneOf<LimitOp>(
		gen.constant<LimitOp>({ kind: "grow" }),
		gen.constant<LimitOp>({ kind: "limits" }),
		gen.map(gen.pick([0, 1, AX_ACTIVATION_TTL_MS]), (ms): LimitOp => ({ kind: "tick", ms })),
		gen.map(gen.pick<string | undefined>([SLACK, undefined]), (path): LimitOp => ({ kind: "path", path })),
	),
);

const PIECES = ["", "a", "X.app", "/Contents/MacOS/", "Contents/MacOS", "/", "é", "😀 b", "/Contents/MacOS"];
const pathGen: Gen<string> = gen.oneOf(
	gen.map(gen.array(gen.pick(PIECES), { max: 6 }), (parts) => parts.join("")),
	gen.string(),
	gen.pick([
		"",
		"/Contents/MacOS/bin",
		"/Contents/MacOS/",
		"X.app/Contents/Frameworks/X Helper.app/Contents/MacOS/X Helper",
		"X.app/Contents/MacOS/sub/Contents/MacOS/bin",
		SLACK,
	]),
);

describe("#given an activation driven by fake deps", () => {
	it.failing(
		"#given a live Electron pid whose path may read undefined #when walks, clock steps and restores interleave #then every accepted write is restored to its prior value (invariant inv-618)",
		() => {
			const run = forAll(
				restoreOps,
				(ops) => {
					const host = makeHost([[10, SLACK]], true);
					const activation = createAxActivation(host.deps);
					let owed = false;
					const check = (): void => {
						const results = activation.restore();
						if (owed) {
							expect(results.some((result) => result.pid === 10 && result.restoredTo === false)).toBe(true);
						}
						owed = false;
					};
					for (const op of ops) {
						const before = host.writes.length;
						if (op.kind === "before") activation.beforeWalk(10);
						else if (op.kind === "after") activation.afterWalk(10, walk());
						else if (op.kind === "tick") host.clock += op.ms;
						else if (op.kind === "path") host.paths.set(10, op.path);
						else check();
						if (
							op.kind !== "restore" &&
							host.writes.slice(before).some((write) => write.value && write.accepted)
						) {
							owed = true;
						}
					}
					check();
				},
				{ cases: 500, maxSize: 40 },
			);
			expect(run.cases).toBe(500);
		},
	);

	it("#given an Electron and a Chromium pid with fixed executables #when walks, limits and toolkit lookups interleave with any clock steps #then the flag is written at most once per TTL (invariant inv-617)", () => {
		const run = forAll(
			throttleOps,
			(ops) => {
				const host = makeHost(
					[
						[10, SLACK],
						[20, BRAVE],
					],
					false,
				);
				const activation = createAxActivation(host.deps);
				for (const op of ops) {
					if (op.kind === "before") activation.beforeWalk(op.pid);
					else if (op.kind === "after") activation.afterWalk(op.pid, op.observation);
					else if (op.kind === "limits") activation.walkLimits(op.pid);
					else if (op.kind === "toolkit") activation.toolkitFor(op.pid);
					else host.clock += op.ms;
				}
				for (const pid of [10, 20]) {
					const times = host.writes.filter((write) => write.pid === pid && write.value).map((write) => write.at);
					for (let index = 1; index < times.length; index += 1) {
						const previous = times[index - 1] ?? 0;
						const current = times[index] ?? 0;
						expect(current - previous).toBeGreaterThanOrEqual(AX_ACTIVATION_TTL_MS);
					}
				}
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it.failing(
		"#given an app whose flag starts false and reflects writes #when activations and restores that may be refused repeat #then restore only ever reports restoredTo false (invariant inv-619)",
		() => {
			const run = forAll(
				priorOps,
				(ops) => {
					const host = makeHost([[10, SLACK]], true);
					host.attributes.set("10:AXManualAccessibility", false);
					const activation = createAxActivation(host.deps);
					for (const op of ops) {
						if (op.kind === "before") activation.beforeWalk(10);
						else if (op.kind === "after") activation.afterWalk(10, walk());
						else if (op.kind === "tick") host.clock += AX_ACTIVATION_TTL_MS;
						else if (op.kind === "reset") host.attributes.set("10:AXManualAccessibility", false);
						else {
							host.refuse = op.refuse;
							const results = activation.restore();
							host.refuse = false;
							for (const result of results) expect(result.restoredTo).toBe(false);
						}
					}
					for (const result of activation.restore()) expect(result.restoredTo).toBe(false);
				},
				{ cases: 1000, maxSize: 40 },
			);
			expect(run.cases).toBe(1000);
		},
	);

	it.failing(
		"#given a live Electron pid never restored or forgotten #when trees grow while its path may read undefined after the TTL #then walkLimits never decreases (invariant inv-621)",
		() => {
			const run = forAll(
				limitOps,
				(ops) => {
					const host = makeHost([[10, SLACK]], false);
					const activation = createAxActivation(host.deps);
					let lastElements = 0;
					let lastDepth = 0;
					for (const op of ops) {
						if (op.kind === "grow")
							activation.afterWalk(10, walk({ budgetExhausted: true, depthTruncated: true, flat: false }));
						else if (op.kind === "tick") host.clock += op.ms;
						else if (op.kind === "path") host.paths.set(10, op.path);
						else {
							const limits = activation.walkLimits(10);
							expect(limits.maxElements).toBeGreaterThanOrEqual(lastElements);
							expect(limits.maxDepth).toBeGreaterThanOrEqual(lastDepth);
							lastElements = limits.maxElements;
							lastDepth = limits.maxDepth;
						}
					}
				},
				{ cases: 500, maxSize: 40 },
			);
			expect(run.cases).toBe(500);
		},
	);
});

describe("#given executable paths", () => {
	it("#given any string #when resolving its bundle #then the result is undefined or a non-empty strict prefix followed by /Contents/MacOS/ that detectAxToolkit inspects (invariant inv-622)", () => {
		const run = forAll(
			pathGen,
			(input) => {
				const bundle = bundlePathForExecutable(input);
				const probed: string[] = [];
				detectAxToolkit(input, {
					pathExists: (path) => {
						probed.push(path);
						return false;
					},
					listDirectory: () => [],
				});
				if (bundle === undefined) {
					expect(probed).toEqual([]);
					return;
				}
				expect(bundle.length).toBeGreaterThan(0);
				expect(bundle.length).toBeLessThan(input.length);
				expect(input.startsWith(`${bundle}/Contents/MacOS/`)).toBe(true);
				expect(probed[0]).toBe(`${bundle}/Contents/Frameworks/Electron Framework.framework`);
			},
			{ cases: 400 },
		);
		expect(run.cases).toBe(400);
		const fixed = exhaustive([["/Contents/MacOS/bin", "/Contents/MacOS/"]], (input) => {
			expect(bundlePathForExecutable(input)).toBeUndefined();
		});
		expect(fixed.cases).toBe(2);
	});
});
