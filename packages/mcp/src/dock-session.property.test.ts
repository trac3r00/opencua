import { describe, expect, it } from "bun:test";
import type { DockAction, DockSnapshot, HostCapabilities, StopStatus } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import { DockGuardSession } from "./dock-session.js";
import type { ToolResult } from "./tool-result.js";

type Element = DockSnapshot["elements"][number];

function el(id: number, role: string, actions: readonly string[], label: string): Element {
	return {
		id,
		role,
		label,
		value: null,
		actions: actions.map((action) => action as DockAction),
		children: [],
		frame: { x: 0, y: 0, width: 0, height: 0 },
	};
}

function snap(elements: readonly Element[]): DockSnapshot {
	return { pid: 4242, observationKey: "dock:1", elements: [...elements], truncated: false };
}

const SNAPSHOT = snap([el(3, "AXDockItem", ["AXPress", "AXShowMenu"], "Finder")]);

function host(accessibility: boolean, screenLocked: boolean, onConsole: boolean | undefined): HostCapabilities {
	return {
		permissions: { accessibility, screenRecording: false },
		session: { screenLocked, onConsole },
		mainDisplay: { logical: { width: 1, height: 1 }, pixels: { width: 1, height: 1 } },
	};
}

const HOST = host(true, false, true);

function resultText(result: ToolResult): string {
	const content = result.content[0];
	if (content?.type !== "text") throw new Error("expected text result");
	return content.text;
}

function tokenOf(result: ToolResult): string | undefined {
	const match = /"observation_token":\s*"([^"]+)"/.exec(resultText(result));
	return match?.[1];
}

async function observeToken(session: DockGuardSession): Promise<string> {
	const token = tokenOf(await session.observe());
	if (token === undefined) throw new Error("observation token missing");
	return token;
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

const labelGen = gen.string({ max: 6 });

describe("DockGuardSession properties", () => {
	it.failing(
		"#given a dependency that throws #when observe or act runs #then the promise resolves to a ToolResult (invariant inv-1285)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(
					gen.pick(["probeHost", "stopSwitch", "read", "act"] as const),
					gen.pick(["observe", "act"] as const),
				),
				async ([which, op]) => {
					let armed = false;
					const boom = (where: string): void => {
						if (armed && which === where) throw new Error("boom");
					};
					const session = new DockGuardSession(
						{
							read: async () => {
								boom("read");
								return SNAPSHOT;
							},
							act: async () => {
								boom("act");
							},
						},
						{
							allowedBundleIds: undefined,
							delivery: "attended",
							probeHost: () => {
								boom("probeHost");
								return HOST;
							},
							stopSwitch: {
								status: (): StopStatus => {
									boom("stopSwitch");
									return { stopped: false };
								},
							},
						},
					);
					const token = await observeToken(session);
					armed = true;
					try {
						await (op === "observe" ? session.observe() : session.act(token, 3, "AXPress"));
						return true;
					} catch {
						return false;
					}
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);

	it("#given an observe or act in flight #when close is called #then no token is live afterwards (invariant inv-1286)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.pick(["observe-read", "act-dispatch", "act-read"] as const), labelGen),
			async ([phase, label]) => {
				const snapshot = snap([el(3, "AXDockItem", ["AXPress", "AXShowMenu"], label)]);
				let gate: "none" | "read" | "act" = "none";
				let releaseFn: () => void = () => undefined;
				const wait = (): Promise<void> =>
					new Promise<void>((resolve) => {
						releaseFn = resolve;
					});
				const session = new DockGuardSession(
					{
						read: async () => {
							if (gate === "read") await wait();
							return snapshot;
						},
						act: async () => {
							if (gate === "act") await wait();
						},
					},
					{ allowedBundleIds: undefined, delivery: "attended", probeHost: () => HOST },
				);
				const tokens: string[] = [];
				let pending: Promise<ToolResult>;
				if (phase === "observe-read") {
					gate = "read";
					pending = session.observe();
				} else {
					const first = await observeToken(session);
					tokens.push(first);
					gate = phase === "act-dispatch" ? "act" : "read";
					pending = session.act(first, 3, "AXPress");
				}
				await flush();
				session.close();
				releaseFn();
				const minted = tokenOf(await pending);
				if (minted !== undefined) tokens.push(minted);
				return tokens.every((token) => session.observedElements(token) === undefined);
			},
			{ cases: 30 },
		);
		expect(run.cases).toBe(30);
	});

	it("#given a finite positive ttl and monotonic clock #when time elapses #then the token is live exactly while elapsed is below ttl (invariant inv-1289)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.int(1, 500_000), gen.int(0, 4), gen.int(0, 1_000_000)),
			async ([ttl, kind, extra]) => {
				const elapsed = [0, ttl - 1, ttl, ttl + 1, extra][kind] ?? 0;
				let now = 1000;
				const session = new DockGuardSession(
					{ read: async () => SNAPSHOT, act: async () => undefined },
					{ allowedBundleIds: undefined, delivery: "attended", probeHost: () => HOST, now: () => now, ttlMs: ttl },
				);
				const token = await observeToken(session);
				now += elapsed;
				return (session.observedElements(token) !== undefined) === elapsed < ttl;
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it("#given arbitrary snapshots, actions and host state #when act runs #then source.act is called only when every precondition holds (invariant inv-1291)", async () => {
		const actionNames = ["AXPress", "AXShowMenu", "AXCancel", "AXRaise", ""];
		const allowedOptions: readonly (readonly string[] | undefined)[] = [undefined, [], ["COM.APPLE.DOCK"]];
		const run = await forAllAsync(
			gen.record({
				elements: gen.array(
					gen.tuple(
						gen.int(0, 3),
						gen.pick(["AXDockItem", "AXMenuItem", "AXButton", ""]),
						gen.array(gen.pick(actionNames), { max: 3 }),
						labelGen,
					),
					{ max: 5 },
				),
				target: gen.int(0, 4),
				action: gen.pick(actionNames),
				accessibility: gen.bool(0.8),
				screenLocked: gen.bool(0.2),
				onConsole: gen.pick<boolean | undefined>([true, false, undefined]),
				delivery: gen.pick(["background", "attended"] as const),
				allowed: gen.int(0, 2),
			}),
			async (input) => {
				const elements = input.elements.map(([id, role, actions, label]) => el(id, role, actions, label));
				let calls = 0;
				const allowedBundleIds = allowedOptions[input.allowed];
				const session = new DockGuardSession(
					{
						read: async () => snap(elements),
						act: async () => {
							calls += 1;
						},
					},
					{
						allowedBundleIds,
						delivery: input.delivery,
						probeHost: () => host(input.accessibility, input.screenLocked, input.onConsole),
					},
				);
				const token = tokenOf(await session.observe()) ?? "missing";
				await session.act(token, input.target, input.action as DockAction);
				if (calls === 0) return true;
				const elementOk = elements.some(
					(e) =>
						e.id === input.target &&
						(e.role === "AXDockItem" || e.role === "AXMenuItem") &&
						e.actions.includes(input.action as DockAction),
				);
				const actionOk = ["AXPress", "AXShowMenu", "AXCancel"].includes(input.action);
				const policyOk =
					input.accessibility &&
					!input.screenLocked &&
					input.onConsole === true &&
					input.delivery === "attended" &&
					allowedBundleIds?.length !== 0;
				return elementOk && actionOk && policyOk;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});
});
