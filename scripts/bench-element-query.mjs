// Build core first. Run with node scripts/bench-element-query.mjs [count] [needle].
// Time a complete ranked result, not tree construction, IPC, or model time.
import { performance } from "node:perf_hooks";
import { matchElements } from "../packages/core/dist/accessibility/element-query.js";

const count = Number(process.argv[2] ?? 5000);
if (!Number.isSafeInteger(count) || count < 1 || count > 100_000) throw new Error("count must be 1..100000");
const query = { text: process.argv[3] ?? "report" };
const elements = Array.from({ length: count }, (_, id) => {
	const file = (id * 2971) % count;
	return {
		id,
		role: "AXButton",
		label: `Open ${"Project ".repeat(1 + (file % 5))}report ${file}.pdf`,
		value: null,
		actions: ["AXPress"],
		frame: { x: 0, y: id * 20, width: 160, height: 20 },
		children: [],
	};
});

const reference = matchElements(elements, query);
if (query.text === "report" && reference.length !== count) throw new Error("missing file");
const samples = [];
for (let round = 0; round < 12; round++) {
	const start = performance.now();
	const result = matchElements(elements, query);
	const elapsed = performance.now() - start;
	if (round >= 3) samples.push(elapsed);
	if (result.length !== reference.length || result.some((item, i) => item.element !== reference[i].element)) {
		throw new Error("unstable results");
	}
}
const checksum = reference.reduce((hash, item) => (Math.imul(hash, 31) + item.element.id) >>> 0, 0);
samples.sort((a, b) => a - b);
process.stdout.write(`matches=${reference.length} order=${checksum} median_ms=${samples[4].toFixed(4)}\n`);
