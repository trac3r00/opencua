import { isDeepStrictEqual } from "node:util";
import { intervalMs, validId, validLabel, validTrial } from "./bench-desktop-capture.mjs";

const point = (value) => Number.isFinite(value?.x) && Number.isFinite(value?.y);
const dimension = (value) => Number.isFinite(value) && value > 0;
const sensors = {
	pointer: point,
	frontPid: validId,
	focusWindow: validId,
	focusFrame: (frame) => point(frame) && dimension(frame.width) && dimension(frame.height),
	windowOrder: (order) =>
		Array.isArray(order) &&
		order.length > 0 &&
		order.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(validId)) &&
		new Set(order.map(([, id]) => id)).size === order.length,
};

export function assess(trace) {
	const { samples, startedAtMs, finishedAtMs, seconds } = trace;
	const duration = seconds * 1000;
	const missing = new Set();
	const changes = {};
	const baseline = new Map();
	let previous;
	let maxGapMs = 0;
	for (const sample of samples) {
		const { atMs, endMs } = sample;
		const gap = atMs - (previous?.atMs ?? 0);
		maxGapMs = Math.max(maxGapMs, gap);
		if (
			!Number.isSafeInteger(atMs) ||
			!Number.isSafeInteger(endMs) ||
			atMs < 0 ||
			endMs < atMs ||
			endMs - atMs > intervalMs ||
			(previous ? gap <= 0 || atMs < previous.endMs || gap > 2 * intervalMs : atMs !== 0)
		) {
			missing.add("cadence");
		}
		for (const [key, valid] of Object.entries(sensors)) {
			const value = sample[key];
			if (!valid(value)) {
				missing.add(key);
			} else if (!baseline.has(key)) {
				baseline.set(key, value);
			} else if (!isDeepStrictEqual(value, baseline.get(key))) {
				changes[key] ??= { firstMs: atMs, samples: 0 };
				changes[key].samples++;
			}
		}
		previous = sample;
	}
	if (
		!previous ||
		previous.atMs < duration ||
		previous.atMs > duration + 2 * intervalMs ||
		!validId(startedAtMs) ||
		!validId(finishedAtMs) ||
		Math.abs(finishedAtMs - startedAtMs - previous.endMs) > intervalMs ||
		trace.intervalMs !== intervalMs
	) {
		missing.add("coverage");
	}
	const changed = Object.keys(changes).length > 0;
	return {
		sampleCount: samples.length,
		maxGapMs,
		missing: [...missing],
		changes,
		observed: changed ? "changed" : missing.size ? "incomplete" : "stable",
		keyboard: "unmeasured",
		noninterference: changed ? "failed" : "incomplete",
	};
}

function score(trial, run, trace) {
	if (
		!validTrial(trace) ||
		Object.entries(trial).some(([key, value]) => trace[key] !== value) ||
		!Array.isArray(trace.samples)
	) {
		throw new Error(`Trace does not match ${trial.vendor} rep ${trial.rep}`);
	}
	const observation = assess(trace);
	const { outcome, startMs, finishMs, proof } = run;
	const covered =
		observation.missing.length === 0 &&
		validId(startMs) &&
		validId(finishMs) &&
		trace.startedAtMs + trace.samples[0].endMs <= startMs &&
		startMs < finishMs &&
		finishMs <= trace.startedAtMs + trial.seconds * 1000;
	const evidenced = covered && typeof proof === "string" && proof.trim().length > 0;
	const taskResult = evidenced && ["verified", "failed"].includes(outcome) ? outcome : "incomplete";
	return {
		vendor: trial.vendor,
		rep: trial.rep,
		taskResult,
		...(taskResult === "verified" && { taskMs: finishMs - startMs }),
		...observation,
	};
}

function latency(values) {
	if (!values.length) return null;
	values.sort((a, b) => a - b);
	const mid = Math.floor(values.length / 2);
	return {
		n: values.length,
		median: (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2,
		p95: values[Math.ceil(0.95 * values.length) - 1],
	};
}

export function compare(plan, load) {
	const { suite, task, vendors, repetitions, seconds, host, source, runs } = plan;
	if (
		!["mac-v1", "synthetic"].includes(source) ||
		!validLabel(host) ||
		!Array.isArray(vendors) ||
		vendors.length < 2 ||
		!vendors.every(validLabel) ||
		new Set(vendors).size !== vendors.length ||
		!validTrial({ suite, task, vendor: vendors[0], rep: repetitions, seconds }) ||
		repetitions > 1000 ||
		!Array.isArray(runs)
	) {
		throw new Error("Invalid comparison plan");
	}
	const rows = new Map();
	for (const run of runs) {
		const { vendor, rep, outcome } = run;
		const key = `${vendor}:${rep}`;
		if (!vendors.includes(vendor) || !validId(rep) || rep > repetitions || rows.has(key)) {
			throw new Error(`Unexpected or duplicate trial: ${key}`);
		}
		if (["skipped", "aborted"].includes(outcome) && !run.trace) {
			rows.set(key, { vendor, rep, taskResult: outcome, noninterference: "incomplete" });
			continue;
		}
		const trial = { suite, task, vendor, rep, seconds, host, source };
		const trace = source === "synthetic" ? run.trace : load(run.trace);
		const row = score(trial, run, trace);
		if (["skipped", "aborted"].includes(outcome)) row.taskResult = outcome;
		rows.set(key, row);
	}

	const results = [];
	const pairedReps = [];
	for (let rep = 1; rep <= repetitions; rep++) {
		const group = vendors.map(
			(vendor) =>
				rows.get(`${vendor}:${rep}`) ?? { vendor, rep, taskResult: "missing", noninterference: "incomplete" },
		);
		results.push(...group);
		if (group.every((row) => row.taskResult === "verified")) pairedReps.push(rep);
	}
	const summary = vendors.map((vendor) => {
		const trials = results.filter((row) => row.vendor === vendor);
		const counts = { verified: 0, failed: 0, incomplete: 0, missing: 0, skipped: 0, aborted: 0 };
		for (const row of trials) counts[row.taskResult]++;
		return {
			vendor,
			tasks: counts,
			pairedTaskMs: latency(trials.filter((row) => pairedReps.includes(row.rep)).map((row) => row.taskMs)),
			changedTrials: trials.filter((row) => row.observed === "changed").length,
		};
	});
	return {
		source,
		suite,
		task,
		host,
		seconds,
		repetitions,
		pairedReps,
		summary,
		results,
		keyboard: "unmeasured",
		noninterference: results.some((row) => row.observed === "changed") ? "failed" : "incomplete",
	};
}
