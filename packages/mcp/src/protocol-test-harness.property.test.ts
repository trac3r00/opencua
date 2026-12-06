import { describe, expect, it, mock } from "bun:test";
import type {
	AXTreeElement,
	AppState,
	AppStateOptions,
	ClipboardWriteInput,
	DragOptions,
	ScrollOptions,
} from "@opencua/core";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { Effect, FakeGuardedComputer as FakeType } from "./protocol-test-harness.js";

mock.module("@opencua/core", () => ({ currentInputScope: () => undefined, UrlBlockedError: class extends Error {} }));
const { FakeGuardedComputer, Deferred } = await import("./protocol-test-harness.js");

function element(id: number, children: number[]): AXTreeElement {
	return {
		id,
		role: "AXGroup",
		label: null,
		value: null,
		frame: { x: 0, y: 0, width: 1, height: 1 },
		actions: [],
		children,
	};
}

function withList(computer: FakeType, rows: number, visibleRows: number): void {
	computer.scrollList = {
		rows: Array.from({ length: rows }, (_, index) => `row ${index}`),
		visibleRows,
		virtualized: false,
	};
}

describe("protocol-test-harness properties", () => {
	it.failing(
		"#given any synthetic rows, scroll list and extra elements #when getAppState reads the tree #then every element id is unique (invariant inv-1478)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					rows: gen.int(0, 150),
					list: gen.int(-1, 10),
					extra: gen.array(gen.pick([9, 20, 21, 100, 150, 200, 201, 205, 300]), { max: 3 }),
				}),
				async (value) => {
					const computer = new FakeGuardedComputer();
					computer.syntheticRowCount = value.rows;
					if (value.list >= 0) {
						withList(computer, value.list, 3);
					}
					for (const id of value.extra) {
						computer.extraElements.push(element(id, []));
					}
					const state = await computer.getAppState(1234);
					const ids = state.elements.map((entry) => entry.id);
					expect(new Set(ids).size).toBe(ids.length);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given any sequence of inputs and other calls with inputError sometimes set #when each synthetic input runs #then it adds one targetedInput and one effect in order and Deferred resolves once (invariant inv-1484)",
		async () => {
			const inputs = [
				"click",
				"rightClick",
				"middleClick",
				"doubleClick",
				"drag",
				"type",
				"key",
				"move",
				"scroll",
			] as const;
			const others = ["performAction", "setValue", "invokeMenu", "writeClipboard", "close"] as const;
			const run = await forAllAsync(
				gen.record({
					steps: gen.array(gen.record({ method: gen.pick([...inputs, ...others]), errorBefore: gen.bool(0.3) }), {
						max: 12,
					}),
					extraResolves: gen.int(1, 4),
				}),
				async (value) => {
					const computer = new FakeGuardedComputer();
					const inputEffects = new Set<Effect>();
					for (const step of value.steps) {
						const point = { x: 1, y: 2 };
						const targetedBefore = computer.targetedInputs.length;
						const effectsBefore = computer.effects.length;
						if (step.errorBefore) {
							computer.inputError = new Error("input failed");
						}
						const isInput = (inputs as readonly string[]).includes(step.method);
						try {
							switch (step.method) {
								case "click":
									await computer.click(point);
									break;
								case "rightClick":
									await computer.rightClick(point);
									break;
								case "middleClick":
									await computer.middleClick(point);
									break;
								case "doubleClick":
									await computer.doubleClick(point);
									break;
								case "drag":
									await computer.drag({} as DragOptions);
									break;
								case "type":
									await computer.type("hi");
									break;
								case "key":
									await computer.key("a");
									break;
								case "move":
									await computer.move(point);
									break;
								case "scroll":
									await computer.scroll({} as ScrollOptions);
									break;
								case "performAction":
									await computer.performAction(1234, 9, "AXPress");
									break;
								case "setValue":
									await computer.setValue(1234, 20, "v");
									break;
								case "invokeMenu":
									await computer.invokeMenu(1234, ["File"]);
									break;
								case "writeClipboard":
									computer.writeClipboard({} as ClipboardWriteInput);
									break;
								case "close":
									await computer.close();
									break;
							}
						} catch {
							computer.inputError = undefined;
						}
						computer.inputError = undefined;
						if (isInput) {
							expect(computer.targetedInputs.length).toBe(targetedBefore + 1);
							expect(computer.effects.length).toBe(effectsBefore + 1);
							const last = computer.effects.at(-1);
							if (last !== undefined) {
								inputEffects.add(last);
							}
						}
					}
					expect(computer.targetedInputs.map((entry) => entry.effect)).toEqual(
						computer.effects.filter((effect) => inputEffects.has(effect)),
					);
					const deferred = new Deferred<number>();
					deferred.resolve(1);
					for (let i = 0; i < value.extraResolves; i += 1) {
						expect(() => deferred.resolve(2)).toThrow();
					}
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given a fixed scroll list #when page scrolls and scrollElementIntoView calls run in any order #then scrollOffset stays an integer within the last page (invariant inv-1477)", async () => {
		const run = await forAllAsync(
			gen.record({
				rows: gen.int(0, 30),
				visible: gen.int(1, 10),
				steps: gen.array(gen.tuple(gen.pick(["up", "down", "into"] as const), gen.int(0, 40)), { max: 20 }),
			}),
			async (value) => {
				const computer = new FakeGuardedComputer();
				computer.scrollIntoViewAdvertised = true;
				withList(computer, value.rows, value.visible);
				const last = Math.max(0, value.rows - value.visible);
				for (const [kind, offset] of value.steps) {
					if (kind === "up") {
						await computer.performAction(1234, 200, "AXScrollUpByPage");
					} else if (kind === "down") {
						await computer.performAction(1234, 200, "AXScrollDownByPage");
					} else {
						await computer.scrollElementIntoView(1234, 201 + Math.min(offset, value.rows + 5));
					}
					expect(Number.isInteger(computer.scrollOffset)).toBe(true);
					expect(computer.scrollOffset).toBeGreaterThanOrEqual(0);
					expect(computer.scrollOffset).toBeLessThanOrEqual(last);
				}
			},
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given extra elements forming trees, shared children and dangling children #when getAppState reads a subtree #then ids are 0..n-1, children resolve and subtreeIds is a bijection (invariant inv-1479)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					nodes: gen.array(gen.array(gen.int(0, 7), { max: 4 }), { max: 6 }),
					root: gen.int(0, 7),
				}),
				async (value) => {
					const computer = new FakeGuardedComputer();
					const n = value.nodes.length;
					value.nodes.forEach((targets, i) => {
						const children = targets.filter((to) => to > i).map((to) => (to < n ? 1000 + to : 1999));
						computer.extraElements.push(element(1000 + i, children));
					});
					const state = await computer.getAppState(1234, { subtreeOf: 1000 + value.root });
					const count = state.elements.length;
					state.elements.forEach((entry, index) => {
						expect(entry.id).toBe(index);
						for (const child of entry.children) {
							expect(child >= 0 && child < count).toBe(true);
						}
					});
					const ids = computer["subtreeIds"];
					const keys = [...(ids?.keys() ?? [])].sort((a, b) => a - b);
					expect(keys).toEqual(Array.from({ length: count }, (_, index) => index));
					expect(new Set(ids?.values() ?? []).size).toBe(count);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a subtree read #when performAction or setValue receives an observed id #then it acts on the original element it named and never on another original id (invariant inv-1480)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					rows: gen.int(0, 5),
					root: gen.pick([200, 9, 20, 21]),
					observed: gen.oneOf(gen.int(0, 11), gen.pick([9, 20, 21, 200, 201])),
				}),
				async (value) => {
					const reference = new FakeGuardedComputer();
					withList(reference, value.rows, 3);
					const fullIds = new Set((await reference.getAppState(1234)).elements.map((entry) => entry.id));
					const computer = new FakeGuardedComputer();
					withList(computer, value.rows, 3);
					await computer.getAppState(1234, { subtreeOf: value.root });
					const expected = computer["subtreeIds"]?.get(value.observed);
					await computer.performAction(1234, value.observed, "AXPress");
					const action = computer.effects.at(-1);
					await computer.setValue(1234, value.observed, "x");
					const write = computer.effects.at(-1);
					for (const effect of [action, write]) {
						const id = effect !== undefined && "id" in effect ? effect.id : undefined;
						if (expected !== undefined) {
							expect(id).toBe(expected);
						} else {
							expect(id !== undefined && fullIds.has(id)).toBe(false);
						}
					}
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given every combination of read options after no read, a full read or a skipped read #when getAppState answers #then treeSkipped, treeOmitted and elements agree and the observation holds the walked ids (invariant inv-1482)", async () => {
		const bools = [false, true] as const;
		const priors = ["none", "full", "skipped"] as const;
		const options = (
			tree: boolean,
			diffOnly: boolean,
			probe: boolean,
			visibleOnly: boolean,
			subtree: boolean,
		): AppStateOptions => ({
			includeAccessibilityTree: tree,
			diffOnly,
			probe,
			visibleOnly,
			...(subtree ? { subtreeOf: 9 } : {}),
		});
		const results = new Map<string, { state: AppState; observed: number[] | undefined; walked: number[] }>();
		const prepare = async (prior: (typeof priors)[number]): Promise<FakeType> => {
			const computer = new FakeGuardedComputer();
			withList(computer, 4, 2);
			if (prior === "full") {
				await computer.getAppState(1234);
			} else if (prior === "skipped") {
				await computer.getAppState(1234, { includeAccessibilityTree: false });
			}
			return computer;
		};
		for (const prior of priors) {
			for (const tree of bools) {
				for (const diffOnly of bools) {
					for (const probe of bools) {
						for (const visibleOnly of bools) {
							for (const subtree of bools) {
								const computer = await prepare(prior);
								const state = await computer.getAppState(
									1234,
									options(tree, diffOnly, probe, visibleOnly, subtree),
								);
								const twin = await prepare(prior);
								const walkedState = await twin.getAppState(
									1234,
									options(tree, false, probe, visibleOnly, subtree),
								);
								const observation = probe || !tree ? undefined : computer.getInputObservation(1234);
								results.set([prior, tree, diffOnly, probe, visibleOnly, subtree].join(","), {
									state,
									observed:
										observation === undefined
											? undefined
											: [...observation.observedElementIds].sort((a, b) => a - b),
									walked: walkedState.elements.map((entry) => entry.id).sort((a, b) => a - b),
								});
							}
						}
					}
				}
			}
		}
		const run = exhaustive(
			[priors, bools, bools, bools, bools, bools],
			(prior, tree, diffOnly, probe, visibleOnly, subtree) => {
				const result = results.get([prior, tree, diffOnly, probe, visibleOnly, subtree].join(","));
				expect(result).toBeDefined();
				if (result === undefined) return;
				if (result.state.treeSkipped === true) {
					expect(result.state.elements.length).toBe(0);
					expect(result.state.treeOmitted).toBeUndefined();
				}
				if (result.state.treeOmitted === true) {
					expect(result.state.elements.length).toBe(0);
				}
				if (result.observed !== undefined) {
					expect(result.observed).toEqual(result.walked);
				}
			},
		);
		expect(run.cases).toBe(96);
	});
});
