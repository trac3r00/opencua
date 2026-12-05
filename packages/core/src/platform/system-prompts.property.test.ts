import { afterEach, describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { ListedWindow } from "./macos-ffi/window-list.js";
import {
	classifySystemPrompts,
	currentSystemPrompts,
	setSystemPromptWindowSourceForTesting,
} from "./system-prompts.js";

const KNOWN_OWNERS = [
	"universalAccessAuthWarn",
	"SecurityAgent",
	"coreautha",
	"UserNotificationCenter",
	"CoreServicesUIAgent",
];

const ownerGen: Gen<string> = gen.oneOf(gen.pick(KNOWN_OWNERS), gen.pick(KNOWN_OWNERS), gen.string());

const edgeGen: Gen<number> = gen.oneOf(
	gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 19, 19.999, 20, 20.5, 1e9]),
	gen.float(-100, 2000),
);

const windowGen: Gen<ListedWindow> = gen.map(
	gen.tuple(
		gen.int(-5, 100000),
		gen.int(-5, 100000),
		gen.int(-10, 30),
		ownerGen,
		gen.string(),
		gen.float(-5000, 5000),
		gen.float(-5000, 5000),
		edgeGen,
		edgeGen,
	),
	([id, ownerPid, layer, ownerName, title, x, y, width, height]): ListedWindow => ({
		id,
		ownerPid,
		layer,
		ownerName,
		title,
		bounds: { x, y, width, height },
	}),
);

const windowsGen: Gen<ListedWindow[]> = gen.array(windowGen, { max: 200 });

afterEach(() => {
	setSystemPromptWindowSourceForTesting(undefined);
});

describe("system-prompts properties", () => {
	it.failing(
		"#given any listed windows including NaN and infinite bounds #when classified #then every prompt has finite bounds of at least the minimum edge (invariant inv-1030)",
		() => {
			const run = forAll(
				windowsGen,
				(windows) =>
					classifySystemPrompts(windows).every(
						(prompt) =>
							Number.isFinite(prompt.bounds.width) &&
							Number.isFinite(prompt.bounds.height) &&
							prompt.bounds.width >= 20 &&
							prompt.bounds.height >= 20,
					),
				{ cases: 300 },
			);
			expect(run.cases).toBe(300);
		},
	);

	it("#given any well typed window list including the empty one #when classified #then it never throws (invariant inv-1031)", () => {
		const run = forAll(
			windowsGen,
			(windows) => {
				const prompts = classifySystemPrompts(windows);
				return Array.isArray(prompts) && prompts.length <= windows.length;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given a window source that returns undefined or a list #when current prompts are read #then it never throws and undefined yields none (invariant inv-1032)", () => {
		const run = forAll(
			gen.tuple(gen.bool(0.4), windowsGen),
			([unreadable, windows]) => {
				setSystemPromptWindowSourceForTesting(() => (unreadable ? undefined : windows));
				const prompts = currentSystemPrompts();
				if (unreadable) return prompts.length === 0;
				return prompts.length <= windows.length;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});
});
