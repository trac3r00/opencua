import { describe, expect, it } from "bun:test";
import type { AutomationStatus } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import type { DragPanelLauncher } from "./permission-drag.js";
import { type GrantDependencies, type GrantMode, type GrantOptions, grantPermissions } from "./permission-guide.js";

interface MutableState {
	accessibility: boolean;
	screenRecording: boolean;
	automation: Record<string, AutomationStatus>;
}

const STATUSES: readonly AutomationStatus[] = ["granted", "denied", "not-determined", "not-running"];

function noPanel(): DragPanelLauncher {
	return {
		show: () => undefined,
		reveal: () => {},
	};
}

function baseDeps(state: MutableState, switches: boolean[], calls: string[]): GrantDependencies {
	let pending: "accessibility" | "screenRecording" | undefined;
	return {
		read: () => ({ ...state, automation: { ...state.automation } }),
		request: (kinds) => {
			calls.push(`request ${kinds.join(",")}`);
			const kind = kinds[0] ?? "";
			if (kind === "accessibility") pending = "accessibility";
			if (kind === "screen-recording") pending = "screenRecording";
			const automation: Record<string, AutomationStatus> = {};
			for (const k of kinds) {
				if (k.startsWith("automation")) {
					const id = k.slice(k.indexOf(":") + 1);
					automation[id] = state.automation[id] ?? "not-running";
				}
			}
			return { automation };
		},
		openUrl: async () => false,
		waitFor: async (granted) => {
			if (switches.shift() === true && pending !== undefined) {
				state[pending] = true;
			}
			return granted();
		},
		print: () => {},
		dragPanel: noPanel(),
	};
}

describe("permission guide properties", () => {
	it("#given random reports some unreadable #when the guide asks each grant #then a fresh off report resets that service right before its request and an unreadable one never resets (fix 96306f4)", async () => {
		const run = await forAllAsync(
			gen.record({
				acc: gen.bool(),
				sr: gen.bool(),
				mode: gen.pick<GrantMode>(["terminal", "watch", "report"]),
				openPanes: gen.bool(),
				reads: gen.array(gen.bool(0.7), { max: 12 }),
				switches: gen.array(gen.bool(), { max: 6 }),
			}),
			async (v) => {
				const state: MutableState = { accessibility: v.acc, screenRecording: v.sr, automation: {} };
				const calls: string[] = [];
				let readIndex = 0;
				const deps = baseDeps(state, [...v.switches], calls);
				const read = () => {
					const ok = v.reads[readIndex] ?? true;
					readIndex += 1;
					if (!ok) {
						calls.push("read none");
						return undefined;
					}
					calls.push("read ok");
					return { ...state, automation: {} };
				};
				await grantPermissions(
					{ mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: [] },
					{ ...deps, read, resetDecision: (s) => calls.push(`reset ${s}`) },
				);
				const services: Record<string, string> = {
					accessibility: "Accessibility",
					"screen-recording": "ScreenCapture",
				};
				let expected = 0;
				for (let i = 0; i < calls.length; i += 1) {
					const call = calls[i] ?? "";
					if (!call.startsWith("request ")) continue;
					const service = services[call.slice(8)];
					let j = i - 1;
					while (j >= 0 && !(calls[j] ?? "").startsWith("read")) j -= 1;
					const between = calls.slice(j + 1, i);
					if (calls[j] === "read ok") {
						expect(between).toEqual([`reset ${service ?? ""}`]);
						expected += 1;
					} else {
						expect(between).toEqual([]);
					}
				}
				expect(calls.filter((c) => c.startsWith("reset")).length).toBe(expected);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given Screen Recording off and any helper path #when the guide asks without a drag panel #then it prints the paste path line exactly when helperApp is set (fix b711633)", async () => {
		const pathGen = gen.map(
			gen.array(gen.string({ chars: "abcXYZ019 _-.é한😀", min: 1, max: 10 }), { min: 1, max: 5 }),
			(parts) => `/${parts.join("/")}`,
		);
		const run = await forAllAsync(
			gen.record({
				path: gen.oneOf<string | undefined>(gen.constant(undefined), pathGen, pathGen),
				mode: gen.pick<GrantMode>(["terminal", "watch"]),
				openPanes: gen.bool(),
				acc: gen.bool(),
			}),
			async (v) => {
				const state: MutableState = { accessibility: v.acc, screenRecording: false, automation: {} };
				const calls: string[] = [];
				const printed: string[] = [];
				const deps: GrantDependencies = { ...baseDeps(state, [], calls), print: (t) => printed.push(t) };
				const options: GrantOptions =
					v.path === undefined
						? { mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: [] }
						: { mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: [], helperApp: v.path };
				await grantPermissions(options, deps);
				const text = printed.join("\n");
				if (v.path === undefined) {
					expect(text).not.toContain("paste ");
				} else {
					expect(text).toContain(`paste ${v.path}, choose Open`);
				}
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it("#given any start state and options #when the guide runs #then reset ScreenCapture comes right before request screen-recording if off and never if on (fix 85d1fcf)", async () => {
		const ids = ["com.apple.finder", "com.apple.systemevents", "com.apple.Safari", "com.google.chrome"];
		const run = await forAllAsync(
			gen.record({
				acc: gen.bool(),
				sr: gen.bool(),
				mode: gen.pick<GrantMode>(["terminal", "watch"]),
				openPanes: gen.bool(),
				automation: gen.array(gen.tuple(gen.pick(ids), gen.pick(STATUSES)), { max: 4 }),
				extra: gen.array(gen.pick(ids), { max: 3 }),
				switches: gen.array(gen.bool(), { max: 6 }),
			}),
			async (v) => {
				const state: MutableState = {
					accessibility: v.acc,
					screenRecording: v.sr,
					automation: Object.fromEntries(v.automation),
				};
				const calls: string[] = [];
				const deps = baseDeps(state, [...v.switches], calls);
				await grantPermissions(
					{ mode: v.mode, openPanes: v.openPanes, extraAutomationTargets: v.extra },
					{ ...deps, resetDecision: (s) => calls.push(`reset ${s}`) },
				);
				if (v.sr) {
					expect(calls).not.toContain("reset ScreenCapture");
				} else {
					const idx = calls.indexOf("request screen-recording");
					expect(idx).toBeGreaterThan(0);
					expect(calls[idx - 1]).toBe("reset ScreenCapture");
				}
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given a shown drag panel #when waiting resolves rejects or print or read throws #then every shown panel is closed exactly once (invariant inv-186)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					wait: gen.pick(["true", "false", "reject", "readThrows"]),
					printThrows: gen.bool(),
					acc: gen.bool(),
					mode: gen.pick<GrantMode>(["terminal", "watch"]),
				}),
				async (v) => {
					let shows = 0;
					let closes = 0;
					let throwing = false;
					const state: MutableState = { accessibility: v.acc, screenRecording: false, automation: {} };
					const deps: GrantDependencies = {
						...baseDeps(state, [], []),
						read: () => {
							if (throwing) throw new Error("read failed");
							return { ...state, automation: {} };
						},
						openUrl: async () => true,
						waitFor: async (granted) => {
							if (v.wait === "reject") throw new Error("wait failed");
							if (v.wait === "readThrows") {
								throwing = true;
								try {
									return granted();
								} finally {
									throwing = false;
								}
							}
							return v.wait === "true";
						},
						print: (t) => {
							if (v.printThrows && (t.startsWith("  Waiting") || t.startsWith("  Watching")))
								throw new Error("EPIPE");
						},
						dragPanel: {
							show: () => {
								shows += 1;
								return {
									close: () => {
										closes += 1;
									},
								};
							},
							reveal: () => {},
						},
					};
					try {
						await grantPermissions(
							{
								mode: v.mode,
								openPanes: true,
								extraAutomationTargets: [],
								helperApp: "/Applications/opencua-mcp.app",
							},
							deps,
						);
					} catch {
						// settled by rejection
					}
					expect(shows).toBeGreaterThan(0);
					expect(closes).toBe(shows);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);
});
