import type { AppState } from "@opencua/core";
import { HandsCoordinator } from "@opencua/core/light";
import { canHoldThroughPress } from "@opencua/core/windows";
import { z } from "zod/v4";
import {
	type RunStep,
	manageWorkersSchema,
	runHandsSchema,
	runParallelSchema,
	runWorkerSchema,
	verifyExpectSchema,
} from "./tool-schemas.js";
import { type Assignment, type Snapshot, type WindowsSession, payload, windowsSteps } from "./windows-session.js";
import { windowsKeyEntries } from "./windows-steps.js";
import type { WindowsTool } from "./windows-tools.js";

function visionReport(image: AppState | undefined, index: number, parallel: boolean) {
	if (!image) return { captured: false, width: 0, height: 0, bytes: 0 };
	return {
		captured: true,
		source: "live",
		schedule: parallel ? "concurrent" : "after",
		width: image.screenshotWidth,
		height: image.screenshotHeight,
		bytes: Buffer.byteLength(image.screenshotBase64, "base64"),
		image_index: index,
	};
}

function validateHandsPointer(initial: Snapshot, index: number, step: RunStep) {
	const { screenshotWidth, screenshotHeight, elements } = initial.state;
	const check = (x: number, y: number) => {
		if (!(x >= 0 && x < screenshotWidth && y >= 0 && y < screenshotHeight))
			throw new Error("Pointer outside observed window screenshot");
	};
	if (step.type === "drag") {
		check(step.from_x, step.from_y);
		for (const point of step.waypoints ?? []) check(point.x, point.y);
		check(step.to_x, step.to_y);
		return;
	}
	if (step.type !== "click" && step.type !== "scroll") throw new Error("Invalid pointer lane action");
	if (step.type === "click" && step.context) throw new Error("Context replay is not supported on Windows");
	if (step.target || step.control) throw new Error("run_hands needs explicit coordinates or an observed element ID");
	if ("x" in step && typeof step.x === "number" && "y" in step && typeof step.y === "number") {
		if (step.element_index !== undefined) throw new Error("Choose an element or a point, not both");
		check(step.x, step.y);
	} else if (step.element_index === undefined) {
		throw new Error("run_hands needs an explicit pointer target");
	}
	if (step.element_index !== undefined) {
		if (index > 0) throw new Error("Windows re-observes each chunk; use coordinates after the first");
		if (!elements.some((e) => String(e.id) === String(step.element_index)))
			throw new Error("Unobserved element in pointer lane");
	}
}

function overlappingKey(entries: ReturnType<typeof windowsKeyEntries>, pointer: readonly RunStep[]) {
	const [first] = entries;
	const [press] = pointer;
	if (
		entries.length !== 1 ||
		!first?.holdSeconds ||
		first.native.modifiers.length ||
		pointer.length !== 1 ||
		(press?.type !== "click" && press?.type !== "drag") ||
		press.modifiers?.length ||
		(press.type === "click" && (press.element_index !== undefined || (press.click_count ?? 1) !== 1))
	)
		return;
	const { key } = first.native;
	const held = { vk: key.vk, extended: key.extended ?? false, holdMs: Math.round(first.holdSeconds * 1000) };
	return canHoldThroughPress(held, press.type === "drag" ? (press.duration_ms ?? 0) : 0) ? held : undefined;
}

const name = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[^\p{Cc}\p{Cf}]+$/u);
const management = manageWorkersSchema.extend({
	op: z.union([manageWorkersSchema.shape.op, z.literal("list")]),
	worker_id: name.optional(),
	session_id: name.optional(),
	app: z.union([name, z.number().int().positive()]).optional(),
	window_id: z.number().int().positive().optional(),
});
const parallel = z.object({
	...runParallelSchema.shape,
	batches: runParallelSchema.shape.batches.optional(),
	lanes: z
		.array(
			z.object({
				id: name,
				observation_token: z.string().min(1),
				hand: z.enum(["left", "right"]).optional(),
				cursor_label: name.optional(),
				steps: runWorkerSchema.shape.steps,
				expect: verifyExpectSchema.optional(),
			}),
		)
		.min(1)
		.max(6)
		.optional(),
});

function describe(entry: Assignment) {
	return {
		session_id: entry.session,
		worker_id: entry.worker,
		window_id: entry.windowId,
		pid: entry.pid,
		cursor_label: entry.label,
		status: entry.status,
	};
}

export function registerWindowsWorkers(tool: WindowsTool, session: WindowsSession) {
	const { workers } = session;
	const find = (sid: string, id: string) => [...workers.values()].find((w) => w.session === sid && w.worker === id);
	async function release(entry: Assignment) {
		workers.delete(entry.windowId);
		session.revoke(entry.windowId);
		session.claims?.release(entry.windowId);
		await session.computer.hideCursor(entry.label);
	}
	tool(
		"manage_workers",
		"Assign one worker per window, observe, pause, stop, resume or release. Tokens stay with their worker.",
		management,
		async (input, signal) => {
			const sid = input.session_id ?? "default";
			const mine = [...workers.values()].filter((w) => w.session === sid);
			const op = input.op;
			if (op === "list" || op === "status") return { session_id: sid, workers: mine.map(describe) };
			if (op === "release_session") {
				await Promise.all(mine.map(release));
				return { ok: true, released: mine.length };
			}
			const read = async (entry: Assignment) => {
				session.check(signal, entry);
				const snapshot = await session.observe(
					entry.pid,
					entry.windowId,
					{
						includeScreenshot: input.include_screenshot ?? false,
						diffOnly: input.diff_only ?? false,
						...(input.max_elements === undefined ? {} : { maxElements: input.max_elements }),
					},
					entry,
				);
				session.check(signal, entry);
				return { ...describe(entry), ...payload(snapshot), images: [snapshot.state] };
			};
			if (op === "assign") {
				const requests =
					input.assignments ??
					(input.worker_id && input.app !== undefined
						? [{ worker_id: input.worker_id, app: input.app, window_id: input.window_id }]
						: []);
				if (!requests.length) throw new Error("Provide assignments or worker_id and app");
				const entries = await Promise.all(
					requests.map(async (request): Promise<Assignment> => {
						const window = await session.resolve(request.app, request.window_id);
						const id = name.parse(request.worker_id);
						return {
							session: sid,
							worker: id,
							pid: window.processId,
							windowId: window.id,
							status: "running",
							revision: 0,
							label: sid === "default" ? id : `${sid} · ${id}`,
						};
					}),
				);
				session.check(signal);
				if (
					new Set(entries.map((e) => e.worker)).size !== entries.length ||
					new Set(entries.map((e) => e.windowId)).size !== entries.length ||
					entries.some((e) => workers.has(e.windowId) || find(sid, e.worker))
				) {
					throw new Error("Window or worker already assigned");
				}
				for (const entry of entries) session.assertAvailable(entry.windowId);
				for (const entry of entries) workers.set(entry.windowId, entry);
				try {
					const assigned = [];
					const images = [];
					for (const entry of entries) {
						const { images: frames, ...result } = await read(entry);
						assigned.push(result);
						images.push(...frames);
					}
					for (const entry of entries) session.check(signal, entry);
					return {
						ok: true,
						session_id: sid,
						workers: assigned,
						...(input.assignments ? {} : assigned[0]),
						images,
					};
				} catch (error) {
					await Promise.all(entries.filter((e) => workers.get(e.windowId) === e).map(release));
					throw error;
				}
			}
			const entry = find(sid, name.parse(input.worker_id));
			if (!entry) throw new Error("Worker not found in this session");
			if (op === "observe") return read(entry);
			if (op === "release") {
				await release(entry);
				return { ok: true };
			}
			if (entry.status === "stopped") throw new Error("Worker stopped; release before reassigning");
			entry.status = op === "resume" ? "running" : op === "pause" ? "paused" : "stopped";
			entry.revision++;
			session.revoke(entry.windowId);
			await session.computer.hideCursor(entry.label);
			return { ok: true, ...describe(entry) };
		},
	);

	tool(
		"run_worker",
		"Run a batch on an assigned window. Use its returned token next.",
		runWorkerSchema,
		async (input, signal) => {
			const owner = find(input.session_id ?? "default", input.worker_id);
			if (!owner) throw new Error("Worker not found in this session");
			const record = session.token(input.observation_token, undefined, owner);
			const result = await session.execute(
				record,
				{
					steps: windowsSteps(input.steps),
					expect: input.expect,
					label: owner.label,
					screenshot: input.include_screenshot,
				},
				signal,
			);
			return { ...describe(owner), executed: result.steps.filter((step) => step.ok).length, ...result };
		},
	);

	tool(
		"run_parallel",
		"Run batches on distinct observed windows; each lane returns a fresh token.",
		parallel,
		async (input, signal) => {
			if (!!input.lanes === !!input.batches) throw new Error("Provide batches or lanes, not both");
			const lanes = (input.lanes ?? input.batches ?? []).map((item, index) => {
				const id = "id" in item ? item.id : item.app;
				const label = "cursor_label" in item ? (item.cursor_label ?? id) : id;
				const record = session.token(item.observation_token, "app" in item ? item.app : undefined);
				const steps = windowsSteps(item.steps);
				const hand = ("hand" in item ? item.hand : undefined) ?? (index % 2 ? "right" : "left");
				return { record, id, label, steps, hand, expect: item.expect };
			});
			if (
				new Set(lanes.map((l) => l.record.windowId)).size !== lanes.length ||
				new Set(lanes.map((l) => l.label)).size !== lanes.length ||
				new Set(lanes.map((l) => l.id)).size !== lanes.length
			) {
				throw new Error("Parallel lanes need distinct windows, ids and cursor labels");
			}
			await session.preflightParallel(lanes, signal, input.include_screenshot);
			const outcome = await new HandsCoordinator().run(
				lanes.map((l) => ({
					hand: l.hand,
					resources: [],
					run: () =>
						session.execute(
							l.record,
							{
								steps: l.steps,
								expect: l.expect,
								label: l.label,
								screenPoints: !!input.lanes,
								screenshot: input.include_screenshot,
							},
							signal,
						),
				})),
				{ policy: "always", signal },
			);
			const results = outcome.lanes.map((lane) => {
				const { images: _images, ...value } = lane.value ?? {};
				return {
					id: lanes[lane.index]?.id,
					hand: lane.hand,
					duration_ms: lane.durationMs,
					ok: lane.ok,
					...value,
					...(lane.error ? { error: String(lane.error) } : {}),
				};
			});
			return {
				ok: !outcome.aborted && results.every((l) => l.ok),
				overlap_ms: outcome.overlapMs,
				lanes: results,
				images: outcome.lanes.flatMap((l) => l.value?.images ?? []),
			};
		},
	);

	tool(
		"run_hands",
		"Ordered chunks on one window. Hold one unmodified key up to 1s through a coordinate click or drag no longer than the hold. Other input pairs serialize in auto; always refuses incompatible pairs. Native background vision can capture during input; hands.vision.image_index is zero-based among images.",
		runHandsSchema,
		async (input, signal) => {
			const initial = session.token(input.observation_token, input.app);
			const native =
				session.computer.delivery === "background" &&
				!session.driver.surfaces?.inputFor(initial.pid, initial.windowId);
			const chunks = (input.chunks ?? [input]).map((chunk, index) => {
				const keyboard = windowsSteps(chunk.keyboard ?? []);
				const pointer = windowsSteps(chunk.pointer ?? []);
				for (const lane of ["keyboard", "pointer", "vision"] as const) {
					if (chunk.intent?.[lane] && !chunk[lane]) throw new Error(`Missing ${lane} lane for intent`);
				}
				const keys = keyboard.flatMap((step) => {
					if (step.type === "press_keys") return windowsKeyEntries(step);
					if (step.type !== "type_text" || !step.text) throw new Error("Invalid keyboard lane action");
					return [];
				});
				for (const step of pointer) validateHandsPointer(initial, index, step);
				if ((chunk.vision?.settle_ms ?? 0) > 30_000 || (chunk.vision?.max_elements ?? 0) > 2_147_483_647)
					throw new Error("Windows vision requires settle_ms <= 30000 and max_elements within Int32");
				const heldKey =
					native && session.driver.heldPress && keyboard.length === 1 && input.overlap !== "never"
						? overlappingKey(keys, pointer)
						: undefined;
				if (!heldKey && input.overlap === "always" && keyboard.length && pointer.length)
					throw new Error("These Windows hands cannot overlap; use a plain held key and coordinate click or drag");
				const watch = chunk.vision !== undefined && chunk.vision.include_screenshot !== false;
				const duringInput = watch && keyboard.length + pointer.length > 0 && input.overlap !== "never";
				const parallelCapture = !!(duringInput && native && session.driver.prepareWindowCapture);
				if (duringInput && input.overlap === "always" && !parallelCapture)
					throw new Error("This window cannot capture vision during input");
				return {
					steps: heldKey ? pointer : [...keyboard, ...pointer],
					...(heldKey ? { heldKey } : {}),
					...(chunk.vision ? { vision: chunk.vision } : {}),
					expect: verifyExpectSchema.optional().parse(chunk.expect),
					parallelCapture,
					screenshot: (watch && !parallelCapture) || input.include_screenshot,
				};
			});
			let token = input.observation_token;
			const results = [];
			const images = [];
			const reports: {
				chunk: number;
				status: "completed" | "failed";
				overlap_ms: number;
				vision?: ReturnType<typeof visionReport>;
			}[] = [];
			let overlapMs = 0;
			for (const [index, chunk] of chunks.entries()) {
				const { images: frames, ...result } = await session.execute(session.token(token, input.app), chunk, signal);
				overlapMs += result.overlap_ms ?? 0;
				images.push(...frames);
				const image = chunk.vision?.include_screenshot === false ? undefined : frames.at(-1);
				reports.push({
					chunk: index,
					status: result.ok ? "completed" : "failed",
					overlap_ms: result.overlap_ms ?? 0,
					...(chunk.vision ? { vision: visionReport(image, images.length - 1, chunk.parallelCapture) } : {}),
				});
				results.push(result);
				if (!result.ok) break;
				token = result.observation_token;
			}
			if (input.chunks && input.expect && results.at(-1)?.ok) {
				const { images: _frames, ...result } = await session.execute(
					session.token(token, input.app),
					{ steps: [], expect: input.expect },
					signal,
				);
				results.push(result);
			}
			const hands = {
				policy: input.overlap ?? "auto",
				overlap_ms: overlapMs,
				...(input.chunks
					? {
							stoppedEarly: reports.some((r) => r.status === "failed"),
							chunks: chunks.map((_, i) => reports[i] ?? { chunk: i, status: "skipped", overlap_ms: 0 }),
						}
					: { vision: reports[0]?.vision }),
			};
			return { ...results.at(-1), chunks: results, overlap_ms: overlapMs, hands, images };
		},
	);
}
