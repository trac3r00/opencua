import { expect, it, mock } from "bun:test";
import { type Gen, forAll, forAllAsync } from "@opencua/test-support";
import type { AXUIElementRef } from "./macos-ffi/accessibility.js";
import type { MenuAccessibility } from "./macos-menu.js";

const unavailable = (): never => {
	throw new Error("native call not allowed in tests");
};

mock.module("./macos-ffi/koffi.js", () => ({
	koffi: { load: () => ({ func: () => unavailable }), pointer: () => ({}), opaque: () => ({}) },
}));
mock.module("./macos-ffi/accessibility.js", () => ({
	copyAttributeValue: unavailable,
	createApplicationElement: unavailable,
	performAction: unavailable,
	releaseAXElement: unavailable,
	setAttributeValue: unavailable,
	windowIdOf: unavailable,
}));
mock.module("./macos-ffi/corefoundation.js", () => ({
	cfArrayLength: unavailable,
	cfArrayValueAt: unavailable,
	cfBooleanTrue: unavailable,
	cfRelease: unavailable,
	cfRetain: unavailable,
	fromCFBoolean: unavailable,
	fromCFNumber: unavailable,
	fromCFString: unavailable,
	isCFBoolean: unavailable,
	isCFNumber: unavailable,
	isCFString: unavailable,
}));
mock.module("./stale-file-panels.js", () => ({ staleFilePanels: () => [] }));

const { findMenuKeyEquivalent, invokeMenu, pressMenuItem, waitForKeyEquivalentEnabled } = await import(
	"./macos-menu.js"
);

interface MenuNode {
	readonly role: string;
	readonly title: string | null;
	readonly enabled?: boolean;
	readonly actions?: readonly string[];
	readonly children?: readonly MenuNode[];
	readonly cmdChar?: string;
}

interface Performed {
	readonly node: MenuNode;
	readonly action: string;
}

interface FakeOptions {
	readonly performFails?: (node: MenuNode, action: string) => boolean;
	readonly delayFailsAt?: number;
	readonly faultMethod?: string;
	readonly faultAt?: number;
}

interface Fake {
	readonly accessibility: MenuAccessibility;
	readonly performed: Performed[];
	readonly attempted: Performed[];
	readonly issued: AXUIElementRef[];
	readonly releases: Map<AXUIElementRef, number>;
}

function fakeAccessibility(menuBar: MenuNode, options: FakeOptions = {}): Fake {
	const application: MenuNode = { role: "AXApplication", title: null };
	const nodes = new Map<AXUIElementRef, MenuNode>();
	const releases = new Map<AXUIElementRef, number>();
	const issued: AXUIElementRef[] = [];
	const performed: Performed[] = [];
	const attempted: Performed[] = [];
	const calls = new Map<string, number>();
	let delays = 0;
	const tick = (method: string): void => {
		const count = (calls.get(method) ?? 0) + 1;
		calls.set(method, count);
		if (options.faultMethod === method && options.faultAt === count) {
			throw new Error("fault");
		}
	};
	const hand = (node: MenuNode): AXUIElementRef => {
		const ref = { serial: issued.length } as unknown as AXUIElementRef;
		nodes.set(ref, node);
		issued.push(ref);
		return ref;
	};
	const nodeOf = (ref: AXUIElementRef): MenuNode => {
		const node = nodes.get(ref);
		if (node === undefined) {
			throw new Error("unknown element");
		}
		return node;
	};
	const accessibility: MenuAccessibility = {
		createApplication: () => hand(application),
		elementAttribute: (element, attribute) => {
			tick("elementAttribute");
			return nodeOf(element) === application && attribute === "AXMenuBar" ? hand(menuBar) : null;
		},
		copyChildren: (element) => {
			tick("copyChildren");
			return (nodeOf(element).children ?? []).map((child) => hand(child));
		},
		stringAttribute: (element, attribute) => {
			tick("stringAttribute");
			const node = nodeOf(element);
			if (attribute === "AXRole") return node.role;
			if (attribute === "AXTitle") return node.title;
			if (attribute === "AXMenuItemCmdChar") return node.cmdChar ?? null;
			return null;
		},
		booleanAttribute: (element, attribute) => {
			tick("booleanAttribute");
			const node = nodeOf(element);
			if (attribute === "AXEnabled") return node.enabled ?? null;
			if (attribute === "AXFrontmost") return true;
			return null;
		},
		numberAttribute: () => {
			tick("numberAttribute");
			return null;
		},
		actionNames: (element) => {
			tick("actionNames");
			return [...(nodeOf(element).actions ?? [])];
		},
		perform: (element, action) => {
			tick("perform");
			const node = nodeOf(element);
			attempted.push({ node, action });
			if (options.performFails?.(node, action) === true) {
				throw new Error("x");
			}
			performed.push({ node, action });
		},
		release: (element) => {
			releases.set(element, (releases.get(element) ?? 0) + 1);
		},
		windows: () => [],
		windowId: () => undefined,
		makeMain: () => false,
		delay: async () => {
			delays += 1;
			if (options.delayFailsAt === delays) {
				throw new Error("delay failed");
			}
		},
	};
	return { accessibility, performed, attempted, issued, releases };
}

function withMenu(children: readonly MenuNode[]): MenuNode[] {
	return children.length > 0 ? [{ role: "AXMenu", title: null, children }] : [];
}

interface LeafSpec {
	readonly title: string | null;
	readonly sub: readonly (string | null)[];
}
interface BarSpec {
	readonly title: string | null;
	readonly leaves: readonly LeafSpec[];
}
interface TreeSpec {
	readonly bars: readonly BarSpec[];
	readonly target: number;
}

const KEY_TITLES: readonly (string | null)[] = [null, "", " ", "Save", "Save ", " Save", "Open", "\u00a0Close", "Open"];

const treeSpec: Gen<TreeSpec> = (random) => {
	const title = (): string | null => random.pick(KEY_TITLES);
	const bars = Array.from({ length: random.int(1, 3) }, () => ({
		title: random.pick<string | null>(["File", "Edit", " View", "Edit", null]),
		leaves: Array.from({ length: random.int(1, 3) }, () => ({
			title: title(),
			sub: random.bool(0.3) ? Array.from({ length: random.int(1, 2) }, () => title()) : [],
		})),
	}));
	return { bars, target: random.int(0, 20) };
};

function buildKeyTree(spec: TreeSpec): { readonly bar: MenuNode; readonly target: MenuNode } {
	const total = spec.bars.reduce(
		(sum, bar) => sum + bar.leaves.reduce((inner, leaf) => inner + 1 + leaf.sub.length, 0),
		0,
	);
	const chosen = spec.target % total;
	let counter = 0;
	let target: MenuNode | undefined;
	const make = (title: string | null, children: readonly MenuNode[]): MenuNode => {
		const isTarget = counter === chosen;
		counter += 1;
		const node: MenuNode = {
			role: "AXMenuItem",
			title,
			enabled: true,
			actions: ["AXPress"],
			children: withMenu(children),
			...(isTarget ? { cmdChar: "K" } : {}),
		};
		if (isTarget) target = node;
		return node;
	};
	const bar: MenuNode = {
		role: "AXMenuBar",
		title: null,
		children: spec.bars.map((barSpec) => ({
			role: "AXMenuBarItem",
			title: barSpec.title,
			actions: ["AXPress"],
			children: withMenu(
				barSpec.leaves.map((leaf) =>
					make(
						leaf.title,
						leaf.sub.map((subTitle) => make(subTitle, [])),
					),
				),
			),
		})),
	};
	if (target === undefined) {
		throw new Error("no target built");
	}
	return { bar, target };
}

it("#given a menu item carrying a key equivalent #when findMenuKeyEquivalent returns its path #then pressMenuItem resolves that path to the same item (invariant inv-894)", () => {
	const run = forAll(
		treeSpec,
		(spec) => {
			const { bar, target } = buildKeyTree(spec);
			const found = findMenuKeyEquivalent(1, "k", ["cmd"], fakeAccessibility(bar).accessibility);
			expect(found).toBeDefined();
			if (found === undefined) return;
			const fake = fakeAccessibility(bar);
			pressMenuItem(1, found.path, fake.accessibility);
			expect(fake.performed.length).toBe(1);
			expect(fake.performed[0]?.node).toBe(target);
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

it("refuses a same-titled replacement that no longer owns the observed shortcut", () => {
	const bars = [{ title: "File", leaves: ["Open", "Save"].map((title) => ({ title, sub: [] })) }];
	const before = fakeAccessibility(buildKeyTree({ bars, target: 0 }).bar);
	const found = findMenuKeyEquivalent(1, "k", ["cmd"], before.accessibility);
	if (found === undefined) throw new Error("missing shortcut");
	const after = fakeAccessibility(buildKeyTree({ bars, target: 1 }).bar);
	expect(() => pressMenuItem(1, found.path, after.accessibility)).toThrow("no longer matches");
	expect(after.attempted).toEqual([]);
});

interface PaddedSpec {
	readonly bars: readonly string[];
	readonly leaves: readonly string[];
	readonly barIndex: number;
	readonly leafIndex: number;
}

const BAR_TITLES: readonly string[] = ["File", " Edit", "View ", "\u00a0Go"];
const LEAF_TITLES: readonly string[] = ["Open", "Save ", "\u00a0Close", " Print", "Quit"];

const paddedSpec: Gen<PaddedSpec> = (random) => {
	const chosenBars = BAR_TITLES.filter(() => random.bool());
	const bars = chosenBars.length > 0 ? chosenBars : [random.pick(BAR_TITLES)];
	const chosenLeaves = LEAF_TITLES.filter(() => random.bool());
	const leaves = chosenLeaves.length > 0 ? chosenLeaves : [random.pick(LEAF_TITLES)];
	return { bars, leaves, barIndex: random.int(0, bars.length - 1), leafIndex: random.int(0, leaves.length - 1) };
};

it("#given menu items with unique whitespace padded titles #when invokeMenu is given the exact titles #then the item is reached and pressed (invariant inv-895)", async () => {
	const run = await forAllAsync(
		paddedSpec,
		async (spec) => {
			let target: MenuNode | undefined;
			const bar: MenuNode = {
				role: "AXMenuBar",
				title: null,
				children: spec.bars.map((barTitle, barIndex) => ({
					role: "AXMenuBarItem",
					title: barTitle,
					actions: ["AXPress"],
					children: withMenu(
						spec.leaves.map((leafTitle, leafIndex) => {
							const node: MenuNode = {
								role: "AXMenuItem",
								title: leafTitle,
								enabled: true,
								actions: ["AXPress"],
							};
							if (barIndex === spec.barIndex && leafIndex === spec.leafIndex) target = node;
							return node;
						}),
					),
				})),
			};
			const path = [spec.bars[spec.barIndex] ?? "", spec.leaves[spec.leafIndex] ?? ""];
			const fake = fakeAccessibility(bar);
			await invokeMenu(1, path, fake.accessibility);
			if (target === undefined) throw new Error("no target built");
			expect(fake.performed[fake.performed.length - 1]?.node).toBe(target);
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

it("prefers the exact padded title even when its trimmed spelling names another command", async () => {
	const { bar, target } = buildKeyTree({
		bars: [{ title: "File", leaves: ["Save", "Save "].map((title) => ({ title, sub: [] })) }],
		target: 1,
	});
	const fake = fakeAccessibility(bar);
	await invokeMenu(1, ["File", "Save "], fake.accessibility);
	expect(fake.performed[0]?.node).toBe(target);
});

type Operation = "invoke" | "press" | "find" | "wait";

interface LeakSpec {
	readonly tree: TreeSpec;
	readonly operation: Operation;
	readonly path: readonly string[];
	readonly faultMethod: string;
	readonly faultAt: number;
}

const leakSpec: Gen<LeakSpec> = (random, size) => ({
	tree: treeSpec(random, size),
	operation: random.pick<Operation>(["invoke", "press", "find", "wait"]),
	path: random.pick<readonly string[]>([
		["File", "Open"],
		["Edit", "Save"],
		["File"],
		["Edit", "Missing"],
		[" View", "Open"],
	]),
	faultMethod: random.pick(["stringAttribute", "copyChildren", "perform", "actionNames", "elementAttribute", "none"]),
	faultAt: random.int(1, 15),
});

it.failing(
	"#given a counting fake with an injected fault #when any menu entry point returns or throws #then every handed out element is released exactly once (invariant inv-896)",
	async () => {
		const run = await forAllAsync(
			leakSpec,
			async (spec) => {
				const { bar } = buildKeyTree(spec.tree);
				const fake = fakeAccessibility(bar, { faultMethod: spec.faultMethod, faultAt: spec.faultAt });
				const call = async (): Promise<unknown> => {
					if (spec.operation === "invoke") return await invokeMenu(1, spec.path, fake.accessibility);
					if (spec.operation === "press") return pressMenuItem(1, spec.path, fake.accessibility);
					if (spec.operation === "find") return findMenuKeyEquivalent(1, "k", ["cmd"], fake.accessibility);
					return await waitForKeyEquivalentEnabled(1, "k", ["cmd"], fake.accessibility);
				};
				await call().catch(() => undefined);
				const unbalanced = fake.issued
					.map((ref, index) => ({ index, count: fake.releases.get(ref) ?? 0 }))
					.filter((entry) => entry.count !== 1);
				expect(unbalanced).toEqual([]);
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	},
);

interface PressSpec {
	readonly bar: string;
	readonly extras: readonly string[];
	readonly nested: boolean;
}

const pressSpec: Gen<PressSpec> = (random) => ({
	bar: random.pick(["File", "Edit", "Format"]),
	extras: ["Close", "Save", "Print"].filter(() => random.bool()),
	nested: random.bool(),
});

it("#given a resolvable enabled leaf whose perform throws #when invokeMenu runs a path of two or more segments #then the rejection is an invoke_menu failure naming the hop (invariant inv-897)", async () => {
	const run = await forAllAsync(
		pressSpec,
		async (spec) => {
			const leaf: MenuNode = { role: "AXMenuItem", title: "Open", enabled: true, actions: ["AXPress"] };
			const extras = spec.extras.map((title): MenuNode => ({ role: "AXMenuItem", title, actions: ["AXPress"] }));
			const inner: MenuNode[] = spec.nested
				? [
						{ role: "AXMenuItem", title: "Sub", actions: ["AXPress"], children: withMenu([leaf, ...extras]) },
						...extras,
					]
				: [leaf, ...extras];
			const bar: MenuNode = {
				role: "AXMenuBar",
				title: null,
				children: [{ role: "AXMenuBarItem", title: spec.bar, actions: ["AXPress"], children: withMenu(inner) }],
			};
			const path = spec.nested ? [spec.bar, "Sub", "Open"] : [spec.bar, "Open"];
			const fake = fakeAccessibility(bar, { performFails: () => true });
			let message = "";
			try {
				await invokeMenu(1, path, fake.accessibility);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message.startsWith("invoke_menu:")).toBe(true);
			expect(message).toContain(`path segment ${path.length - 1}`);
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

const FAILURES = ["none", "notFound", "disabled", "noAction", "performThrows", "delayThrows"] as const;
type Failure = (typeof FAILURES)[number];

interface ChainSpec {
	readonly length: number;
	readonly leafAction: string;
	readonly failure: Failure;
	readonly hop: number;
	readonly cancelFails: boolean;
}

const chainSpec: Gen<ChainSpec> = (random) => {
	const length = random.int(1, 4);
	return {
		length,
		leafAction: random.pick(["AXPress", "AXPick"]),
		failure: random.pick(FAILURES),
		hop: random.int(0, length - 1),
		cancelFails: random.bool(),
	};
};

it("#given a menu chain with a failure injected at one hop #when invokeMenu rejects #then an opened menu is cancelled and an unclosable one is reported (invariant inv-898)", async () => {
	const run = await forAllAsync(
		chainSpec,
		async (spec) => {
			const chain: MenuNode[] = [];
			let next: MenuNode | undefined;
			for (let index = spec.length - 1; index >= 0; index -= 1) {
				const isLeaf = index === spec.length - 1;
				const node: MenuNode = {
					role: index === 0 ? "AXMenuBarItem" : "AXMenuItem",
					title: `M${index}`,
					enabled: !(spec.failure === "disabled" && spec.hop === index),
					actions:
						spec.failure === "noAction" && spec.hop === index ? [] : isLeaf ? [spec.leafAction] : ["AXPress"],
					children:
						next === undefined
							? []
							: withMenu([next, { role: "AXMenuItem", title: "Other", actions: ["AXPress"] }]),
				};
				chain.unshift(node);
				next = node;
			}
			const bar: MenuNode = {
				role: "AXMenuBar",
				title: null,
				children: [...chain.slice(0, 1), { role: "AXMenuBarItem", title: "Other", actions: ["AXPress"] }],
			};
			const path = chain.map((node, index) =>
				spec.failure === "notFound" && spec.hop === index ? "Missing" : (node.title ?? ""),
			);
			const failing = chain[spec.hop];
			const fake = fakeAccessibility(bar, {
				performFails: (node, action) =>
					(spec.failure === "performThrows" && node === failing && action !== "AXCancel") ||
					(spec.cancelFails && action === "AXCancel"),
				...(spec.failure === "delayThrows" ? { delayFailsAt: spec.hop + 1 } : {}),
			});
			let message: string | undefined;
			try {
				await invokeMenu(1, path, fake.accessibility);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			if (message === undefined) return;
			const openMenu = chain[0]?.children?.[0];
			const nonFinal = new Set(chain.slice(0, -1));
			const hopPerformed = fake.performed.some((entry) => entry.action !== "AXCancel" && nonFinal.has(entry.node));
			const cancels = fake.attempted.filter((entry) => entry.action === "AXCancel");
			if (hopPerformed) {
				expect(cancels.some((entry) => entry.node === openMenu)).toBe(true);
				if (!fake.performed.some((entry) => entry.action === "AXCancel")) {
					expect(
						message.endsWith("; the menu it opened could not be closed, so the app may stay busy until Escape"),
					).toBe(true);
				}
			} else {
				expect(cancels).toEqual([]);
			}
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});
