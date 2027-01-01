#!/usr/bin/env bun
// One six-petal drawing, through the public SDK and a separate stdio MCP server.
// Only the host is virtual. No display, native input, overlay or user app is involved.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { parseArgs } from "node:util";
import { HotFrameSource, currentCursorIdentity, currentInputScope } from "@opencua/core";
import { connectOpenCUA, createOpenCUA } from "@opencua/sdk";
import { VirtualPointerSet } from "../packages/core/src/computer/virtual-pointer.ts";
import { createMcpServer } from "../packages/mcp/src/mcp-server.ts";
import { FakeGuardedComputer } from "../packages/mcp/src/protocol-test-harness.ts";

const { values } = parseArgs({
	options: { server: { type: "boolean" }, runs: { type: "string", default: "30" }, svg: { type: "string" } },
});
const colors = ["#ffd166", "#ff8b62", "#fa6496", "#b698ff", "#66bfff", "#58e1bc"];
const petals = colors.map((color, index) => {
	const angle = (index * Math.PI) / 3 - Math.PI / 2;
	const points = Array.from({ length: 97 }, (_, i) => {
		const t = (i * Math.PI) / 48;
		const radius = 97 + 76 * Math.cos(t);
		const offset = 34 * Math.sin(t) * (1 + 0.42 * Math.cos(t));
		return {
			x: Math.round(250 + radius * Math.cos(angle) - offset * Math.sin(angle)),
			y: Math.round(200 + radius * Math.sin(angle) + offset * Math.cos(angle)),
		};
	});
	return { app: String(90001 + index), color, points };
});

function canvas() {
	const computer = new FakeGuardedComputer();
	computer.delivery = "background";
	computer.listApps = async () =>
		petals.map(({ app }) => ({
			name: `Layer ${app}`,
			pid: Number(app),
			bundleId: `test.layer.${app}`,
			isRunning: true,
		}));
	// The fixture's viewport has a non-zero origin and two logical points per image pixel.
	let reads = 0;
	computer.getScreenshotViewport = async () => {
		reads++;
		return { windowBounds: computer.windowBounds, screenshotWidth: 500, screenshotHeight: 400 };
	};
	const pointers = new VirtualPointerSet({ x: 250, y: 200 });
	let active = 0;
	let peak = 0;
	const strokes = [];
	computer.inputGate = async (effect) => {
		assert.equal(effect.kind, "drag");
		const pid = currentInputScope()?.target?.pid;
		assert(pid !== undefined);
		const cursor = currentCursorIdentity() ?? "default";
		const pointer = pointers.forPid(pid);
		const { from, waypoints, to } = effect.options;
		peak = Math.max(peak, ++active);
		try {
			pointer.moveTo(from);
			// Yield once, without adding a simulated input delay. Measure overlap at delivery, not submission.
			await setImmediate();
			assert.equal(currentInputScope()?.target?.pid, pid);
			assert.equal(currentCursorIdentity() ?? "default", cursor);
			const points = [pointer.position()];
			for (const point of [...waypoints, to]) {
				pointer.moveTo(point);
				points.push(pointer.position());
			}
			strokes.push({ app: String(pid), cursor, points });
		} finally {
			active--;
			pointer.hide();
		}
	};
	function take() {
		assert.equal(active, 0);
		const frame = { strokes: strokes.splice(0), peak, reads };
		peak = 0;
		reads = 0;
		computer.effects.length = 0;
		computer.targetedInputs.length = 0;
		return frame;
	}
	return { computer, take };
}

async function serve() {
	const { computer, take } = canvas();
	// A virtual clipboard exports the finished paths without touching the system clipboard.
	computer.readClipboard = () => ({ text: JSON.stringify(take()), types: ["public.utf8-plain-text"] });
	const require = createRequire(new URL("../packages/mcp/package.json", import.meta.url));
	const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
	const server = createMcpServer(
		computer,
		async () => [],
		undefined,
		() => [],
		undefined,
		{
			toolset: "full",
			replies: "verbose",
			hotFramesSource: new HotFrameSource({ spawnWorker: () => undefined }),
		},
	);
	process.stdin.once("end", () => server.close());
	await server.connect(new StdioServerTransport());
}

async function drawSdk(sdk, parallel) {
	const lanes = petals.map(({ app, points }) => ({
		id: app,
		app,
		cursorLabel: parallel ? `pen-${app}` : "solo",
		async run(session) {
			await session.observe({ includeScreenshot: false });
			await session.drag(points[0], points.at(-1), { waypoints: points.slice(1, -1), duration: 0 });
			await session.observe({ includeScreenshot: false });
		},
	}));
	const result = await sdk.parallel(lanes, { policy: parallel ? "always" : "never" });
	if (!result.ok) throw new Error(JSON.stringify(result.lanes));
}

async function call(client, name, args) {
	const response = await client.callTool(name, args);
	const text = response.content.findLast((block) => block.type === "text")?.text;
	assert(text && !response.isError, `${name}: ${text}`);
	return JSON.parse(text);
}

function batch({ app, points }, token) {
	const from = points[0];
	const to = points.at(-1);
	const step = {
		type: "drag",
		from_x: from.x,
		from_y: from.y,
		to_x: to.x,
		to_y: to.y,
		waypoints: points.slice(1, -1),
		duration_ms: 0,
	};
	return { app, observation_token: token, steps: [step] };
}

async function drawMcp(client, parallel) {
	if (!parallel) {
		for (const petal of petals) {
			const state = await call(client, "get_app_state", { app: petal.app });
			const result = await call(client, "run_steps", { ...batch(petal, state.observation_token), pace: "fast" });
			assert.equal(result.runSteps.completed, 1);
		}
		return;
	}
	const observed = await call(client, "observe_apps", { apps: petals.map(({ app }) => app) });
	const batches = petals.map((petal, i) => {
		const entry = observed.apps[i];
		assert(entry.ok && entry.app === petal.app, JSON.stringify(entry));
		return batch(petal, entry.result.observation_token);
	});
	const result = await call(client, "run_parallel", { batches, pace: "fast" });
	assert.equal(result.batches.length, petals.length);
	for (const entry of result.batches) {
		if (!entry.ok) throw new Error(JSON.stringify(entry));
		assert.equal(entry.result.runSteps.completed, 1);
	}
}

function verify({ peak, strokes }, parallel) {
	const count = parallel ? petals.length : 1;
	assert.equal(peak, count, "simultaneous drags");
	assert.equal(strokes.length, petals.length);
	assert.equal(new Set(strokes.map(({ cursor }) => cursor)).size, count, "distinct cursor identities");
	return petals.map(({ app, points, color }) => {
		const stroke = strokes.find((entry) => entry.app === app);
		assert(stroke, `missing stroke on ${app}`);
		const actual = stroke.points.map(({ x, y }) => ({ x: (x - 300) / 2, y: (y - 150) / 2 }));
		assert.deepEqual(actual, points, `misrouted or inaccurate stroke on ${app}`);
		return { color, actual };
	});
}

function render(drawing) {
	const layers = drawing.map(({ color, actual }) => {
		const points = actual.map(({ x, y }) => `${x},${y}`).join(" ");
		const { x, y } = actual.at(-1);
		return `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="5" stroke-linejoin="round"/>
<path transform="translate(${x} ${y})" d="M0 0 L5 23 L10 16 L17 26 L21 23 L14 13 L23 12 Z" fill="${color}" stroke="#101722" stroke-width="2"/>`;
	});
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 400" width="1000" height="800">
<rect width="500" height="400" fill="#101722"/>
${layers.join("\n")}
</svg>\n`;
}

async function bench() {
	const runs = Number(values.runs);
	assert(Number.isSafeInteger(runs) && runs > 0);
	const { computer, take } = canvas();
	const sdk = createOpenCUA({ computer });
	const client = await connectOpenCUA({
		command: process.execPath,
		args: [import.meta.path, "--server"],
		timeoutMs: 10000,
	});
	try {
		const cases = ["sdk", "mcp"].flatMap((route) =>
			[false, true].map((parallel) => ({ route, parallel, times: [], reads: 0 })),
		);
		let drawing;
		for (let i = 0; i <= runs; i++) {
			for (const sample of i % 2 ? cases : [...cases].reverse()) {
				const { route, parallel } = sample;
				const start = performance.now();
				if (route === "sdk") await drawSdk(sdk, parallel);
				else await drawMcp(client, parallel);
				const elapsed = performance.now() - start;
				const frame = route === "sdk" ? take() : JSON.parse((await call(client, "clipboard_read", {})).text);
				const result = verify(frame, parallel);
				if (parallel) drawing = result;
				if (i > 0) {
					sample.times.push(elapsed);
					sample.reads += frame.reads;
				}
			}
		}
		for (const { route, parallel, times, reads } of cases) {
			times.sort((a, b) => a - b);
			const ms = (p) => times[Math.ceil(runs * p) - 1].toFixed(3);
			process.stdout.write(
				`${route} peak=${parallel ? petals.length : 1} runs=${runs} p50_ms=${ms(0.5)} p95_ms=${ms(0.95)} ` +
					`points=${runs * petals.length * petals[0].points.length} max_error_px=0 viewport_reads=${reads / runs}\n`,
			);
		}
		if (values.svg) writeFileSync(values.svg, render(drawing), { flag: "wx" });
	} finally {
		await client.close();
		await sdk.close();
	}
}

if (values.server) await serve();
else await bench();
