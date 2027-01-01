// bun scripts/bench-reading-rows.mjs — measure the actual table reply, including serialization.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stateResult } from "../packages/mcp/src/tool-result.ts";

const elements = Array.from({ length: 2000 }, (_, id) => ({
	id,
	role: id % 10 === 0 ? "AXButton" : "AXStaticText",
	label: `Result ${id % 10 === 1 ? id - 1 : id}`,
	value: null,
	frame: { x: 0, y: id, width: 200, height: 10 },
	actions: id % 10 === 0 ? ["AXPress"] : [],
	children: [],
}));
const state = {
	app: "Rows",
	bundleId: "test.rows",
	pid: 1234,
	frontmost: false,
	axAvailable: true,
	elements,
	screenshotBase64: "",
	screenshotWidth: 1000,
	screenshotHeight: 2100,
	display: { width: 1000, height: 2100, scaleFactor: 1 },
};
// Every button's adjacent label is redundant. Every other row is essential, in original order.
const expected = elements
	.filter(({ id }) => id % 10 !== 1)
	.map(({ id, label }) => {
		const button = id % 10 === 0;
		return `${id}\t${button ? "Button" : "StaticText"}\t${label}\t\t100,${id + 5}\t${button ? "Press" : ""}\t`;
	});
const samples = [];
for (let i = -2; i < 7; i++) {
	const start = performance.now();
	const answer = stateResult(state, "snapshot", "table");
	const elapsed = performance.now() - start;
	const payload = JSON.parse(answer.content.at(-1).text);
	assert.equal(payload.observation_token, "snapshot");
	assert.deepEqual(payload.element_rows, expected);
	if (i >= 0) samples.push(elapsed);
}
const sha256 = createHash("sha256").update(JSON.stringify(expected)).digest("hex");
const median_ms = samples.sort((a, b) => a - b)[3];
process.stdout.write(`${JSON.stringify({ median_ms, rows: expected.length, sha256 })}\n`);
