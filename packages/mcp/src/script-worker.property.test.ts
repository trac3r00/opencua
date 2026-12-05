import { describe, expect, it, mock } from "bun:test";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";

type Responder = (method: string, args: readonly unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

let responder: Responder = () => null;
let finish: ((outcome: unknown) => void) | undefined;
let listener: ((message: unknown) => void) | undefined;

mock.module("node:worker_threads", () => ({
	parentPort: {
		postMessage: (message: unknown) => {
			if (!isRecord(message)) return;
			if (message["type"] === "done") {
				finish?.(message["outcome"]);
				return;
			}
			if (message["type"] === "call") {
				const id = message["id"];
				const method = message["method"];
				const args = message["args"];
				const value = responder(String(method), Array.isArray(args) ? args : []);
				queueMicrotask(() => listener?.({ type: "result", id, ok: true, value }));
			}
		},
		on: (event: string, handler: (message: unknown) => void) => {
			if (event === "message") listener = handler;
		},
	},
}));

await import("./script-worker.js");

function run(code: string): Promise<Record<string, unknown>> {
	return new Promise((resolve) => {
		finish = (outcome) => resolve(isRecord(outcome) ? outcome : {});
		listener?.({ type: "run", code });
	});
}

async function runList(code: string): Promise<Record<string, unknown>[]> {
	const outcome = await run(code);
	expect(outcome["ok"]).toBe(true);
	const value = outcome["value"];
	if (!Array.isArray(value)) throw new Error("script returned no list");
	return value.map((entry: unknown) => (isRecord(entry) ? entry : {}));
}

describe("script-worker properties", () => {
	it.failing(
		"#given arrange with any accepted gap and screen area #when frames are computed #then every width and height is a positive integer (invariant inv-1509)",
		async () => {
			const run_ = await forAllAsync(
				gen.record({
					n: gen.int(1, 6),
					gap: gen.oneOf(gen.pick([0, 2000, 1e6]), gen.float(0, 1e6)),
					width: gen.oneOf(gen.pick([0, 1440, 5000]), gen.float(0, 5000)),
					height: gen.pick([1, 900, 1080]),
				}),
				async ({ n, gap, width, height }) => {
					responder = (method) => {
						if (method === "observe") return { windowBounds: { x: 0, y: 0, width: 100, height: 100 } };
						if (method === "windows") return [];
						if (method === "visibleFrames") return [{ visible: { x: 0, y: 0, width, height } }];
						return null;
					};
					const apps = Array.from({ length: n }, (_v, i) => `apple.app("A${i}")`).join(",");
					const outcome = await run(`return apple.arrange([${apps}], {gap: ${JSON.stringify(gap)}});`);
					if (outcome["ok"] !== true) return;
					const value = outcome["value"];
					if (!Array.isArray(value)) throw new Error("no frames");
					for (const entry of value) {
						const frame: unknown = isRecord(entry) ? entry["frame"] : undefined;
						if (!isRecord(frame)) throw new Error("no frame");
						const w = frame["width"];
						const h = frame["height"];
						if (!(typeof w === "number" && Number.isInteger(w) && w > 0))
							throw new Error(`bad width ${String(w)}`);
						if (!(typeof h === "number" && Number.isInteger(h) && h > 0))
							throw new Error(`bad height ${String(h)}`);
					}
				},
				{ cases: 60 },
			);
			expect(run_.cases).toBe(60);
		},
	);

	it.failing(
		"#given scroll targets with odd indexes and ids #when targetFields builds the step #then target_index is a non-negative integer and element_index a canonical id (invariant inv-1511)",
		async () => {
			const snippets = [
				'{role:"b",index:NaN}',
				'{role:"b",index:Infinity}',
				'{role:"b",index:-1}',
				'{role:"b",index:1.5}',
				'{role:"b",index:0}',
				'{role:"b",index:3}',
				"1e21",
				"-0",
				'" "',
				'"7"',
			];
			const results = await runList(
				`const out = []; for (const t of [${snippets.join(",")}]) { try { const s = apple.steps.scroll(t, "down"); out.push({ has: "target_index" in s, ok: typeof s.target_index === "number" && Number.isInteger(s.target_index) && s.target_index >= 0, el: s.element_index === undefined ? null : s.element_index }); } catch (e) { out.push({ threw: String(e.kind) }); } } return out;`,
			);
			const indexes = snippets.map((_s, i) => i);
			const done = exhaustive([indexes], (i) => {
				const r = results[i];
				if (r === undefined) throw new Error("missing result");
				if ("threw" in r) {
					expect(r["threw"]).toBe("invalid-argument");
					return;
				}
				if (r["has"] === true) expect(r["ok"]).toBe(true);
				const el = r["el"];
				if (el !== null) {
					expect(typeof el === "string" && /^\S+$/.test(el) && !/e[+-]/i.test(el)).toBe(true);
				}
			});
			expect(done.cases).toBe(snippets.length);
		},
	);

	it("#given scripts returning values JSON cannot express #when the run settles #then the outcome resolves ok with parseable value (invariant inv-1517)", async () => {
		const run_ = await forAllAsync(
			gen.pick([
				"return () => 1",
				"return Symbol()",
				"return {toJSON(){}}",
				"return undefined",
				"return 1",
				"return {a:[1,'x']}",
				"return 'é😀'",
				"return [() => 1]",
			]),
			async (code) => {
				const outcome = await run(code);
				expect(outcome["ok"]).toBe(true);
			},
			{ cases: 30 },
		);
		expect(run_.cases).toBe(30);
	});

	it("#given click objects mixing query fields and x y #when click builds a step #then a pure query targets, a pure finite point clicks, a mix and the rest throw invalid-argument (invariant inv-1512)", async () => {
		const roles = ["", 'role:"button"', "role:5"];
		const labels = ["", 'label:"OK"'];
		const xs = ["", "x:1", "x:NaN", "x:Infinity", 'x:"3"'];
		const ys = ["", "y:2", "y:NaN"];
		const keys: string[] = [];
		const snippets: string[] = [];
		for (const r of roles)
			for (const l of labels)
				for (const x of xs)
					for (const y of ys) {
						keys.push([r, l, x, y].join("|"));
						snippets.push(`{${[r, l, x, y].filter((f) => f !== "").join(",")}}`);
					}
		const results = await runList(
			`const out = []; for (const t of [${snippets.join(",")}]) { try { const s = apple.steps.click(t); out.push({ hasTarget: "target" in s, hasX: "x" in s, x: "x" in s ? s.x : null, y: "y" in s ? s.y : null }); } catch (e) { out.push({ threw: String(e.kind) }); } } return out;`,
		);
		const done = exhaustive([roles, labels, xs, ys], (r, l, x, y) => {
			const result = results[keys.indexOf([r, l, x, y].join("|"))];
			if (result === undefined) throw new Error("missing result");
			const query = r === 'role:"button"' || l !== "";
			if (query && x === "" && y === "") {
				expect(result["hasTarget"]).toBe(true);
				expect(result["hasX"]).toBe(false);
			} else if (!query && x === "x:1" && y === "y:2") {
				expect(result["hasTarget"]).toBe(false);
				expect(result["x"]).toBe(1);
				expect(result["y"]).toBe(2);
			} else {
				expect(result["threw"]).toBe("invalid-argument");
			}
		});
		expect(done.cases).toBe(90);
	});
});
