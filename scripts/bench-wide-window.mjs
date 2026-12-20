// A scroll view of cells, each wrapping a different control. Verify the entire flattened hierarchy after each read.
import assert from "node:assert/strict";
import { stateResult } from "../packages/mcp/src/tool-result.ts";

const n = 3000;
const frame = { x: 0, y: 0, width: 100, height: 20 };
const base = { frame, label: null, value: null, actions: [] };
const cells = Array.from({ length: n }, (_, i) => i * 2 + 1);
const elements = [
	{ ...base, id: 0, role: "AXList", children: cells },
	...cells.flatMap((id) => [
		{ ...base, id, role: "AXCell", children: [id + 1] },
		{ ...base, id: id + 1, role: "AXButton", label: `Open ${id}`, actions: ["AXPress"], children: [] },
	]),
];
const state = {
	app: "List",
	bundleId: "test.list",
	pid: 42,
	axAvailable: true,
	elements,
	screenshotBase64: "",
	screenshotWidth: 100,
	screenshotHeight: 100,
	display: { width: 100, height: 100, scaleFactor: 1 },
};
const expected = [
	`0\tList\t\t\t0,0,100,20\t\t${cells.map((id) => id + 1).join(",")}`,
	...cells.map((id) => `${id + 1}\tButton\tOpen ${id}\t\t50,10\tPress\t`),
];
const samples = [];
for (let i = -2; i < 9; i++) {
	const start = performance.now();
	const result = stateResult(state, "token", "table");
	const elapsed = performance.now() - start;
	assert.deepEqual(JSON.parse(result.content.at(-1).text).element_rows, expected);
	if (i >= 0) samples.push(elapsed);
}
samples.sort((a, b) => a - b);
const report = { median_ms: samples[4], max_ms: samples.at(-1), rows: expected.length };
process.stdout.write(`${JSON.stringify(report)}\n`);
