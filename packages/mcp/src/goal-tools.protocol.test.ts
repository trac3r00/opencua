import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AXTreeElement, AppStateOptions, PreflightResult } from "@opencua/core";
import { vi } from "@opencua/test-support";
import { createHarness, jsonPayload, jsonText, observe } from "./protocol-client-harness.js";
import { Deferred, type Effect, FakeGuardedComputer } from "./protocol-test-harness.js";
import type { McpServerOptions } from "./toolset.js";

const root = mkdtempSync(join(tmpdir(), "goal-tools-protocol-"));
type Harness = Awaited<ReturnType<typeof createHarness>>;
const open: Harness[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const harness of open.splice(0)) {
		await harness.close();
	}
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

async function start(
	computer = new FakeGuardedComputer(),
	serverOptions: Partial<McpServerOptions> = {},
): Promise<Harness> {
	const harness = await createHarness(computer, undefined, undefined, {
		serverOptions: {
			toolset: "standard",
			knowledge: { stateDir: mkdtempSync(join(root, "case-")), versionOf: () => "1.0" },
			...serverOptions,
		},
	});
	open.push(harness);
	return harness;
}

function inputEffects(harness: Harness): Effect[] {
	return harness.computer.effects.filter((effect) => effect.kind !== "close");
}

type GoalRow = Record<string, unknown> & { readonly id: string; readonly status: string };

async function runGoals(harness: Harness, args: Record<string, unknown>, signal?: AbortSignal) {
	const result = await harness.client.callTool(
		{ name: "run_goals", arguments: args },
		undefined,
		signal === undefined ? undefined : { signal },
	);
	if (result.isError === true) {
		return { result, payload: undefined, goals: new Map<string, GoalRow>() };
	}
	const payload = jsonPayload(result);
	const rows = payload["goals"];
	if (!Array.isArray(rows)) throw new Error(`no goals in ${jsonText(result).slice(0, 300)}`);
	return { result, payload, goals: new Map(rows.map((row: GoalRow) => [row.id, row])) };
}

function goal(
	id: string,
	checks: readonly Record<string, unknown>[],
	routes: readonly { id: string; steps: readonly unknown[] }[],
	extra: Record<string, unknown> = {},
) {
	return { id, target: "Finder", expect: { checks }, routes, ...extra };
}

const NOTE = { label: "Note", role: "textfield" };
const STATUS = { label: "Status" };
const setNote = (value: string) => ({ id: "direct", steps: [{ type: "set_value", target: NOTE, value }] });

async function verifyValues(harness: Harness, token: string, values: Readonly<Record<string, string>>) {
	const reply = jsonPayload(
		await harness.client.callTool({
			name: "verify_state",
			arguments: {
				app: "Finder",
				observation_token: token,
				checks: Object.entries(values).map(([label, value]) => ({ target: { label }, value })),
			},
		}),
	);
	return reply["verified"];
}

function tokenFor(payload: Record<string, unknown> | undefined, app = "Finder"): string {
	const tokens = payload?.["tokens"];
	const token = typeof tokens === "object" && tokens !== null ? Reflect.get(tokens, app) : undefined;
	if (typeof token !== "string") throw new Error(`no ${app} token in ${JSON.stringify(payload)}`);
	return token;
}

async function until(condition: () => boolean, rounds = 500): Promise<void> {
	for (let round = 0; round < rounds; round += 1) {
		if (condition()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error("condition not reached within the bounded rounds");
}

async function settle(rounds = 50): Promise<void> {
	for (let round = 0; round < rounds; round += 1) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function extraField(id: number, role: string, label: string, actions: readonly string[]): AXTreeElement {
	return {
		id,
		role,
		label,
		value: null,
		frame: { x: 10, y: 130 + id, width: 120, height: 24 },
		actions: [...actions],
		children: [],
	};
}

describe("run_goals preview #given goals some already met #when previewed #then nothing is sent and dependents wait", () => {
	it("skips the met goal, plans the live route, holds its dependent and returns a usable token", async () => {
		const harness = await start();
		const token = await observe(harness);

		const { goals, payload } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")]),
				goal("status", [{ target: STATUS, value: "queued" }], [setNote("never")]),
				goal("after", [{ target: STATUS, value: "done" }], [{ id: "s", steps: [["set_value", STATUS, "done"]] }], {
					depends_on: ["note"],
				}),
			],
		});

		expect(payload?.["mode"]).toBe("preview");
		expect(goals.get("note")).toMatchObject({
			status: "planned",
			route: "direct",
			impact: { actions: 1, scope: "window", risk: ["overwrites_value"] },
		});
		expect(goals.get("status")).toMatchObject({ status: "satisfied", checks: { verified: true, count: 1 } });
		expect(goals.get("after")).toMatchObject({ status: "pending", after: ["note"] });
		expect(inputEffects(harness)).toEqual([]);
		expect(JSON.stringify(payload)).not.toContain("draft");
		expect(await verifyValues(harness, tokenFor(payload), { Note: "draft" })).toBe(true);
	});
});

describe("run_goals execute #given an already met goal #when executed #then it is skipped without input", () => {
	it("reports satisfied and dispatches nothing", async () => {
		const harness = await start();
		const token = await observe(harness);

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("note", [{ target: NOTE, value: "draft" }], [setNote("draft")])],
			execute: true,
		});

		expect(goals.get("note")?.status).toBe("satisfied");
		expect(inputEffects(harness)).toEqual([]);
	});
});

describe("run_goals reads #given goals on one app #when run #then each read answers all it can", () => {
	it("plans two goals on one read and judges the write on the read run_steps ended with", async () => {
		const harness = await start();
		const reads = () => harness.computer.stateCalls;
		const goals = [
			goal("note", [{ target: NOTE, value: "draft" }], [setNote("draft")]),
			goal("status", [{ target: STATUS, value: "done" }], [{ id: "s", steps: [["set_value", STATUS, "done"]] }], {
				depends_on: ["note"],
			}),
		];
		const token = await observe(harness);
		const beforePreview = reads();
		const preview = await runGoals(harness, { targets: [{ app: "Finder", observation_token: token }], goals });
		expect(reads() - beforePreview).toBe(1);
		expect([...preview.goals.values()].map((row) => row.status)).toEqual(["satisfied", "planned"]);

		const beforeRun = reads();
		const run = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: tokenFor(preview.payload) }],
			goals,
			execute: true,
		});
		expect([...run.goals.values()].map((row) => row.status)).toEqual(["satisfied", "verified"]);
		expect(reads() - beforeRun).toBe(3);
		expect(inputEffects(harness)).toEqual([{ kind: "setValue", pid: 1234, id: 21, value: "done" }]);
		expect(await verifyValues(harness, tokenFor(run.payload), { Note: "draft", Status: "done" })).toBe(true);
	});

	it("reads again for a goal planned after a write to another app that shows the same data", async () => {
		const harness = await start();
		const tokens = { finder: await observe(harness), other: await observe(harness, "Other") };
		const { goals } = await runGoals(harness, {
			targets: twoApps(tokens),
			goals: [
				goal("first", [{ target: NOTE, value: "draft" }], [setNote("draft")]),
				{
					...goal("elsewhere", [{ target: NOTE, value: "new" }], [setNote("new")], { depends_on: ["first"] }),
					target: "Other",
				},
				goal(
					"after",
					[{ target: NOTE, value: "draft" }],
					[{ id: "gone", steps: [["click", { label: "Missing" }]] }],
					{
						depends_on: ["elsewhere"],
					},
				),
			],
			execute: true,
		});
		expect(goals.get("elsewhere")?.status).toBe("verified");
		expect(goals.get("after")?.status).toBe("blocked");
	});

	it("reads again for a goal planned after a write on the same app", async () => {
		const harness = await start();
		const { goals } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: await observe(harness) }],
			goals: [
				goal("write", [{ target: NOTE, value: "new" }], [setNote("new")]),
				goal("old", [{ target: NOTE, value: "new" }], [setNote("other")], { depends_on: ["write"] }),
			],
			execute: true,
		});
		expect(goals.get("write")?.status).toBe("verified");
		expect(goals.get("old")?.status).toBe("satisfied");
		expect(inputEffects(harness)).toHaveLength(1);
	});
});

describe("run_goals fallback #given a first route whose write the app ignores #when executed #then only a safe next route follows", () => {
	const press = { id: "press", steps: [{ type: "click", target: { label: "Open" } }] };
	const viaPress = { id: "again", steps: [...press.steps, ...setNote("hello").steps] };

	class IgnoresWrites extends FakeGuardedComputer {
		override valueWriteEffect: "apply" | "ignore" = "ignore";
		override async performAction(pid: number, observedId: number, action: string): Promise<void> {
			await super.performAction(pid, observedId, action);
			this.fieldValues.set(20, "hello");
		}
	}

	async function runNote(
		computer: FakeGuardedComputer,
		routes: Parameters<typeof goal>[2],
		fallback: Record<string, unknown> = { fallback: true },
	) {
		const harness = await start(computer);
		const run = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: await observe(harness) }],
			goals: [goal("note", [{ target: NOTE, value: "hello" }], routes)],
			execute: true,
			...fallback,
		});
		return { kinds: inputEffects(harness).map((effect) => effect.kind), note: run.goals.get("note"), ...run };
	}

	it("runs the next listed route once and reports what was tried", async () => {
		const { kinds, note, payload } = await runNote(new IgnoresWrites(), [setNote("hello"), press]);
		expect(note).toMatchObject({ status: "verified", route: "press", tried: ["direct"], sent: 2 });
		expect(kinds).toEqual(["setValue", "performAction"]);
		expect(tokenFor(payload)).toEqual(expect.any(String));
	});

	it("still follows a write whose outcome read was cut short, once a new read is whole", async () => {
		const computer = new IgnoresWrites();
		computer.onStateCall = () => {
			const wrote = computer.effects.some((effect) => effect.kind === "setValue");
			computer.elementsTruncated = wrote && !cut;
			cut ||= wrote;
		};
		let cut = false;
		const { kinds, note } = await runNote(computer, [setNote("hello"), press]);
		expect(note).toMatchObject({ status: "verified", route: "press", tried: ["direct"], sent: 2 });
		expect(kinds).toEqual(["setValue", "performAction"]);
	});

	it("stays with one route unless the call asks for a fallback", async () => {
		const { kinds, note } = await runNote(new IgnoresWrites(), [setNote("hello"), press], {});
		expect(note).toMatchObject({ status: "unverified", route: "direct", sent: 1 });
		expect(note).not.toHaveProperty("tried");
		expect(kinds).toEqual(["setValue"]);
	});

	it("never resends a write through another route, however that route names the field", async () => {
		const unnamedRole = { id: "plain", steps: [{ type: "set_value", target: { label: "note" }, value: "hello" }] };
		for (const other of [viaPress, unnamedRole]) {
			const { kinds, note } = await runNote(new IgnoresWrites(), [setNote("hello"), other]);
			expect(note).toMatchObject({ status: "unverified", sent: 1 });
			expect(kinds).toEqual(["setValue"]);
		}
	});

	it("does not resend a write to a field that one route names by label and the other by role alone", async () => {
		const byRole = { id: "role", steps: [{ type: "set_value", target: { role: "textfield" }, value: "hello" }] };
		for (const routes of [
			[setNote("hello"), byRole],
			[byRole, setNote("hello")],
		]) {
			const computer = new IgnoresWrites();
			computer.hiddenElementIds.add(21);
			const { kinds, note } = await runNote(computer, routes);
			expect(note).toMatchObject({ status: "unverified", route: routes[0]?.id, sent: 1 });
			expect(kinds).toEqual(["setValue"]);
		}
	});

	it("stops when the write left the text alone but changed whether the field takes one", async () => {
		class LocksField extends IgnoresWrites {
			override async getAppState(pid?: number, options?: AppStateOptions) {
				const state = await super.getAppState(pid, options);
				const valueSettable = !this.effects.some((effect) => effect.kind === "setValue");
				return {
					...state,
					elements: state.elements.map((element) => (element.id === 20 ? { ...element, valueSettable } : element)),
				};
			}
		}
		const { kinds, note } = await runNote(new LocksField(), [setNote("hello"), press]);
		expect(note).toMatchObject({ status: "unverified", route: "direct", sent: 1 });
		expect(kinds).toEqual(["setValue"]);
	});

	it("counts what a fallback sent before a read failed under it", async () => {
		const computer = new FakeGuardedComputer();
		computer.valueWriteEffect = "ignore";
		computer.onStateCall = () => {
			if (computer.effects.some((effect) => effect.kind === "performAction")) {
				computer.stateError = new Error("accessibility read failed");
			}
		};
		const longer = [...press.steps, { type: "set_value", target: STATUS, value: "a" }];
		const { kinds, note } = await runNote(computer, [setNote("hello"), { id: "longer", steps: longer }]);
		expect(kinds).toEqual(["setValue", "performAction"]);
		expect(note).toMatchObject({ status: "failed", route: "longer", tried: ["direct"], sent: 2 });
	});

	it("does not follow a press, whose effect the window may not show", async () => {
		const { kinds, note } = await runNote(new FakeGuardedComputer(), [press]);
		const both = await runNote(new FakeGuardedComputer(), [
			press,
			{ id: "longer", steps: [{ type: "set_value", target: STATUS, value: "a" }, setNote("hello").steps[0]] },
		]);
		expect(note).toMatchObject({ status: "unverified", route: "press" });
		expect(kinds).toEqual(["performAction"]);
		expect(both.note).toMatchObject({ status: "unverified", route: "press", sent: 1 });
		expect(both.kinds).toEqual(["performAction"]);
	});

	it("stops when the first write changed anything in the window", async () => {
		const { kinds, note } = await runNote(new FakeGuardedComputer(), [
			{ id: "wrong", steps: [{ type: "set_value", target: NOTE, value: "hullo" }] },
			press,
		]);
		expect(note).toMatchObject({ status: "unverified", route: "wrong", sent: 1 });
		expect(kinds).toEqual(["setValue"]);
	});

	it("keeps the first route's report when no other route can run", async () => {
		const { kinds, note } = await runNote(new IgnoresWrites(), [
			setNote("hello"),
			{ id: "gone", steps: [{ type: "click", target: { label: "Missing" } }] },
		]);
		expect(note).toMatchObject({ status: "unverified", reason: "outcome_not_met", route: "direct", sent: 1 });
		expect(kinds).toEqual(["setValue"]);
	});
});

describe("run_goals route choice #given a stale, a longer and an unsupported route #when executed #then the live direct route runs", () => {
	for (const writable of [true, false]) {
		it(`requires current AXValue evidence through dispatch (still writable: ${writable})`, async () => {
			class AttributeComputer extends FakeGuardedComputer {
				private probed = false;

				override async getAppState(pid?: number, options?: AppStateOptions) {
					const state = await super.getAppState(pid, options);
					const evidence = options?.probeValueSettable ? { valueSettable: !this.probed || writable } : {};
					if (options?.probeValueSettable) this.probed = true;
					return {
						...state,
						elements: state.elements.map((element) =>
							element.id === 20 ? { ...element, actions: [], ...evidence } : element,
						),
					};
				}
			}
			const computer = new AttributeComputer();
			const harness = await start(computer);
			const token = await observe(harness);
			expect(computer.stateOptions[0]?.probeValueSettable).toBeUndefined();
			const { goals } = await runGoals(harness, {
				targets: [{ app: "Finder", observation_token: token }],
				goals: [goal("note", [{ target: NOTE, value: "edit" }], [setNote("edit")])],
				execute: true,
			});
			if (writable) {
				expect(goals.get("note")?.status).toBe("verified");
				expect(computer.fieldValues.get(20)).toBe("edit");
				expect(computer.stateOptions.at(-1)?.probeValueSettable).toBeUndefined();
			} else {
				expect(goals.get("note")?.["error"]).toMatchObject({ code: "action_not_advertised" });
				expect(inputEffects(harness)).toEqual([]);
			}
		});
	}

	it("resolves a role-qualified control without writing to its same-label sibling", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(extraField(72, "AXButton", "Note", ["AXPress"]));
		const harness = await start(computer);
		const step = { type: "set_value", control: "Note|textfield", value: "edited" };
		const { goals } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: await observe(harness) }],
			goals: [goal("note", [{ target: NOTE, value: "edited" }], [{ id: "named", steps: [step] }])],
			execute: true,
		});
		expect(goals.get("note")?.status).toBe("verified");
		expect(inputEffects(harness)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "edited" }]);
	});

	it("rejects the stale and unconfirmed routes, ranks the longer one lower and sends only the direct write", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(extraField(72, "AXTextField", "Memo", []));
		const harness = await start(computer);
		const token = await observe(harness);

		const { goals, payload } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal(
					"note",
					[{ target: NOTE, value: "hello" }],
					[
						{ id: "stale", steps: [{ type: "set_value", target: { label: "Missing" }, value: "hello" }] },
						{ id: "guess", steps: [{ type: "set_value", target: { label: "Memo" }, value: "hello" }] },
						{
							id: "long",
							steps: [
								{ type: "click", target: { label: "Open" } },
								{ type: "set_value", target: NOTE, value: "hello" },
							],
						},
						setNote("hello"),
					],
				),
			],
			execute: true,
		});

		const note = goals.get("note");
		expect(note).toMatchObject({ status: "verified", route: "direct", sent: 1, checks: { verified: true } });
		expect(note?.["rejected"]).toEqual([
			{ id: "stale", reasons: ["target_not_live", "unavailable"] },
			{ id: "guess", reasons: ["set_value_unconfirmed", "unsupported"] },
			{ id: "long", reasons: ["ranked_lower"] },
		]);
		expect(inputEffects(harness)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "hello" }]);
		expect(await verifyValues(harness, tokenFor(payload), { Note: "hello" })).toBe(true);
	});

	it("blocks a goal whose only route writes an unconfirmed or secure field, and a check on a secure field", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(
			extraField(72, "AXTextField", "Memo", []),
			extraField(73, "AXSecureTextField", "Password", ["AXSetValue"]),
		);
		const harness = await start(computer);
		const token = await observe(harness);

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal("memo", [{ target: NOTE, value: "x" }], [{ id: "m", steps: [["set_value", { label: "Memo" }, "x"]] }]),
				goal(
					"secret",
					[{ target: NOTE, value: "y" }],
					[{ id: "p", steps: [["set_value", { label: "Password" }, "y"]] }],
				),
				goal("checked", [{ target: { label: "Password" }, value: "z" }], [setNote("z")]),
			],
			execute: true,
		});

		expect(goals.get("memo")).toMatchObject({
			status: "blocked",
			reason: "no_live_route",
			rejected: [{ id: "m", reasons: ["set_value_unconfirmed", "unsupported"] }],
		});
		expect(goals.get("secret")).toMatchObject({
			status: "blocked",
			reason: "no_live_route",
			rejected: [{ id: "p", reasons: ["secure_target", "unsupported"] }],
		});
		expect(goals.get("checked")).toMatchObject({ status: "blocked", reason: "secure_check" });
		expect(inputEffects(harness)).toEqual([]);
	});

	it("blocks a check that names two controls instead of trusting the best match", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(extraField(74, "AXTextField", "Status", ["AXSetValue"]));
		const harness = await start(computer);
		const token = await observe(harness);

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("status", [{ target: STATUS, value: "queued" }], [setNote("x")])],
			execute: true,
		});

		expect(goals.get("status")).toMatchObject({ status: "blocked", reason: "ambiguous_check" });
		expect(inputEffects(harness)).toEqual([]);
	});
});

function twoApps(tokens: { readonly finder: string; readonly other: string }) {
	return [
		{ app: "Finder", observation_token: tokens.finder },
		{ app: "Other", observation_token: tokens.other },
	];
}

const pidsOf = (harness: Harness) => harness.computer.preflightExpected.map((observation) => observation.pid);

describe("run_goals scheduling #given goals on two apps #when executed #then dependencies, processes and resources order them", () => {
	it("runs a dependent only after the goal it waits for verified", async () => {
		const harness = await start();
		const tokens = { finder: await observe(harness), other: await observe(harness, "Other") };

		const { goals, payload } = await runGoals(harness, {
			targets: twoApps(tokens),
			goals: [
				goal("later", [{ target: NOTE, value: "second" }], [setNote("second")], { depends_on: ["other", "first"] }),
				goal("first", [{ target: NOTE, value: "first" }], [setNote("first")]),
				{
					id: "other",
					target: "Other",
					expect: { checks: [{ target: STATUS, value: "o" }] },
					routes: [{ id: "s", steps: [["set_value", STATUS, "o"]] }],
				},
			],
			execute: true,
		});

		for (const id of ["later", "first", "other"]) expect(goals.get(id)?.status).toBe("verified");
		const effects = inputEffects(harness);
		const at = (pid: number, value: string) =>
			effects.findIndex((effect) => effect.kind === "setValue" && effect.pid === pid && effect.value === value);
		expect(effects).toHaveLength(3);
		expect(at(1234, "second")).toBeGreaterThan(at(5678, "o"));
		expect(at(1234, "second")).toBeGreaterThan(at(1234, "first"));
		expect(Object.keys(Reflect.get(payload ?? {}, "tokens") ?? {}).sort()).toEqual(["Finder", "Other"]);
	});

	it("lets goals on two background apps overlap in their own lanes", async () => {
		const harness = await start();
		const tokens = { finder: await observe(harness), other: await observe(harness, "Other") };
		const gate = new Deferred<PreflightResult>();
		harness.computer.preflightGate = gate;

		const running = runGoals(harness, {
			targets: twoApps(tokens),
			goals: [
				goal("note", [{ target: NOTE, value: "a" }], [setNote("a")]),
				{
					id: "status",
					target: "Other",
					expect: { checks: [{ target: STATUS, value: "b" }] },
					routes: [{ id: "s", steps: [["set_value", STATUS, "b"]] }],
				},
			],
			execute: true,
		});
		await until(() => new Set(pidsOf(harness)).size === 2);
		gate.resolve({ ok: true });
		const { goals } = await running;

		expect(goals.get("note")?.status).toBe("verified");
		expect(goals.get("status")?.status).toBe("verified");
	});

	it("keeps goals naming one resource apart even on different apps", async () => {
		const harness = await start();
		const tokens = { finder: await observe(harness), other: await observe(harness, "Other") };
		const gate = new Deferred<PreflightResult>();
		harness.computer.preflightGate = gate;

		const running = runGoals(harness, {
			targets: twoApps(tokens),
			goals: [
				goal("note", [{ target: NOTE, value: "a" }], [setNote("a")], { resources: ["doc"] }),
				{
					id: "status",
					target: "Other",
					resources: ["doc"],
					expect: { checks: [{ target: STATUS, value: "b" }] },
					routes: [{ id: "s", steps: [["set_value", STATUS, "b"]] }],
				},
			],
			execute: true,
		});
		await until(() => pidsOf(harness).length === 1);
		await settle();
		expect(pidsOf(harness)).toHaveLength(1);
		gate.resolve({ ok: true });
		const { goals } = await running;

		expect(goals.get("note")?.status).toBe("verified");
		expect(goals.get("status")?.status).toBe("verified");
		expect(new Set(pidsOf(harness)).size).toBe(2);
	});
});

describe("run_goals outcomes #given a changed app or a wrong outcome #when executed #then nothing unverified unlocks a dependent", () => {
	it("re-reads before acting, so a control gone since the preview blocks the goal and nothing is sent", async () => {
		const harness = await start();
		const token = await observe(harness);
		const request = {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")])],
		};
		const preview = await runGoals(harness, request);
		expect(preview.goals.get("note")?.status).toBe("planned");

		harness.computer.elementLabelOverrides.set(20, "Remark");
		const { goals } = await runGoals(harness, {
			...request,
			targets: [{ app: "Finder", observation_token: tokenFor(preview.payload) }],
			execute: true,
		});

		expect(goals.get("note")).toMatchObject({
			status: "blocked",
			reason: "no_live_route",
			rejected: [{ id: "direct", reasons: ["target_not_live", "unavailable"] }],
		});
		expect(inputEffects(harness)).toEqual([]);
	});

	it("reports a wrong outcome as unverified, blocks its dependent and still finishes independent work", async () => {
		const harness = await start();
		const tokens = { finder: await observe(harness), other: await observe(harness, "Other") };

		const { goals } = await runGoals(harness, {
			targets: twoApps(tokens),
			goals: [
				goal("wrong", [{ target: NOTE, value: "hello" }], [setNote("hullo")]),
				goal("after", [{ target: NOTE, value: "next" }], [setNote("next")], { depends_on: ["wrong"] }),
				{
					id: "other",
					target: "Other",
					expect: { checks: [{ target: STATUS, value: "o" }] },
					routes: [{ id: "s", steps: [["set_value", STATUS, "o"]] }],
				},
			],
			execute: true,
		});

		expect(goals.get("wrong")).toMatchObject({
			status: "unverified",
			reason: "outcome_not_met",
			sent: 1,
			checks: { verified: false },
		});
		expect(goals.get("after")).toMatchObject({
			status: "blocked",
			reason: "dependency_not_succeeded",
			after: ["wrong"],
		});
		expect(goals.get("other")?.status).toBe("verified");
		const sent: Effect[] = [
			{ kind: "setValue", pid: 1234, id: 20, value: "hullo" },
			{ kind: "setValue", pid: 5678, id: 21, value: "o" },
		];
		expect(inputEffects(harness)).toEqual(expect.arrayContaining(sent));
		expect(inputEffects(harness)).toHaveLength(2);
		expect(JSON.stringify(goals.get("wrong"))).not.toContain("hullo");
	});

	it("blocks a goal whose token was already spent, sending nothing and naming the target as stale", async () => {
		const harness = await start();
		const token = await observe(harness);
		await verifyValues(harness, token, { Note: "draft" });

		const { goals, payload } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")]),
				goal("status", [{ target: STATUS, value: "x" }], [{ id: "s", steps: [["set_value", STATUS, "x"]] }]),
			],
			execute: true,
		});

		expect(goals.get("note")).toMatchObject({
			status: "blocked",
			reason: "stale_token",
			error: { code: "STALE_REF" },
		});
		expect(goals.get("status")).toMatchObject({ status: "blocked", reason: "no_current_token" });
		expect(payload?.["tokens"]).toEqual({});
		expect(payload?.["stale"]).toEqual(["Finder"]);
		expect(inputEffects(harness)).toEqual([]);
	});
});

const INVALID_PLANS: readonly (readonly [string, (token: string) => Record<string, unknown>])[] = [
	[
		"an unknown dependency",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [setNote("x")], { depends_on: ["ghost"] })],
		}),
	],
	[
		"a dependency cycle",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal("a", [{ target: NOTE, value: "x" }], [setNote("x")], { depends_on: ["b"] }),
				goal("b", [{ target: NOTE, value: "y" }], [setNote("y")], { depends_on: ["a"] }),
			],
		}),
	],
	[
		"a duplicate goal id",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal("a", [{ target: NOTE, value: "x" }], [setNote("x")]),
				goal("a", [{ target: NOTE, value: "y" }], [setNote("y")]),
			],
		}),
	],
	[
		"a typing step",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [{ id: "t", steps: [["type_text", "x"]] }])],
		}),
	],
	[
		"a bare element id",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [{ id: "i", steps: [["set_value", "20", "x"]] }])],
		}),
	],
	[
		"a click at coordinates",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [{ id: "c", steps: [{ type: "click", x: 5, y: 5 }] }])],
		}),
	],
	[
		"a substring target",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal(
					"a",
					[{ target: NOTE, value: "x" }],
					[{ id: "c", steps: [{ type: "set_value", target: { label_contains: "No" }, value: "x" }] }],
				),
			],
		}),
	],
	[
		"a window title as evidence",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				{
					id: "a",
					target: "Finder",
					expect: { window_title: "Done", checks: [{ target: NOTE, value: "x" }] },
					routes: [setNote("x")],
				},
			],
		}),
	],
	[
		"a malformed step in a later route of a later goal",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal("a", [{ target: NOTE, value: "x" }], [setNote("x")]),
				goal(
					"b",
					[{ target: STATUS, value: "y" }],
					[
						{ id: "ok", steps: [["set_value", STATUS, "y"]] },
						{ id: "bad", steps: [{ type: "set_value", target: STATUS }] },
					],
				),
			],
			execute: true,
		}),
	],
	[
		"a route that starts with a wait",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal(
					"a",
					[{ target: NOTE, value: "x" }],
					[{ id: "w", steps: [{ type: "wait_for", target: NOTE }, ["set_value", NOTE, "x"]] }],
				),
			],
		}),
	],
	...(
		[
			["a press on a button named by role alone", { type: "click", target: { role: "button" } }],
			["a press on a field named by role alone", { type: "click", target: { role: "textarea" } }],
			["a write to a role that is no text field", { type: "set_value", target: { role: "slider" }, value: "x" }],
			["a write to a target without label or role", { type: "set_value", target: {}, value: "x" }],
			[
				"a write to a field named by role alone after a click",
				{ type: "click", target: { label: "Open" } },
				{ type: "set_value", target: { role: "textarea" }, value: "x" },
			],
		] as const
	).map(
		([name, ...steps]) =>
			[
				name,
				(token: string) => ({
					targets: [{ app: "Finder", observation_token: token }],
					goals: [goal("a", [{ target: NOTE, value: "x" }], [{ id: "r", steps }])],
				}),
			] as const,
	),
	[
		"a goal naming no target",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [{ ...goal("a", [{ target: NOTE, value: "x" }], [setNote("x")]), target: "Other" }],
		}),
	],
	[
		"two names for one process",
		(token) => ({
			targets: [
				{ app: "Finder", observation_token: token },
				{ app: "1234", observation_token: token },
			],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [setNote("x")])],
		}),
	],
	[
		"a press named as a secondary action",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [
				goal(
					"a",
					[{ target: NOTE, value: "x" }],
					[{ id: "p", steps: [["perform_secondary_action", { label: "Open" }, "AXPress"]] }],
				),
			],
		}),
	],
	[
		"an out-of-range parallelism",
		(token) => ({
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [setNote("x")])],
			max_parallel: 9,
		}),
	],
];

describe("run_goals validation #given an invalid plan #when called #then it is refused whole before any read or input", () => {
	for (const [name, plan] of INVALID_PLANS) {
		it(`refuses ${name}, sends nothing and leaves the token unspent`, async () => {
			const harness = await start();
			const token = await observe(harness);
			const readsBefore = harness.computer.stateCalls;

			const { result } = await runGoals(harness, { ...plan(token), execute: true });

			expect(result.isError).toBe(true);
			expect(jsonText(result)).toContain("run_goals");
			expect(harness.computer.stateCalls).toBe(readsBefore);
			expect(inputEffects(harness)).toEqual([]);
			expect(await verifyValues(harness, token, { Note: "draft" })).toBe(true);
		});
	}
});

describe("run_goals cancellation #given a request cancelled while its first goal waits #when it resumes #then nothing further is sent", () => {
	it("halts the running goal before its input and never starts its dependent", async () => {
		const harness = await start();
		const token = await observe(harness);
		const gate = new Deferred<PreflightResult>();
		harness.computer.preflightGate = gate;
		const controller = new AbortController();

		const running = runGoals(
			harness,
			{
				targets: [{ app: "Finder", observation_token: token }],
				goals: [
					goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")]),
					goal(
						"status",
						[{ target: STATUS, value: "done" }],
						[{ id: "s", steps: [["set_value", STATUS, "done"]] }],
						{
							depends_on: ["note"],
						},
					),
				],
				execute: true,
			},
			controller.signal,
		);
		const settled = running.then(
			() => "answered",
			() => "cancelled",
		);
		await until(() => harness.computer.preflightExpected.length === 1);
		controller.abort();
		await settle();
		gate.resolve({ ok: true });

		expect(await settled).toBe("cancelled");
		const after = await observe(harness);
		expect(inputEffects(harness)).toEqual([]);
		expect(harness.computer.preflightExpected).toHaveLength(1);
		expect(await verifyValues(harness, after, { Note: "draft", Status: "queued" })).toBe(true);
	});
});

describe("run_goals profiles #given each toolset and reply style #when listed and called #then only standard and full offer it, with one answer shape", () => {
	it("is not offered by lean", async () => {
		const harness = await start(undefined, { toolset: "lean" });
		const names = (await harness.client.listTools()).tools.map((tool) => tool.name);
		const token = await observe(harness);

		const { result } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("a", [{ target: NOTE, value: "x" }], [setNote("x")])],
			execute: true,
		});

		expect(names).not.toContain("run_goals");
		expect(result.isError).toBe(true);
		expect(inputEffects(harness)).toEqual([]);
	});

	for (const [toolset, replies] of [
		["standard", "compact"],
		["standard", "verbose"],
		["full", "compact"],
	] as const) {
		it(`answers the same statuses in ${toolset} with ${replies} replies`, async () => {
			const harness = await start(undefined, { toolset, replies });
			const token = await observe(harness);

			const { goals, payload } = await runGoals(harness, {
				targets: [{ app: "Finder", observation_token: token }],
				goals: [
					goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")]),
					goal("status", [{ target: STATUS, value: "queued" }], [setNote("never")]),
				],
				execute: true,
			});

			expect(goals.get("note")).toMatchObject({ status: "verified", route: "direct", sent: 1 });
			expect(goals.get("status")?.status).toBe("satisfied");
			expect(inputEffects(harness)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "hello" }]);
			expect(await verifyValues(harness, tokenFor(payload), { Note: "hello", Status: "queued" })).toBe(true);
		});
	}
});

describe("run_goals workload #given a fixed form where one field already holds #when done by run_steps and by run_goals #then both end verified and run_goals sends less", () => {
	it("reaches the same verified state with one write instead of two", async () => {
		const wanted = { Note: "hello", Status: "queued" };
		const steps = await start();
		const stepsReply = jsonPayload(
			await steps.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: await observe(steps),
					steps: [
						["set_value", NOTE, wanted.Note],
						["set_value", STATUS, wanted.Status],
					],
					expect: { checks: Object.entries(wanted).map(([label, value]) => ({ target: { label }, value })) },
				},
			}),
		);
		const goals = await start();
		const goalsReply = await runGoals(goals, {
			targets: [{ app: "Finder", observation_token: await observe(goals) }],
			goals: Object.entries(wanted).map(([label, value]) =>
				goal(label, [{ target: { label }, value }], [{ id: "set", steps: [["set_value", { label }, value]] }]),
			),
			execute: true,
		});

		expect(inputEffects(steps)).toHaveLength(2);
		expect(inputEffects(goals)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "hello" }]);
		const stepsToken = stepsReply["observation_token"];
		if (typeof stepsToken !== "string") throw new Error("run_steps returned no token");
		expect(await verifyValues(steps, stepsToken, wanted)).toBe(true);
		expect(await verifyValues(goals, tokenFor(goalsReply.payload), wanted)).toBe(true);
	});
});

describe("run_goals ownership #given an app a worker holds #when run_goals is pointed at it #then it does not cross the worker's lane", () => {
	it("refuses to act with the worker's token and sends nothing", async () => {
		const harness = await start(undefined, { toolset: "full" });
		const assigned: unknown = JSON.parse(
			jsonText(
				await harness.client.callTool({
					name: "manage_workers",
					arguments: { op: "assign", assignments: [{ worker_id: "one", task: "edit note", app: "Finder" }] },
				}),
			),
		);
		const worker = Array.isArray(assigned) ? assigned[0] : undefined;
		const token =
			typeof worker === "object" && worker !== null ? Reflect.get(worker, "observation_token") : undefined;
		if (typeof token !== "string") throw new Error(`no worker token in ${JSON.stringify(assigned).slice(0, 300)}`);

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")])],
			execute: true,
		});

		expect(goals.get("note")).toMatchObject({
			status: "blocked",
			reason: "refused",
			error: { code: "APP_OWNED_BY_WORKER" },
		});
		expect(inputEffects(harness)).toEqual([]);
		const own = await harness.client.callTool({
			name: "run_worker",
			arguments: { worker_id: "one", observation_token: token, steps: [["set_value", "20", "mine"]] },
		});
		expect(own.isError).not.toBe(true);
		expect(inputEffects(harness)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "mine" }]);
	});
});

const RECIPIENT = { label: "Recipient", role: "AXTextField" };
const OPENED: Effect = { kind: "performAction", pid: 5678, id: 9, action: "AXPress" };

function lateControl(
	id: number,
	actions: readonly string[] = ["AXSetValue"],
	extra: Partial<AXTreeElement> = {},
	role = "AXTextField",
	label = "Recipient",
): AXTreeElement {
	return { ...extraField(id, role, label, actions), ...extra };
}

/** The app changes its tree once the first input has gone out, as a click that opens a form does. */
function onceInputWent(computer: FakeGuardedComputer, change: () => void): void {
	let changed = false;
	computer.onStateCall = () => {
		if (!changed && computer.effects.some((effect) => effect.kind !== "close")) {
			changed = true;
			change();
		}
	};
}

/** Mirrors writes to late fields into their elements, which the plain fake keeps only for Note and Status. */
function reflectWrites(computer: FakeGuardedComputer, before?: () => void): void {
	const previous = computer.onStateCall;
	computer.onStateCall = (call) => {
		before?.();
		previous?.(call);
		for (const element of computer.extraElements) {
			const written = computer.fieldValues.get(element.id);
			if (written !== undefined) element.value = written;
		}
	};
}

function fillAfterOpen(steps: readonly unknown[], check: Record<string, unknown> = RECIPIENT) {
	return {
		id: "send",
		target: "Other",
		expect: { checks: [{ target: check, value: "ana" }] },
		routes: [{ id: "named", steps }],
	};
}

const OPEN_THEN_FILL = [
	{ type: "click", target: { label: "Open" } },
	{ type: "set_value", target: RECIPIENT, value: "ana" },
];

async function runLate(computer: FakeGuardedComputer, replies: "compact" | "verbose", goals: readonly unknown[]) {
	const harness = await start(computer, { replies });
	const token = await observe(harness, "Other");
	const run = await runGoals(harness, {
		targets: [{ app: "Other", observation_token: token }],
		goals,
		execute: true,
	});
	return { harness, ...run };
}

const UNSAFE_LATE: readonly (readonly [string, string, (computer: FakeGuardedComputer) => void, readonly unknown[]])[] =
	[
		[
			"a secure field",
			"secure_target",
			(computer) => computer.extraElements.push(lateControl(90, ["AXSetValue"], { secure: true })),
			OPEN_THEN_FILL,
		],
		[
			"a field named for a credential",
			"secure_target",
			(computer) =>
				computer.extraElements.push(lateControl(90, ["AXSetValue"], {}, "AXTextField", "Recipient password")),
			[
				{ type: "click", target: { label: "Open" } },
				{ type: "set_value", target: { label: "Recipient password", role: "AXTextField" }, value: "ana" },
			],
		],
		[
			"two fields of that name",
			"ambiguous_target",
			(computer) => computer.extraElements.push(lateControl(90), lateControl(91)),
			OPEN_THEN_FILL,
		],
		[
			"a field without AXSetValue",
			"set_value_unconfirmed",
			(computer) => computer.extraElements.push(lateControl(90, [])),
			OPEN_THEN_FILL,
		],
		[
			"a field in a read that skipped descendants",
			"incomplete_read",
			(computer) => {
				computer.extraElements.push(lateControl(90));
				computer.elementsTruncated = true;
			},
			OPEN_THEN_FILL,
		],
		[
			"a button without AXPress (no pointer fallback)",
			"action_not_advertised",
			(computer) => computer.extraElements.push(lateControl(90, [], {}, "AXButton", "Send")),
			[
				{ type: "click", target: { label: "Open" } },
				{ type: "click", target: { label: "Send" } },
			],
		],
		[
			"a secondary action outside the confirmed action map",
			"action_not_advertised",
			(computer) => computer.extraElements.push(lateControl(90, ["AXPress", "AXRaise"], {}, "AXButton", "Card")),
			[{ type: "click", target: { label: "Open" } }, ["perform_secondary_action", { label: "Card" }, "AXRaise"]],
		],
	];

const LATE_CREDENTIALS = ["API Key", "Token", "인증번호", "Verification code"].map(
	(label): (typeof UNSAFE_LATE)[number] => [
		`the newly revealed ${label} field`,
		"secure_target",
		(computer) => computer.extraElements.push(lateControl(90, ["AXSetValue"], {}, "AXTextField", label)),
		[
			{ type: "click", target: { label: "Open" } },
			{ type: "set_value", target: { label, role: "AXTextField" }, value: "ana" },
		],
	],
);

describe("run_goals dispatch admission #given a later control that shows up only after a click #when executed #then a goal step acts only on one exact, supported, non-secure control of the read it resolved in", () => {
	for (const replies of ["compact", "verbose"] as const) {
		for (const [name, code, appear, steps] of [...UNSAFE_LATE, ...LATE_CREDENTIALS]) {
			it(`keeps the first click but sends nothing to ${name} (${replies})`, async () => {
				const computer = new FakeGuardedComputer();
				onceInputWent(computer, () => appear(computer));

				const { harness, goals, payload } = await runLate(computer, replies, [
					fillAfterOpen(steps, { label: "Open" }),
				]);

				expect(inputEffects(harness)).toEqual([OPENED]);
				expect(goals.get("send")).toMatchObject({
					status: "failed",
					reason: "partial_run",
					sent: 1,
					error: { code },
				});
				expect(JSON.stringify(payload)).not.toContain("ana");
			});
		}

		it(`writes a late field that is the one supported match (${replies})`, async () => {
			const computer = new FakeGuardedComputer();
			onceInputWent(computer, () => computer.extraElements.push(lateControl(90)));
			reflectWrites(computer);

			const { harness, goals, payload } = await runLate(computer, replies, [fillAfterOpen(OPEN_THEN_FILL)]);

			expect(goals.get("send")).toMatchObject({ status: "verified", route: "named", sent: 2 });
			expect(inputEffects(harness)).toEqual([OPENED, { kind: "setValue", pid: 5678, id: 90, value: "ana" }]);
			const after = jsonPayload(
				await harness.client.callTool({
					name: "verify_state",
					arguments: {
						app: "Other",
						observation_token: tokenFor(payload, "Other"),
						checks: [{ target: RECIPIENT, value: "ana" }],
					},
				}),
			);
			expect(after["verified"]).toBe(true);
		});

		it(`refuses a field that was the one match when planned and is one of two after the click (${replies})`, async () => {
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(lateControl(90));
			onceInputWent(computer, () => computer.extraElements.push(lateControl(91)));

			const { harness, goals } = await runLate(computer, replies, [
				fillAfterOpen(OPEN_THEN_FILL, { label: "Open" }),
			]);

			expect(inputEffects(harness)).toEqual([OPENED]);
			expect(goals.get("send")).toMatchObject({
				status: "failed",
				reason: "partial_run",
				sent: 1,
				error: { code: "ambiguous_target" },
			});
		});
	}

	it("refuses the first step when its field turned secure between the plan's read and the dispatch read", async () => {
		const computer = new FakeGuardedComputer();
		const field = lateControl(90);
		computer.extraElements.push(field);
		const harness = await start(computer);
		const token = await observe(harness, "Other");
		const planRead = computer.stateCalls + 1;
		computer.onStateCall = (call) => {
			if (call > planRead) field.secure = true;
		};

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Other", observation_token: token }],
			goals: [fillAfterOpen([{ type: "set_value", target: RECIPIENT, value: "ana" }], { label: "Open" })],
			execute: true,
		});

		expect(inputEffects(harness)).toEqual([]);
		expect(goals.get("send")).toMatchObject({ status: "failed", sent: 0, error: { code: "secure_target" } });
	});

	it("judges the re-match after a stale control too, so a press refused as stale is not resent to one of two controls", async () => {
		class StaleOnce extends FakeGuardedComputer {
			stale = true;
			override async performAction(pid: number, observedId: number, action: string): Promise<void> {
				if (this.stale) {
					this.stale = false;
					this.extraElements.push(lateControl(92, ["AXPress"], {}, "AXButton", "Open"));
					throw new Error(`element ${observedId} is now AXButton "Open", not the observed control; re-observe`);
				}
				await super.performAction(pid, observedId, action);
			}
		}
		const computer = new StaleOnce();
		const harness = await start(computer);
		const token = await observe(harness, "Other");

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Other", observation_token: token }],
			goals: [fillAfterOpen([{ type: "click", target: { label: "Open" } }], { label: "Status" })],
			execute: true,
		});

		expect(computer.stale).toBe(false);
		expect(inputEffects(harness)).toEqual([]);
		expect(goals.get("send")).toMatchObject({ status: "failed", error: { code: "ambiguous_target" } });
	});

	it("rejects a secondary action the action map does not confirm when planning the first step", async () => {
		const computer = new FakeGuardedComputer();
		computer.elementActions.set(9, ["AXPress", "AXRaise"]);
		const harness = await start(computer);
		const token = await observe(harness, "Other");

		const { goals } = await runGoals(harness, {
			targets: [{ app: "Other", observation_token: token }],
			goals: [fillAfterOpen([["perform_secondary_action", { label: "Open" }, "AXRaise"]], { label: "Open" })],
			execute: true,
		});

		expect(goals.get("send")).toMatchObject({
			status: "blocked",
			reason: "no_live_route",
			rejected: [{ id: "named", reasons: ["action_not_advertised", "unsupported"] }],
		});
		expect(inputEffects(harness)).toEqual([]);
	});
});

describe("run_goals unlabelled field #given a text area the app leaves without a label #when named by role alone #then it is used only while it is the one such field", () => {
	const BODY = { role: "textarea" };
	const body = (id = 90) => lateControl(id, ["AXSetValue"], { label: null, value: "old" }, "AXTextArea");
	const caption = (text: string) => lateControl(95, [], { label: null, value: text }, "AXStaticText");
	const write = { type: "set_value", target: BODY, value: "ana" };

	async function fill(computer: FakeGuardedComputer) {
		reflectWrites(computer);
		const harness = await start(computer);
		const token = await observe(harness, "Other");
		return { harness, ...(await runGoals(harness, plan(token))) };
	}
	const plan = (token: string, check: Record<string, unknown> = BODY) => ({
		targets: [{ app: "Other", observation_token: token }],
		goals: [fillAfterOpen([write], check)],
		execute: true,
	});

	it("writes and verifies it once, then reports it satisfied, with learned names and without", async () => {
		for (const learning of ["on", "off"]) {
			vi.stubEnv("OPENCUA_LEARNING", learning);
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(body(), caption("Page 1 of 1"));
			const { harness, goals, payload } = await fill(computer);
			expect(goals.get("send")).toMatchObject({ status: "verified", route: "named", sent: 1 });
			const again = await runGoals(harness, plan(tokenFor(payload, "Other")));
			expect(again.goals.get("send")).toMatchObject({ status: "satisfied" });
			expect(inputEffects(harness)).toEqual([{ kind: "setValue", pid: 5678, id: 90, value: "ana" }]);
		}
	});

	it("blocks a value check on a field the plan's read does not show, though a click would reveal one", async () => {
		const computer = new FakeGuardedComputer();
		onceInputWent(computer, () =>
			computer.extraElements.push(lateControl(90, [], { label: null, value: "ana" }, "AXTextArea")),
		);
		const { harness, goals } = await runLate(computer, "compact", [
			fillAfterOpen([{ type: "click", target: { label: "Open" } }], BODY),
		]);
		expect(goals.get("send")).toMatchObject({ status: "blocked", reason: "target_not_live" });
		expect(inputEffects(harness)).toEqual([]);
	});

	it("blocks it when a second one is there or the read is incomplete", async () => {
		for (const [reason, change] of [
			["ambiguous_check", (computer: FakeGuardedComputer) => computer.extraElements.push(body(91))],
			["incomplete_read", (computer: FakeGuardedComputer) => Object.assign(computer, { elementsTruncated: true })],
		] as const) {
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(body());
			change(computer);
			const { harness, goals } = await fill(computer);
			expect(goals.get("send")).toMatchObject({ status: "blocked", reason });
			expect(inputEffects(harness)).toEqual([]);
		}
	});

	it("blocks it beside a caption that names a credential, as a check and as a write", async () => {
		for (const text of ["API Key", "비밀번호"]) {
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(body(), caption(text));
			const { harness, goals, payload } = await fill(computer);
			expect(goals.get("send")).toMatchObject({ status: "blocked", reason: "secure_check" });
			const other = await runGoals(harness, plan(tokenFor(payload, "Other"), { label: "Open" }));
			expect(inputEffects(harness)).toEqual([]);
			expect(JSON.stringify(other.goals.get("send"))).not.toContain(text);
		}
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(body(), caption("API Key"));
		const harness = await start(computer);
		const { goals } = await runGoals(harness, {
			targets: [{ app: "Other", observation_token: await observe(harness, "Other") }],
			goals: [{ ...fillAfterOpen([write]), expect: { checks: [{ target: STATUS, value: "sent" }] } }],
			execute: true,
		});
		expect(goals.get("send")).toMatchObject({
			status: "blocked",
			reason: "no_live_route",
			rejected: [{ id: "named", reasons: expect.arrayContaining(["secure_target"]) }],
		});
		expect(inputEffects(harness)).toEqual([]);
	});

	const secret = () => lateControl(91, ["AXPress"], { label: null, value: "6274", secure: true }, "AXTextArea");
	it.each([
		[
			"a credential caption",
			"old",
			(computer: FakeGuardedComputer) => computer.extraElements.push(caption("API Key")),
		],
		["a hidden second field", "6274", (computer: FakeGuardedComputer) => computer.extraElements.push(secret())],
		[
			"a hidden second field in a cut read",
			"6274",
			(computer: FakeGuardedComputer) => {
				computer.extraElements.push(secret());
				computer.elementsTruncated = true;
			},
		],
	] as const)(
		"answers a right and a wrong guess alike when %s shows up after the click",
		async (_name, right, reveal) => {
			const replies: unknown[] = [];
			for (const guess of [right, "wrong"]) {
				const computer = new FakeGuardedComputer();
				computer.extraElements.push(body());
				const done = lateControl(96, ["AXPress"], {}, "AXButton", "Done");
				onceInputWent(computer, () => {
					reveal(computer);
					computer.extraElements.push(done);
				});
				const harness = await start(computer);
				const press = { type: "click", target: { label: "Open" } };
				const { goals } = await runGoals(harness, {
					targets: [{ app: "Other", observation_token: await observe(harness, "Other") }],
					goals: [
						{
							...fillAfterOpen([press]),
							expect: {
								checks: [
									{ target: BODY, value: guess },
									{ target: { label: "Done" }, exists: true },
								],
							},
						},
					],
					execute: true,
				});
				replies.push(goals.get("send"));
			}
			expect(replies[1]).toMatchObject({ status: "unverified", reason: "secure_check", sent: 1 });
			expect(replies[0]).toEqual(replies[1]);
		},
	);

	it("learns the same from a right and a wrong guess at a hidden second field", async () => {
		const maps: unknown[] = [];
		for (const guess of ["6274", "wrong"]) {
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(body());
			computer.onStateCall = () => {
				const pressed = computer.effects.some((effect) => effect.kind === "performAction");
				if (pressed && computer.extraElements.length === 1) computer.extraElements.push(secret());
			};
			const harness = await start(computer);
			const { goals } = await runGoals(harness, {
				targets: [{ app: "Other", observation_token: await observe(harness, "Other") }],
				goals: [
					fillAfterOpen(
						[
							{ type: "set_value", target: NOTE, value: "x" },
							{ type: "click", target: { label: "Open" } },
						],
						BODY,
					),
				].map((entry) => ({ ...entry, expect: { checks: [{ target: BODY, value: guess }] } })),
				execute: true,
			});
			expect(goals.get("send")).toMatchObject({ status: "unverified", reason: "secure_check", sent: 2 });
			const seen = await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Other", profile: "fast", action_goal: "Open Note" },
			});
			maps.push(jsonPayload(seen)["action_map"]);
		}
		expect(maps[0]).toBeDefined();
		expect(maps[0]).toEqual(maps[1]);
	});

	it("learns the same from previews that guess right and wrong at a hidden field", async () => {
		const maps: unknown[] = [];
		for (const guess of ["6274", "wrong"]) {
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(secret());
			const harness = await start(computer);
			const ran = await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Other",
					observation_token: await observe(harness, "Other"),
					steps: [
						{ type: "set_value", target: NOTE, value: "x" },
						{ type: "click", target: { label: "Open" } },
					],
				},
			});
			const { goals } = await runGoals(harness, {
				targets: [{ app: "Other", observation_token: jsonPayload(ran)["observation_token"] }],
				goals: [{ ...fillAfterOpen([write]), expect: { checks: [{ target: BODY, value: guess }] } }],
			});
			expect(goals.get("send")).toMatchObject({ status: "blocked", reason: "secure_check" });
			const seen = await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Other", profile: "fast", action_goal: "Open Note" },
			});
			maps.push(jsonPayload(seen)["action_map"]);
		}
		expect(maps[0]).toBeDefined();
		expect(maps[0]).toEqual(maps[1]);
	});

	it("sends no fallback for either guess when a hidden second field shows on one read of the wait only", async () => {
		const replies: unknown[] = [];
		for (const guess of ["6274", "wrong"]) {
			const computer = new FakeGuardedComputer();
			computer.valueWriteEffect = "ignore";
			computer.extraElements.push(body());
			let reads = 0;
			computer.onStateCall = () => {
				if (!computer.effects.some((effect) => effect.kind === "setValue")) return;
				reads += 1;
				if (reads === 1) computer.extraElements.push(secret());
				else if (reads === 2) computer.extraElements.splice(1, 1);
			};
			const harness = await start(computer);
			const { goals } = await runGoals(harness, {
				targets: [{ app: "Other", observation_token: await observe(harness, "Other") }],
				goals: [
					{
						...fillAfterOpen([]),
						expect: { checks: [{ target: BODY, value: guess }], timeout_ms: 500 },
						routes: [
							{ id: "write", steps: [{ type: "set_value", target: NOTE, value: "x" }] },
							{ id: "press", steps: [{ type: "click", target: { label: "Open" } }] },
						],
					},
				],
				execute: true,
				fallback: true,
			});
			expect(inputEffects(harness).map((effect) => effect.kind)).toEqual(["setValue"]);
			replies.push(goals.get("send"));
		}
		expect(replies[0]).toMatchObject({ status: "unverified", reason: "secure_check", sent: 1 });
		expect(replies[0]).toEqual(replies[1]);
	});

	it("sends nothing when a second field or a credential caption shows up after the plan's read", async () => {
		for (const [code, late] of [
			["ambiguous_target", body(91)],
			["secure_target", caption("API Key")],
		] as const) {
			const computer = new FakeGuardedComputer();
			computer.extraElements.push(body());
			const harness = await start(computer);
			const token = await observe(harness, "Other");
			const planRead = computer.stateCalls + 1;
			computer.onStateCall = (call) => {
				if (call === planRead + 1) computer.extraElements.push(late);
			};
			const { goals } = await runGoals(harness, plan(token));
			expect(goals.get("send")).toMatchObject({ status: "failed", sent: 0, error: { code } });
			expect(inputEffects(harness)).toEqual([]);
		}
	});
});

describe("run_goals errors #given a read or an action that fails with app text in its message #when executed #then the reply carries a fixed message, never that text", () => {
	const SECRET = "hunter2-4111111111111111";

	it("does not relay the text of a failing press", async () => {
		const computer = new FakeGuardedComputer();
		computer.performActionError = new Error(`press refused while the field showed ${SECRET} unquoted`);
		const harness = await start(computer);
		const token = await observe(harness, "Other");

		const { goals, payload, result } = await runGoals(harness, {
			targets: [{ app: "Other", observation_token: token }],
			goals: [fillAfterOpen([{ type: "click", target: { label: "Open" } }], { label: "Status" })],
			execute: true,
		});

		expect(goals.get("send")?.status).toBe("failed");
		expect(jsonText(result)).not.toContain("hunter2");
		expect(JSON.stringify(payload)).not.toContain("4111");
	});

	it("does not relay the text of a failing read", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await start(computer);
		const token = await observe(harness, "Other");
		computer.stateError = new Error(`read failed at ${SECRET} unquoted`);

		const { goals, result } = await runGoals(harness, {
			targets: [{ app: "Other", observation_token: token }],
			goals: [fillAfterOpen([{ type: "click", target: { label: "Open" } }], { label: "Status" })],
			execute: true,
		});

		expect(goals.get("send")?.status).toBe("blocked");
		expect(jsonText(result)).not.toContain("hunter2");
		expect(inputEffects(harness)).toEqual([]);
	});
});

describe("run_goals identity #given the observed window changed before the call #when executed #then it fails closed", () => {
	it("blocks with context_changed, issues no token for the new window and sends nothing", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.windowId = 72;

		const { goals, payload } = await runGoals(harness, {
			targets: [{ app: "Finder", observation_token: token }],
			goals: [goal("note", [{ target: NOTE, value: "hello" }], [setNote("hello")])],
			execute: true,
		});

		expect(goals.get("note")).toMatchObject({ status: "blocked", reason: "context_changed" });
		expect(payload?.["tokens"]).toEqual({});
		expect(inputEffects(harness)).toEqual([]);
	});
});
