import { release } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

export const intervalMs = 100;

export function validId(value) {
	return Number.isSafeInteger(value) && value > 0;
}

export function validLabel(value) {
	return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,95}$/.test(value);
}

export function validTrial({ suite, task, vendor, rep, seconds }) {
	return [suite, task, vendor].every(validLabel) && validId(rep) && validId(seconds) && seconds <= 600;
}

function observe(read) {
	try {
		return read() ?? null;
	} catch {
		// Keep other sensors running. A failed read is neither zero nor the last good value.
		return null;
	}
}

export function snapshot(sensors) {
	const pointer = observe(sensors.getCurrentCursorPosition);
	const frontPid = observe(sensors.frontmostPid);
	const focusWindow = validId(frontPid) ? observe(() => sensors.focusedWindowIdForPid(frontPid)) : null;
	const focusFrame = validId(frontPid) ? observe(() => sensors.focusedElementFrame(frontPid)) : null;
	const windowOrder = observe(() =>
		sensors
			.listOnscreenWindows()
			?.filter(({ layer }) => layer === 0)
			.map(({ ownerPid, id }) => [ownerPid, id]),
	);
	return { pointer, frontPid, focusWindow, focusFrame, windowOrder };
}

export async function capture(args) {
	const [optIn, suite, task, vendor, rep, seconds] = args;
	const trial = { suite, task, vendor, rep: Number(rep), seconds: Number(seconds) };
	if (optIn !== "--live" || args.length !== 6 || !validTrial(trial)) {
		throw new Error("Expected capture --live SUITE TASK VENDOR REP SECONDS (1..600)");
	}
	if (process.platform !== "darwin") throw new Error("Live observation requires macOS");

	// No native module is loaded during comparison, fixture replay or argument validation.
	const { frontmostPid } = await import("../packages/core/dist/platform/macos-frontmost.js");
	const { getCurrentCursorPosition } = await import("../packages/core/dist/platform/macos-ffi/coregraphics.js");
	const { listOnscreenWindows } = await import("../packages/core/dist/platform/macos-ffi/window-list.js");
	const { focusedWindowIdForPid, focusedElementFrame } = await import(
		"../packages/core/dist/platform/macos-ffi/accessibility.js"
	);
	const sensors = {
		frontmostPid,
		getCurrentCursorPosition,
		listOnscreenWindows,
		focusedWindowIdForPid,
		focusedElementFrame,
	};
	return record(
		{ ...trial, source: "mac-v1", host: `${release()}-${process.arch}` },
		sensors,
		{ wall: Date.now, now: () => performance.now(), delay },
		(ready, deadline) => process.stderr.write(`Baseline taken at ${ready}; finish before ${deadline}\n`),
	);
}

export async function record(trial, sensors, clock, onBaseline) {
	// Trigger lazy native initialization before both clocks. Never reuse this read as evidence.
	snapshot(sensors);
	const samples = [];
	const startedAtMs = clock.wall();
	const origin = clock.now();
	for (;;) {
		const atMs = Math.floor(clock.now() - origin);
		const sample = snapshot(sensors);
		const endMs = Math.ceil(clock.now() - origin);
		samples.push({ atMs, endMs, ...sample });
		if (samples.length === 1) onBaseline(startedAtMs + endMs, startedAtMs + trial.seconds * 1000);
		if (atMs >= trial.seconds * 1000) break;
		await clock.delay(Math.max(1, intervalMs - (endMs - atMs)));
	}
	return { ...trial, startedAtMs, finishedAtMs: clock.wall(), intervalMs, samples };
}
