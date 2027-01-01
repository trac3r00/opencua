import assert from "node:assert/strict";
import { capture, record, snapshot } from "./bench-desktop-capture.mjs";
import { assess, compare } from "./bench-desktop-report.mjs";

const conditions = { suite: "offline", task: "fixture", seconds: 1, host: "fake", source: "synthetic" };
const vendors = ["alpha", "beta"];
const fake = {
	getCurrentCursorPosition: () => ({ x: -20, y: 17 }),
	frontmostPid: () => 10,
	focusedWindowIdForPid: (pid) => (pid === 10 ? 12 : undefined),
	focusedElementFrame: () => ({ x: 1, y: 2, width: 3, height: 4 }),
	listOnscreenWindows: () => [
		{ layer: 10, ownerPid: 20, id: 44 },
		{ layer: 0, ownerPid: 10, id: 12 },
		{ layer: 0, ownerPid: 30, id: 77 },
	],
};

function trial(vendor, rep, elapsed = 500) {
	const startedAtMs = 10000 * rep + vendors.indexOf(vendor) * 2000;
	const samples = Array.from({ length: 11 }, (_, i) => ({ atMs: i * 100, endMs: i * 100 + 1, ...snapshot(fake) }));
	return {
		vendor,
		rep,
		startMs: startedAtMs + 200,
		finishMs: startedAtMs + 200 + elapsed,
		outcome: "verified",
		proof: "synthetic-only",
		trace: { ...conditions, vendor, rep, startedAtMs, finishedAtMs: startedAtMs + 1001, intervalMs: 100, samples },
	};
}

function fixture(mode) {
	const runs = vendors.map((vendor) => trial(vendor, 1));
	const plan = { ...conditions, vendors, repetitions: 1, runs };
	const middle = runs[1].trace.samples[5];
	if (mode === "changed") {
		middle.windowOrder.reverse();
		middle.pointer.x++;
	} else if (mode === "incomplete") {
		middle.focusFrame = null;
		plan.repetitions = 2;
	} else if (mode !== "stable") {
		throw new Error("Expected stable, changed or incomplete");
	}
	return plan;
}

async function checkWarmup() {
	for (const slowRead of [1, 2]) {
		let ms = 0;
		let reads = 0;
		const sensors = {
			...fake,
			listOnscreenWindows() {
				reads++;
				ms += reads === slowRead ? 117 : 1;
				return reads === 1 ? undefined : fake.listOnscreenWindows();
			},
		};
		const clock = {
			wall: () => 10000 + ms,
			now: () => ms,
			delay: (duration) => {
				ms += duration;
			},
		};
		const trace = await record(conditions, sensors, clock, (ready) => assert.equal(ready, 10118));
		assert.equal(reads, trace.samples.length + 1);
		assert.equal(trace.samples[0].atMs, 0);
		if (slowRead === 1) {
			assert.equal(trace.startedAtMs, 10117);
			assert.equal(trace.samples.length, 11);
			assert.deepEqual(assess(trace).missing, []);
		} else {
			assert.equal(trace.samples[0].endMs, 117);
			assert.equal(assess(trace).maxGapMs, 118);
			assert.deepEqual(assess(trace).missing, ["cadence"]);
		}
	}
}

async function check() {
	await checkWarmup();
	await assert.rejects(capture(["offline", "fixture", "alpha", "1", "1"]), /--live/);
	const stable = compare(fixture("stable"));
	assert.equal(stable.results[0].observed, "stable");
	assert.equal(stable.noninterference, "incomplete");
	assert.equal(stable.keyboard, "unmeasured");
	assert.deepEqual(stable.pairedReps, [1]);
	const unavailable = snapshot({
		...fake,
		frontmostPid: () => undefined,
		getCurrentCursorPosition: () => {
			throw new Error("unavailable");
		},
	});
	assert.deepEqual(unavailable, {
		pointer: null,
		frontPid: null,
		focusWindow: null,
		focusFrame: null,
		windowOrder: [
			[10, 12],
			[30, 77],
		],
	});
	for (const [key, changed] of Object.entries({
		pointer: { x: 0, y: 0 },
		frontPid: 20,
		focusWindow: 19,
		focusFrame: { x: 5, y: 2, width: 3, height: 4 },
		windowOrder: [
			[30, 77],
			[10, 12],
		],
	})) {
		const plan = fixture("stable");
		const middle = plan.runs[0].trace.samples[5];
		middle[key] = changed;
		const report = compare(plan);
		assert.equal(report.noninterference, "failed");
		assert.deepEqual(report.results[0].changes[key], { firstMs: 500, samples: 1 });
		middle[key] = null;
		assert.deepEqual(compare(plan).pairedReps, []);
	}
	for (const damage of [
		(run) => run.trace.samples.splice(0),
		(run) => run.trace.samples.pop(),
		(run) => run.trace.samples.splice(4, 2),
		(run) => {
			run.trace.samples[2].windowOrder = [];
		},
		(run) => {
			run.finishMs += 500;
		},
		(run) => {
			run.proof = "";
		},
	]) {
		const plan = fixture("stable");
		damage(plan.runs[1]);
		const report = compare(plan);
		assert.equal(report.summary[1].tasks.verified, 0);
		assert.equal(report.summary[0].pairedTaskMs, null);
		assert.equal(report.noninterference, "incomplete");
	}
	const plan = fixture("incomplete");
	plan.repetitions = 5;
	plan.runs.push(
		trial("alpha", 2, 100),
		trial("beta", 2, 200),
		trial("alpha", 3, 300),
		trial("beta", 3, 400),
		{ vendor: "alpha", rep: 4, outcome: "aborted" },
		{ vendor: "beta", rep: 4, outcome: "skipped" },
		{ ...trial("alpha", 5, 1), outcome: "failed" },
	);
	const report = compare(plan);
	assert.deepEqual(report.pairedReps, [2, 3]);
	assert.deepEqual(report.summary[0].pairedTaskMs, { n: 2, median: 200, p95: 300 });
	assert.equal(report.summary[0].tasks.aborted, 1);
	assert.equal(report.summary[1].tasks.missing, 1);
	assert.equal(report.summary[1].tasks.skipped, 1);
	assert.throws(() => compare({ ...plan, runs: [...plan.runs, plan.runs[0]] }), /duplicate/);
	assert.throws(() => compare({ ...plan, host: "different" }), /does not match/);
	assert.equal(assess(fixture("changed").runs[1].trace).noninterference, "failed");
	process.stdout.write("Offline desktop benchmark checks passed (synthetic only).\n");
}

if (process.argv[2]) process.stdout.write(`${JSON.stringify(fixture(process.argv[2]))}\n`);
else await check();
