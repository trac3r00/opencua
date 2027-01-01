import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WindowInfo } from "@opencua/core";
import { describeUserStop, resolveStateDir } from "@opencua/core/light";
import { parseImageDimensions } from "@opencua/core/windows";
import { z } from "zod/v4";
import { textResult } from "./text-result.js";
import { finalizeMovie, movieHeader } from "./windows-jpeg-movie.js";
import { type StartWindowsAudio, startWindowsAudio } from "./windows-process-audio.js";
import type { WindowsSession } from "./windows-session.js";

// The Mac schema lives with its native recorder; Windows must not load that runtime.
const schema = z.strictObject({
	op: z.enum(["start", "stop", "list"]),
	app: z.string().min(1).optional(),
	window_id: z.number().int().positive().optional(),
	audio: z.boolean().optional(),
	max_seconds: z.number().int().min(1).max(600).optional(),
	path: z.string().min(1).optional(),
	recording_id: z.string().min(1).optional(),
});

const FPS = 5;
type StopCause = "request" | "max_seconds" | "exit" | "user-stopped";

interface Target {
	readonly recording_id: string;
	readonly path: string;
	readonly app: string;
	readonly pid: number;
	readonly window_id: number;
	readonly max_seconds: number;
}

function record(
	session: WindowsSession,
	target: Target,
	signal: AbortSignal,
	window: WindowInfo,
	startAudio?: StartWindowsAudio,
) {
	const { recording_id, pid, window_id, path, max_seconds } = target;
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const directory = mkdtempSync(join(dirname(path), ".opencua-"));
	const output = join(directory, "video.mov");
	const stream = createWriteStream(output, { flags: "wx", mode: 0o600 });
	const pcm = join(directory, "app.pcm");
	let audio: ReturnType<StartWindowsAudio> | undefined;
	let siblings: WindowInfo[] = [];
	let started = performance.now();
	const sizes: number[] = [];
	let width = 0;
	let height = 0;
	let latest: Buffer | undefined;
	let pending = false;
	let failure: unknown;
	let reason: StopCause | undefined;
	let state = "recording";
	let tick: NodeJS.Timeout | undefined;
	let deadline = setTimeout(() => finish("max_seconds"), max_seconds * 1000 + (startAudio ? 12_000 : 0));
	const describe = () => ({
		...target,
		audio: Boolean(startAudio),
		...(startAudio ? { audio_source: "app", audio_scope: "single-process" } : {}),
		width,
		height,
		state,
		elapsed_s: reason ? sizes.length / FPS : Math.round((performance.now() - started) / 100) / 10,
		frames: sizes.length,
	});

	function finish(cause: StopCause, error?: unknown) {
		if (reason) return;
		reason = cause;
		failure = error;
		clearTimeout(deadline);
		clearInterval(tick);
		latest = undefined;
		audio?.stop();
		// Flush written samples, but never wait for an outstanding screenshot.
		stream.end();
	}

	function assertReadable() {
		session.assertReadable(window);
		for (const sibling of siblings) {
			const refusal = session.readRefusal(sibling);
			if (refusal) throw new Error(`App audio unavailable: ${refusal.message}`);
		}
	}

	async function checkAudioScope() {
		const inventory = await session.driver.listWindows();
		siblings = inventory.filter((candidate) => candidate.processId === pid);
		if (!siblings.some((candidate) => candidate.id === window_id && candidate.bundleId === window.bundleId))
			throw new Error("App audio target disappeared or changed");
		assertReadable();
	}

	stream.on("error", (error) => {
		if (reason) failure = error;
		else finish("exit", error);
	});
	const done = new Promise<void>((resolve) => stream.once("close", resolve))
		.then(async () => {
			clearTimeout(deadline);
			clearInterval(tick);
			latest = undefined;
			await audio?.done;
			if (failure) throw failure;
			if (!reason || !sizes.length) throw new Error("Recording ended without a frame");
			if (audio) await checkAudioScope();
			assertReadable();
			const { bytes, audioPeak } = finalizeMovie(
				output,
				{ width, height, fps: FPS, sizes },
				audio ? pcm : undefined,
			);
			if (statSync(output).size !== bytes) throw new Error("Incomplete recording");
			// Publish atomically without replacing even a file created after start.
			linkSync(output, path);
			const file = { recording_id, path, window_id, width, height, bytes };
			return {
				...file,
				frames: sizes.length,
				duration_s: sizes.length / FPS,
				has_audio: audioPeak !== undefined,
				...(audio ? { audio_peak: audioPeak ?? 0 } : {}),
				stopped_by: reason,
			};
		})
		.finally(() => rmSync(directory, { recursive: true, force: true }));
	done.then(
		() => {
			state = "finished";
		},
		() => {
			state = "failed";
		},
	);

	async function capture() {
		pending = true;
		try {
			if (startAudio) await checkAudioScope();
			if (reason) return;
			assertReadable();
			const frame = await session.driver.screenshot({ pid, windowId: window_id, format: "jpeg" });
			if (reason || state !== "recording") return;
			assertReadable();
			if (session.stop.status().stopped) return finish("user-stopped");
			const { data } = frame;
			if (
				frame.mimeType !== "image/jpeg" ||
				data.length < 4 ||
				data.readUInt16BE(0) !== 0xffd8 ||
				data.readUInt16BE(data.length - 2) !== 0xffd9
			)
				throw new Error("Expected a complete JPEG window capture");
			const pixels = parseImageDimensions(data);
			if (!pixels.width || !pixels.height || pixels.width !== frame.width || pixels.height !== frame.height)
				throw new Error("JPEG dimensions disagree with window capture");
			if (sizes.length && (width !== frame.width || height !== frame.height)) throw new Error("Window size changed");
			width = frame.width;
			height = frame.height;
			latest = frame.data;
		} finally {
			pending = false;
		}
	}

	function sample() {
		if (reason || !latest) return;
		try {
			if (session.stop.status().stopped) return finish("user-stopped");
			// Even a pending capture can outlive a worker assignment or a lease.
			assertReadable();
			if (stream.writableNeedDrain) return;
			stream.write(latest);
			sizes.push(latest.length);
			// Hold the last frame if the driver takes longer than a tick. Never queue screenshots.
			if (!pending) void capture().catch((error) => finish("exit", error));
		} catch (error) {
			finish("exit", error);
		}
	}

	const cancel = () => finish("exit", new Error("Recording start cancelled"));
	signal.addEventListener("abort", cancel, { once: true });
	const ready = once(stream, "open")
		.then(async () => {
			if (reason || signal.aborted) return cancel();
			if (session.stop.status().stopped) return finish("user-stopped");
			stream.write(movieHeader);
			await capture();
			if (reason || !latest) return;
			if (startAudio) {
				audio = startAudio(window, pcm, max_seconds, async () => {
					await checkAudioScope();
					signal.throwIfAborted();
					if (reason || session.stop.status().stopped) throw new Error("Audio stopped before activation");
				});
				void audio.done.catch((error) => finish("exit", error));
				await audio.ready;
				if (reason) return;
				clearTimeout(deadline);
				started = performance.now();
				deadline = setTimeout(() => finish("max_seconds"), max_seconds * 1000);
			}
			sample();
			if (!reason) tick = setInterval(sample, 1000 / FPS);
		})
		.catch((error) => finish("exit", error));
	return {
		describe,
		async start() {
			try {
				await Promise.race([ready, done]);
				if (reason || !sizes.length) await done;
				return describe();
			} finally {
				signal.removeEventListener("abort", cancel);
			}
		},
		stop(cause: StopCause) {
			if (state === "recording") finish(cause);
			return done;
		},
	};
}

export function registerWindowsRecording(
	server: McpServer,
	session: WindowsSession,
	startAudio: StartWindowsAudio = startWindowsAudio,
): () => Promise<void> {
	const recordings = new Map<string, ReturnType<typeof record>>();
	let disposed = false;
	server.registerTool(
		"record_window",
		{
			description:
				"Record one Windows app window to a new JPEG .mov (5 fps). Start: app, window_id?, audio? (all windows of one single-process app, no microphone or device mix), max_seconds (60, max 600), path?; stop: recording_id; list.",
			inputSchema: schema,
			annotations: { readOnlyHint: false, destructiveHint: false },
		},
		async (input, { signal }) => {
			if (input.audio && input.op !== "start") throw new Error("audio applies to start only");
			switch (input.op) {
				case "list": {
					const list = [...recordings.values()].map((item) => item.describe());
					return textResult(JSON.stringify({ recordings: list }));
				}
				case "stop": {
					if (!input.recording_id) throw new Error("stop needs recording_id");
					const item = recordings.get(input.recording_id);
					if (!item) throw new Error(`no recording ${input.recording_id}`);
					return textResult(JSON.stringify(await item.stop("request")));
				}
				case "start": {
					if (!input.app) throw new Error("start needs app");
					const status = session.stop.status();
					if (status.stopped) throw new Error(describeUserStop(status));
					const window = await session.resolve(input.app, input.window_id);
					session.assertReadable(window);
					const { id, processId } = window;
					signal.throwIfAborted();
					if (disposed) throw new Error("Recording server closed");
					if (!(id > 0 && processId > 0)) throw new Error("Recording requires a specific window and process");
					const recording_id = `rec-${randomUUID()}`;
					const path = resolve(input.path ?? join(resolveStateDir(), "recordings", `${id}-${recording_id}.mov`));
					if (extname(path).toLowerCase() !== ".mov") throw new Error("path must name a .mov file");
					if (existsSync(path)) throw new Error(`path ${path} already exists; recordings never overwrite a file`);
					const history = [...recordings.values()].map((item) => item.describe());
					if (history.some((r) => r.state === "recording" && (r.window_id === id || r.path === path))) {
						throw new Error("Window or output path already being recorded");
					}
					for (const old of history.filter((r) => r.state !== "recording").slice(0, -50)) {
						recordings.delete(old.recording_id);
					}
					const target = { recording_id, path, window_id: id, app: input.app, pid: processId };
					const item = record(
						session,
						{ ...target, max_seconds: input.max_seconds ?? 60 },
						signal,
						window,
						input.audio ? startAudio : undefined,
					);
					recordings.set(recording_id, item);
					try {
						return textResult(JSON.stringify(await item.start()));
					} catch (error) {
						recordings.delete(recording_id);
						throw error;
					}
				}
			}
		},
	);
	return async () => {
		disposed = true;
		await Promise.allSettled([...recordings.values()].map((item) => item.stop("exit")));
	};
}
