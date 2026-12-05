import { describe, expect, it, mock } from "bun:test";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

type Listener = (message: unknown) => void;

const listeners: Listener[] = [];
let pendingDone: ((message: Record<string, unknown>) => void) | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

mock.module("node:worker_threads", () => ({
	isMainThread: false,
	parentPort: {
		on: (event: string, listener: Listener): void => {
			if (event === "message") {
				listeners.push(listener);
			}
		},
		postMessage: (message: unknown): void => {
			if (isRecord(message) && message["type"] === "done" && pendingDone !== undefined) {
				const resolve = pendingDone;
				pendingDone = undefined;
				resolve(message);
			}
		},
	},
}));

await import("./script-worker.js");

function run(code: string): Promise<Record<string, unknown>> {
	return new Promise<Record<string, unknown>>((resolve) => {
		pendingDone = (message) => {
			const outcome = message["outcome"];
			resolve(isRecord(outcome) ? outcome : {});
		};
		for (const listener of listeners) {
			listener({ type: "run", code });
		}
	});
}

async function runAll(codes: readonly string[]): Promise<Record<string, unknown>[]> {
	const outcomes: Record<string, unknown>[] = [];
	for (const code of codes) {
		outcomes.push(await run(code));
	}
	return outcomes;
}

const elementTarget: Gen<unknown> = gen.oneOf<unknown>(
	gen.int(0, 1_000_000),
	gen.string({ min: 1, max: 8 }),
	gen.constant<unknown>({ role: "AXButton" }),
	gen.constant<unknown>({ label: "OK", index: 2 }),
);

const unrelatedOptions: Gen<unknown> = (random, size) => {
	if (random.bool(0.2)) {
		return undefined;
	}
	const options: Record<string, unknown> = {};
	const candidates: readonly (readonly [string, Gen<unknown>])[] = [
		["modifiers", gen.constant<unknown>(["cmd"])],
		["clickCount", gen.int(-1, 3)],
		["prefix", gen.string({ max: 4 })],
		["suffix", gen.string({ max: 4 })],
		["mouseButton", gen.pick<unknown>(["left", "right"])],
		["selection", gen.pick<unknown>(["all", "start"])],
	];
	for (const [key, value] of candidates) {
		if (random.bool()) {
			options[key] = value(random, size);
		}
	}
	return options;
};

const builderCall: Gen<string> = (random, size) => {
	const target = JSON.stringify(elementTarget(random, size));
	const raw = unrelatedOptions(random, size);
	const options = raw === undefined ? "undefined" : JSON.stringify(raw);
	return random.pick([
		`apple.steps.click(${target}, ${options})`,
		`apple.steps.selectText(${target}, "x", ${options})`,
		`apple.steps.setValue(${target}, "v", ${options})`,
		`apple.steps.secondaryAction(${target}, "AXShowMenu", ${options})`,
		`apple.steps.scroll(${target}, "down", 1, ${options})`,
	]);
};

describe("script-worker properties", () => {
	it("#given an element id or query target with options carrying no scroll-until-found key #when a step builder runs #then no find field is added and nothing is rejected (invariant inv-1513)", async () => {
		const result = await forAllAsync(
			builderCall,
			async (call) => {
				const outcome = await run(`return ${call};`);
				expect(outcome["ok"]).toBe(true);
				const value = outcome["value"];
				expect(isRecord(value)).toBe(true);
				expect(isRecord(value) && "find" in value).toBe(false);
			},
			{ cases: 40 },
		);
		expect(result.cases).toBe(40);
	});

	it("#given scripts returning hostile or unserializable values #when executed #then the outcome promise always settles with an ok flag (invariant inv-1518)", async () => {
		const scripts = [
			"return 1n;",
			"const a = {}; a.self = a; return a;",
			"return { toJSON() { throw new Error('x'); } };",
			"return { get boom() { throw new Error('g'); } };",
			"return new Proxy({}, { ownKeys() { throw new Error('p'); } });",
			"return 'z'.repeat(50000);",
			"return () => 1;",
			"return Symbol('s');",
			"return [undefined, NaN, Infinity];",
		];
		const outcomes = await runAll(scripts);
		const result = exhaustive([outcomes], (outcome) => {
			expect(typeof outcome["ok"]).toBe("boolean");
		});
		expect(result.cases).toBe(scripts.length);
	});

	it("#given string results whose JSON text is around MAX_VALUE_CHARS #when serialized #then untruncated values are the parsed value and truncated ones are a 20000 char prefix of the JSON text (invariant inv-1519)", async () => {
		const fillers = ["a", "é", "😀"];
		const counts = [9997, 9998, 9999, 10000, 10001, 19997, 19998, 19999, 20000];
		const outcomes = new Map<string, Record<string, unknown>>();
		for (const filler of fillers) {
			for (const count of counts) {
				outcomes.set(`${filler}|${count}`, await run(`return ${JSON.stringify(filler)}.repeat(${count});`));
			}
		}
		const result = exhaustive([fillers, counts], (filler, count) => {
			const outcome = outcomes.get(`${filler}|${count}`) ?? {};
			const original = filler.repeat(count);
			const text = JSON.stringify(original);
			expect(outcome["ok"]).toBe(true);
			expect(outcome["valueTruncated"]).toBe(text.length > 20000);
			if (outcome["valueTruncated"] === true) {
				const value = outcome["value"];
				expect(typeof value === "string" ? value.length : -1).toBe(20000);
				expect(value).toBe(text.slice(0, 20000));
			} else {
				expect(outcome["value"]).toBe(original);
			}
		});
		expect(result.cases).toBe(fillers.length * counts.length);
	});

	it("#given scripts that spell a dynamic import call in any form #when executed #then the script never completes successfully (invariant inv-1521)", async () => {
		const scripts = [
			"return await import('x');",
			"return await \\u0069mport('x');",
			'return await im\\u0070ort("x");',
			"return await /*c*/import ('x');",
			"return await import\n('x');",
		];
		const outcomes = await runAll(scripts);
		const result = exhaustive([outcomes], (outcome) => {
			expect(outcome["ok"]).toBe(false);
		});
		expect(result.cases).toBe(scripts.length);
	});

	it("#given scripts returning undefined or null #when executed #then both yield value null and valueTruncated false (invariant inv-1520)", async () => {
		const scripts = ["return undefined;", "return null;", "return;"];
		const outcomes = await runAll(scripts);
		const result = exhaustive([outcomes], (outcome) => {
			expect(outcome["ok"]).toBe(true);
			expect(outcome["value"]).toBeNull();
			expect(outcome["valueTruncated"]).toBe(false);
		});
		expect(result.cases).toBe(scripts.length);
	});
});
