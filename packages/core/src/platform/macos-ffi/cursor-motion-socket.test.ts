import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { type Server, Socket, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "@opencua/test-support";

import { type OverlayTransportFactory, createCursorOverlay, defaultSocketTransport } from "./cursor-overlay.js";

// Each renderer test serves its own socket; the human desktop's overlay daemon is never started or reached.
const endpoint = { path: "" };
// cursor-overlay swallows a failed daemon start, so each attempt is recorded and checked after every test.
const spawnAttempts: string[] = [];
function refuseSpawn(): never {
	spawnAttempts.push("overlay daemon");
	throw new Error("A renderer test attempted to start the overlay daemon.");
}
const connectEndpoint = (): Socket => connect(endpoint.path);
const endpointTransport: OverlayTransportFactory = (_identity, _owner, motion) =>
	defaultSocketTransport(Date.now, refuseSpawn, motion, endpoint.path, connectEndpoint);

let directory: string | undefined;
let server: Server | undefined;

afterEach(async () => {
	if (server !== undefined) {
		await new Promise<void>((resolve, reject) => {
			server?.close((error) => (error === undefined ? resolve() : reject(error)));
		});
		server = undefined;
	}
	if (directory !== undefined) {
		await rm(directory, { recursive: true, force: true });
		directory = undefined;
	}
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	expect(spawnAttempts.splice(0)).toEqual([]);
});

describe("#given renderer motion defaults #when a cursor moves #then optional saved settings stay independent", () => {
	it.each([
		{ environment: undefined, motion: undefined, adaptive: true },
		{ environment: "", motion: undefined, adaptive: true },
		{ environment: "off", motion: undefined, adaptive: false },
		{ environment: undefined, motion: null, adaptive: false },
	])(
		"uses adaptive=$adaptive for environment=$environment and motion=$motion",
		async ({ environment, motion, adaptive }) => {
			vi.stubEnv("OPENCUA_CURSOR_MOTION", environment);
			directory = await mkdtemp(join(tmpdir(), "opencua-renderer-motion-"));
			endpoint.path = join(directory, "overlay.sock");
			const events = new EventEmitter();
			const commands: string[] = [];
			server = createServer((socket) => {
				let buffer = "";
				socket.on("data", (chunk: Buffer) => {
					buffer += chunk.toString("utf8");
					let end = buffer.indexOf("\n");
					while (end >= 0) {
						const line = buffer.slice(0, end);
						buffer = buffer.slice(end + 1);
						commands.push(line);
						if (line === "state") {
							socket.write('{"x":120,"y":180,"shown":true,"reducedMotion":false}\n');
						}
						if (line === "hide") events.emit("hidden");
						end = buffer.indexOf("\n");
					}
				});
			});
			const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
			server.listen(endpoint.path);
			await listening;
			const hidden = once(events, "hidden", { signal: AbortSignal.timeout(5_000) });
			const overlay = createCursorOverlay(endpointTransport, motion);

			overlay.set({ x: 640, y: 360 });
			overlay.hide();
			await hidden;
			overlay.close();

			if (adaptive) {
				expect(commands[0]).toBe("state");
				const trajectory = commands[1];
				if (trajectory === undefined) throw new Error("missing renderer trajectory");
				expect(JSON.parse(trajectory.slice("trajectory ".length))).toMatchObject({ style: "adaptive" });
				expect(commands[2]).toBe("hide");
			} else {
				expect(commands).toEqual(["set 640 360", "hide"]);
			}
		},
	);
});

describe("#given a cursor the overlay does not show yet #when the agent glides it to a target #then it enters from the pointer's last place", () => {
	it("plays a trajectory that starts at the glide's origin and ends on the target, instead of popping up there", async () => {
		directory = await mkdtemp(join(tmpdir(), "opencua-motion-entry-"));
		endpoint.path = join(directory, "overlay.sock");
		const events = new EventEmitter();
		const commands: string[] = [];
		server = createServer((socket) => {
			let buffer = "";
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				let end = buffer.indexOf("\n");
				while (end >= 0) {
					const line = buffer.slice(0, end);
					buffer = buffer.slice(end + 1);
					commands.push(line);
					if (line === "state") socket.write('{"x":0,"y":0,"shown":false,"reducedMotion":false}\n');
					if (line.startsWith("trajectory ")) events.emit("trajectory", line);
					end = buffer.indexOf("\n");
				}
			});
		});
		const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
		server.listen(endpoint.path);
		await listening;
		const played = once(events, "trajectory", { signal: AbortSignal.timeout(5_000) });
		const overlay = createCursorOverlay(endpointTransport, { style: "classic" });

		const glide = overlay.glide?.({ x: 640, y: 360 }, { x: 40, y: 60 });
		const [line] = await played;
		await glide;
		overlay.close();

		if (typeof line !== "string") throw new Error("missing trajectory");
		const packet: unknown = JSON.parse(line.slice("trajectory ".length));
		if (typeof packet !== "object" || packet === null || !("samples" in packet) || !Array.isArray(packet.samples)) {
			throw new Error("trajectory without samples");
		}
		const first: unknown = packet.samples[0];
		const last: unknown = packet.samples.at(-1);
		if (!Array.isArray(first) || !Array.isArray(last)) throw new Error("malformed samples");
		expect(Math.hypot(Number(first[1]) - 40, Number(first[2]) - 60)).toBeLessThan(2);
		expect(Math.hypot(Number(last[1]) - 640, Number(last[2]) - 360)).toBeLessThan(2);
	});
});

describe("#given an overlay that cannot say where its cursor is #when a click's glide is sent #then the cursor still goes to the click", () => {
	it("places it there without a trajectory when the overlay closes the connection before answering", async () => {
		directory = await mkdtemp(join(tmpdir(), "opencua-motion-fallback-"));
		endpoint.path = join(directory, "overlay.sock");
		const events = new EventEmitter();
		const commands: string[] = [];
		server = createServer((socket) => {
			let buffer = "";
			socket.on("error", () => undefined);
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				let end = buffer.indexOf("\n");
				while (end >= 0) {
					const line = buffer.slice(0, end);
					buffer = buffer.slice(end + 1);
					commands.push(line);
					if (line.endsWith("state")) socket.end();
					if (line.endsWith("hide")) events.emit("hidden");
					end = buffer.indexOf("\n");
				}
			});
		});
		const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
		server.listen(endpoint.path);
		await listening;
		const hidden = once(events, "hidden", { signal: AbortSignal.timeout(5_000) });
		const overlay = createCursorOverlay(endpointTransport, { style: "classic" });

		await overlay.glide?.({ x: 640, y: 360 }, { x: 40, y: 60 }, 4242);
		overlay.close();
		await hidden;

		expect(commands).toEqual(["pid 4242 state", "pid 4242 set 640 360", "pid 4242 hide"]);
	});

	it("sends the move and the command after it once each when the connection fails before the answer", async () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const sent: string[] = [];
		const failingWhilePlanning = (): Socket => {
			const socket = new Socket();
			socket.write = (data: unknown) => {
				sent.push(String(data));
				if (data === "state\n") socket.destroy(new Error("ECONNRESET"));
				return true;
			};
			socket.end = () => socket.destroy();
			queueMicrotask(() => socket.emit("connect"));
			return socket;
		};
		vi.useFakeTimers();
		try {
			const transport = defaultSocketTransport(
				Date.now,
				refuseSpawn,
				{ style: "classic" },
				"unused.sock",
				failingWhilePlanning,
			);
			transport.send("set 640 360\n");
			transport.send("hide\n");
			await transport.flush(5_000);
			await vi.runAllTimersAsync();
		} finally {
			vi.useRealTimers();
		}

		expect(sent).toEqual(["state\n", "set 640 360\n", "hide\n"]);
		expect(stderr).toHaveBeenCalledTimes(1);
	});
});

describe("#given configured motion over a real socket #when commands arrive together #then they stay ordered", () => {
	it("queries state before planning and finishes the trajectory before mode and hide delivery", async () => {
		directory = await mkdtemp(join(tmpdir(), "opencua-motion-test-"));
		endpoint.path = join(directory, "overlay.sock");
		const events = new EventEmitter();
		const commands: string[] = [];
		server = createServer((socket) => {
			let buffer = "";
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				let end = buffer.indexOf("\n");
				while (end >= 0) {
					const line = buffer.slice(0, end);
					buffer = buffer.slice(end + 1);
					commands.push(line);
					if (line === "state") {
						socket.write('{"x":120,"y":180,"shown":true,"reducedMotion":false}\n');
					}
					if (line === "hide") {
						events.emit("hidden");
					}
					end = buffer.indexOf("\n");
				}
			});
		});
		const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
		server.listen(endpoint.path);
		await listening;
		const hidden = once(events, "hidden", { signal: AbortSignal.timeout(5_000) });
		const transport = defaultSocketTransport(
			Date.now,
			refuseSpawn,
			{ style: "magnetic" },
			endpoint.path,
			connectEndpoint,
		);

		transport.send("set 640 360\n");
		transport.send("mode thinking\n");
		transport.send("hide\n");
		transport.close();
		await hidden;

		expect(commands).toHaveLength(4);
		expect(commands[0]).toBe("state");
		expect(commands[2]).toBe("mode thinking");
		expect(commands[3]).toBe("hide");
		const trajectory = commands[1];
		if (trajectory === undefined) {
			throw new Error("Expected a trajectory command");
		}
		const payload: unknown = JSON.parse(trajectory.slice("trajectory ".length));
		expect(payload).toMatchObject({
			style: "magnetic",
			samples: expect.arrayContaining([
				[0, 120, 180, Math.PI / 4],
				[expect.any(Number), 640, 360, Math.PI / 4],
			]),
		});
	});

	it("answers malformed state with a move that needs no trajectory and still delivers the next hide", async () => {
		directory = await mkdtemp(join(tmpdir(), "opencua-motion-test-"));
		endpoint.path = join(directory, "overlay.sock");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const events = new EventEmitter();
		const commands: string[] = [];
		server = createServer((socket) => {
			let buffer = "";
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				let end = buffer.indexOf("\n");
				while (end >= 0) {
					const command = buffer.slice(0, end + 1);
					buffer = buffer.slice(end + 1);
					commands.push(command);
					if (command === "state\n") {
						socket.write('{"x":"invalid","y":180,"shown":true,"reducedMotion":false}\n');
					} else if (command === "hide\n") {
						events.emit("hidden");
					}
					end = buffer.indexOf("\n");
				}
			});
		});
		const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
		server.listen(endpoint.path);
		await listening;
		const hidden = once(events, "hidden", { signal: AbortSignal.timeout(5_000) });
		const transport = defaultSocketTransport(
			Date.now,
			refuseSpawn,
			{ style: "signature_arc" },
			endpoint.path,
			connectEndpoint,
		);

		transport.send("set 640 360\n");
		transport.send("hide\n");
		await hidden;

		expect(commands).toEqual(["state\n", "set 640 360\n", "hide\n"]);
		expect(stderr).toHaveBeenCalledTimes(1);
	});

	it.each(["magnetic", "adaptive"] as const)("plans %s motion from the selected pid marker's state", async (style) => {
		directory = await mkdtemp(join(tmpdir(), "opencua-motion-test-"));
		endpoint.path = join(directory, "overlay.sock");
		const events = new EventEmitter();
		const commands: string[] = [];
		server = createServer((socket) => {
			let buffer = "";
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				let end = buffer.indexOf("\n");
				while (end >= 0) {
					const command = buffer.slice(0, end + 1);
					buffer = buffer.slice(end + 1);
					commands.push(command);
					if (command === "pid 321 state\n") {
						socket.write('{"x":120,"y":180,"shown":true,"reducedMotion":false}\n');
					}
					if (command === "pid 321 mode thinking\n") {
						events.emit("complete");
					}
					end = buffer.indexOf("\n");
				}
			});
		});
		const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
		server.listen(endpoint.path);
		await listening;
		const complete = once(events, "complete", { signal: AbortSignal.timeout(5_000) });
		const transport = defaultSocketTransport(Date.now, refuseSpawn, { style }, endpoint.path, connectEndpoint);

		transport.send("set 640 360\n", 321);
		transport.send("mode thinking\n", 321);
		await complete;

		expect(commands).toHaveLength(3);
		expect(commands[0]).toBe("pid 321 state\n");
		expect(commands[2]).toBe("pid 321 mode thinking\n");
		const trajectory = commands[1];
		if (trajectory === undefined) throw new Error("missing pid trajectory");
		expect(trajectory.startsWith("pid 321 trajectory ")).toBe(true);
		const payload: unknown = JSON.parse(trajectory.slice("pid 321 trajectory ".length));
		expect(payload).toMatchObject({
			style,
			samples: expect.arrayContaining([
				[0, 120, 180, Math.PI / 4],
				[expect.any(Number), 640, 360, Math.PI / 4],
			]),
		});
	});

	it("sends direct pid samples without querying state or planning motion", async () => {
		directory = await mkdtemp(join(tmpdir(), "opencua-motion-test-"));
		endpoint.path = join(directory, "overlay.sock");
		const events = new EventEmitter();
		const commands: string[] = [];
		server = createServer((socket) => {
			let buffer = "";
			socket.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				let end = buffer.indexOf("\n");
				while (end >= 0) {
					commands.push(buffer.slice(0, end + 1));
					buffer = buffer.slice(end + 1);
					if (commands.length === 3) events.emit("complete");
					end = buffer.indexOf("\n");
				}
			});
		});
		const listening = once(server, "listening", { signal: AbortSignal.timeout(5_000) });
		server.listen(endpoint.path);
		await listening;
		const complete = once(events, "complete", { signal: AbortSignal.timeout(5_000) });
		const transport = defaultSocketTransport(
			Date.now,
			refuseSpawn,
			{ style: "magnetic" },
			endpoint.path,
			connectEndpoint,
		);

		transport.send("set 10 20\n", 321, true);
		transport.send("set 30 40\n", 321, true);
		transport.send("set 50 60\n", 321, true);
		await complete;

		expect(commands).toEqual([
			"pid 321 set-direct 10 20\n",
			"pid 321 set-direct 30 40\n",
			"pid 321 set-direct 50 60\n",
		]);
	});
});
