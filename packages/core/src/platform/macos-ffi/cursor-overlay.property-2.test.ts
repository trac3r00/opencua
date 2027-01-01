import { describe, expect, it, jest } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { exhaustive, forAll, forAllAsync, gen, vi } from "@opencua/test-support";

import { withCursorIdentity } from "../../computer/cursor-scope.js";
import type { CursorMotionConfig } from "./cursor-motion-config.js";
import { type OverlayTransport, createCursorOverlay, defaultSocketTransport } from "./cursor-overlay.js";

class FakeSocket extends EventEmitter {
	writes: string[] = [];
	timeouts = 0;
	write(data: string): boolean {
		this.writes.push(data);
		return true;
	}
	end(data?: string): this {
		if (data !== undefined) this.writes.push(data);
		return this;
	}
	destroy(error?: Error): this {
		if (error !== undefined && this.listenerCount("error") > 0) this.emit("error", error);
		return this;
	}
	setTimeout(): this {
		this.timeouts += 1;
		return this;
	}
}

function asSocket(socket: FakeSocket): Socket {
	return socket as unknown as Socket;
}

const noSpawn = () => ({
	on: () => undefined,
	unref: () => undefined,
});

describe("#given the default socket transport #when commands are sent #then motion planning is selected by kind", () => {
	it.failing(
		"#given any overlay command pid direct and motion #when sent through the socket transport #then only non-direct set commands are motion planned and others are verbatim (invariant inv-677)",
		() => {
			const motion: CursorMotionConfig = { style: "adaptive" };
			const commands = [
				"set 1 2\n",
				"track 1 2\n",
				"mode pointer\n",
				"hide\n",
				"highlight 1 2 3 4\n",
				"frame 1 2 3 4\n",
			];
			const run = exhaustive(
				[commands, [undefined, 0, 7, -1, 1.5], [true, false], [true, false]] as const,
				(command, pid, direct, withMotion) => {
					const sockets: FakeSocket[] = [];
					const transport = defaultSocketTransport(
						() => 0,
						noSpawn,
						withMotion ? motion : undefined,
						"/nonexistent/test.sock",
						() => {
							const socket = new FakeSocket();
							sockets.push(socket);
							return asSocket(socket);
						},
					);
					transport.send(command, pid, direct);
					const socket = sockets[0];
					if (socket === undefined) throw new Error("no socket");
					socket.emit("connect");
					const isSet = command.startsWith("set ");
					const planned = isSet && !direct && withMotion;
					expect(socket.timeouts > 0).toBe(planned);
					if (!planned) {
						const body = direct && isSet ? command.replace(/^set /, "set-direct ") : command;
						expect(socket.writes).toEqual([pid === undefined ? body : `pid ${pid} ${body}`]);
					}
				},
			);
			expect(run.cases).toBe(120);
		},
	);
});

describe("#given a failing overlay daemon #when querying state #then it resolves null quickly", () => {
	it("#given a deadline and a misbehaving socket #when queryState runs #then it resolves null within the deadline after at most 3 attempts (invariant inv-679)", async () => {
		const run = await forAllAsync(
			gen.tuple(
				gen.pick([0, -5, 1, 5, 10, Number.NaN, 150, 151, 350]),
				gen.pick(["throws", "errors", "ends", "oversized", "malformed", "silent"]),
			),
			async ([deadlineMs, behavior]) => {
				let attempts = 0;
				const transport = defaultSocketTransport(
					() => 0,
					noSpawn,
					undefined,
					"/nonexistent/test.sock",
					() => {
						attempts += 1;
						if (behavior === "throws") throw new Error("connect failed");
						const socket = new FakeSocket();
						setImmediate(() => {
							socket.emit("connect");
							if (behavior === "errors") socket.destroy(new Error("boom"));
							else if (behavior === "ends") socket.emit("end");
							else if (behavior === "oversized") socket.emit("data", Buffer.from("a".repeat(5000)));
							else if (behavior === "malformed") socket.emit("data", Buffer.from("garbage\n"));
						});
						return asSocket(socket);
					},
				);
				// Simulated time: elapsed is the sum of the waits queryState chose, not how fast a loaded runner ran them.
				jest.useFakeTimers();
				let settled: { readonly result: unknown; readonly elapsed: number } | undefined;
				try {
					const started = Date.now();
					const querying = transport.queryState({ deadlineMs }).then((result) => {
						settled = { result, elapsed: Date.now() - started };
					});
					await vi.runAllTimersAsync();
					if (settled === undefined) {
						throw new Error(
							`queryState pending after timer drain: ${behavior}, deadline ${deadlineMs}, attempts ${attempts}`,
						);
					}
					await querying;
				} finally {
					jest.useRealTimers();
				}
				expect(settled.result).toBeNull();
				expect(attempts).toBeLessThanOrEqual(3);
				if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) expect(attempts).toBe(0);
				if (deadlineMs > 0 && behavior === "throws") {
					const expectedAttempts = Math.min(3, Math.ceil(deadlineMs / 150));
					expect(attempts).toBe(expectedAttempts);
					expect(settled.elapsed).toBe((expectedAttempts - 1) * 150);
				}
				expect(settled.elapsed).toBeLessThanOrEqual(Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs) : 0);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});

describe("#given an overlay with scoped identities #when commands run and close #then transports and hides are per identity", () => {
	it("#given random scoped commands and a sometimes throwing factory #when close runs once #then each identity has at most one factory call and one hide per pid (invariant inv-680)", () => {
		const identities = [undefined, "a", "b"] as const;
		const op = gen.record({
			identity: gen.pick(identities),
			pid: gen.pick([undefined, 1, 2, 3]),
			kind: gen.pick(["set", "track", "highlight", "mode", "hide", "state"]),
		});
		const run = forAll(
			gen.array(op, { max: 20 }),
			(ops) => {
				const calls = new Map<string | undefined, number>();
				const transports = new Map<string | undefined, OverlayTransport & { sends: string[] }>();
				const overlay = createCursorOverlay((identity) => {
					calls.set(identity, (calls.get(identity) ?? 0) + 1);
					if (identity === "b") throw new Error("factory failed");
					const sends: string[] = [];
					const transport = {
						sends,
						send(command: string, pid?: number) {
							sends.push(`${pid === undefined ? "" : `pid ${pid} `}${command}`);
						},
						close() {},
					};
					transports.set(identity, transport);
					return transport;
				});
				const seen = new Map<string | undefined, Set<number>>();
				for (const step of ops) {
					const act = (): void => {
						if (step.kind === "set") overlay.set({ x: 1, y: 2 }, step.pid);
						else if (step.kind === "track") overlay.track?.({ x: 1, y: 2 }, step.pid);
						else if (step.kind === "highlight") overlay.highlight({ x: 1, y: 2, width: 3, height: 4 }, step.pid);
						else if (step.kind === "mode") overlay.setMode("pointer", step.pid);
						else if (step.kind === "hide") overlay.hide(step.pid);
						else void overlay.state?.();
					};
					if (step.identity === undefined) act();
					else withCursorIdentity(step.identity, act);
					if (step.pid !== undefined && step.kind !== "state") {
						const pids = seen.get(step.identity) ?? new Set<number>();
						pids.add(step.pid);
						seen.set(step.identity, pids);
					}
				}
				const before = new Map<string | undefined, number>();
				for (const [identity, transport] of transports) before.set(identity, transport.sends.length);
				overlay.close();
				for (const count of calls.values()) expect(count).toBe(1);
				for (const [identity, transport] of transports) {
					const after = transport.sends.slice(before.get(identity) ?? 0);
					const expected = [...(seen.get(identity) ?? new Set<number>())].map((pid) => `pid ${pid} hide\n`).sort();
					expect([...after].sort()).toEqual(expected);
				}
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});
