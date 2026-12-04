import { describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";

import { withCursorIdentity } from "../../computer/cursor-scope.js";

const realFs = await import("node:fs");
mock.module("node:fs", () => ({ ...realFs, existsSync: () => true }));
const { agentPaced, createCursorOverlay, defaultSocketTransport, glideWaitMilliseconds, GLIDE_WAIT_CAP_MILLISECONDS } =
	await import("./cursor-overlay.js");

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

type Step =
	| { readonly kind: "set"; readonly x: number; readonly y: number }
	| { readonly kind: "hide" }
	| { readonly kind: "mode"; readonly mode: "pointer" | "scroll" | "thinking" | "click" };

const stepGen = gen.oneOf<Step>(
	gen.map(
		gen.tuple<[number, number]>(gen.int(-5000, 5000), gen.int(-5000, 5000)),
		([x, y]): Step => ({ kind: "set", x, y }),
	),
	gen.constant<Step>({ kind: "hide" }),
	gen.map(gen.pick(["pointer", "scroll", "thinking", "click"] as const), (mode): Step => ({ kind: "mode", mode })),
);

function stepText(step: Step): string {
	if (step.kind === "set") return `set ${step.x} ${step.y}\n`;
	if (step.kind === "hide") return "hide\n";
	return `mode ${step.mode}\n`;
}

describe("#given cursor overlay properties", () => {
	it("#given commands under mixed identities #when sent and closed #then each identity has its own transport and ordered commands (fix e64ca67)", () => {
		const identities = ["a", "b", "c", undefined] as const;
		const run = forAll(
			gen.array(gen.tuple<[string | undefined, Step]>(gen.pick(identities), stepGen), { min: 1, max: 25 }),
			(steps) => {
				const created: { identity: string | undefined; sends: string[]; closes: number }[] = [];
				const overlay = createCursorOverlay((identity) => {
					const record = { identity, sends: [] as string[], closes: 0 };
					created.push(record);
					return {
						send(command: string) {
							record.sends.push(command);
						},
						close() {
							record.closes += 1;
						},
					};
				});
				for (const [identity, step] of steps) {
					const issue = (): void => {
						if (step.kind === "set") overlay.set({ x: step.x, y: step.y });
						else if (step.kind === "hide") overlay.hide();
						else overlay.setMode(step.mode);
					};
					if (identity === undefined) issue();
					else withCursorIdentity(identity, issue);
				}
				overlay.close();
				const distinct = [...new Set(steps.map(([identity]) => identity))];
				expect(created.map((record) => record.identity)).toEqual(distinct);
				for (const record of created) {
					expect(record.sends).toEqual(
						steps.filter(([identity]) => identity === record.identity).map(([, step]) => stepText(step)),
					);
					expect(record.closes).toBe(1);
				}
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it("#given a spawn that fails asynchronously #when commands are sent over time #then it spawns once and reports once without crashing (fix b3748ba)", async () => {
		const run = await forAllAsync(
			gen.tuple<[[string, number][], string]>(
				gen.array(
					gen.tuple<[string, number]>(
						gen.pick(["set 10 10\n", "hide\n", "mode thinking\n", "highlight 1 2 3 4\n"]),
						gen.pick([0, 5, 999, 1000, 1500, 60_000]),
					),
					{ min: 1, max: 8 },
				),
				gen.string({ chars: "abcENOT 019é😀", max: 12 }),
			),
			async ([sends, message]) => {
				const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
				const uncaught: unknown[] = [];
				const onUncaught = (error: unknown): void => {
					uncaught.push(error);
				};
				process.on("uncaughtException", onUncaught);
				let spawns = 0;
				let time = 0;
				try {
					const transport = defaultSocketTransport(
						() => time,
						() => {
							spawns += 1;
							const child = new EventEmitter();
							queueMicrotask(() => child.emit("error", new Error(message)));
							return {
								on: (event: "error", listener: (error: Error) => void) => child.on(event, listener),
								unref: () => undefined,
							};
						},
						undefined,
						"/nonexistent/opencua-test.sock",
						() => {
							throw new Error("ECONNREFUSED");
						},
					);
					for (const [command, delta] of sends) {
						time += delta;
						transport.send(command);
						await settle();
						await settle();
					}
					const reports = stderr.mock.calls.filter((call) =>
						String(call[0]).includes("cursor overlay unavailable"),
					);
					expect(uncaught).toEqual([]);
					expect(spawns).toBe(1);
					expect(reports.length).toBe(1);
				} finally {
					process.off("uncaughtException", onUncaught);
					stderr.mockRestore();
				}
			},
			{ cases: 40 },
		);
		expect(run.cases).toBe(40);
	});

	it.failing(
		"#given points and rects with extreme coordinates #when emitted #then every command is one line of decimal integers (invariant inv-674)",
		() => {
			const values = [
				0,
				1.5,
				-0.4,
				-7.6,
				123456.5,
				1e21,
				1e300,
				-1e22,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
			];
			const run = exhaustive<[number, number, number]>([values, values, [0, 1, 2, 3]], (a, b, which) => {
				const sends: string[] = [];
				const overlay = createCursorOverlay(() => ({
					send(command: string) {
						sends.push(command);
					},
					close() {
						/* fake */
					},
				}));
				if (which === 0) overlay.set({ x: a, y: b });
				else if (which === 1) overlay.track?.({ x: a, y: b });
				else if (which === 2) overlay.highlight({ x: a, y: b, width: b, height: a });
				else overlay.frame?.({ x: a, y: b, width: b, height: a }, 1);
				expect(sends.length).toBe(1);
				for (const command of sends) {
					expect(/^(?:set|track|highlight|frame) -?\d+ -?\d+(?: -?\d+ -?\d+)?\n$/.test(command)).toBe(true);
				}
			});
			expect(run.cases).toBe(484);
		},
	);

	it.failing(
		"#given any points #when computing the glide wait #then it is a finite integer within the cap (invariant inv-673)",
		() => {
			const coordinate = gen.oneOf(
				gen.float(-3000, 3000),
				gen.pick([0, 1, 1.99, 2, -1e300, 1e300, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
			);
			const run = forAll(
				gen.tuple<[string, number, number, number, number]>(
					gen.pick(["adaptive", "magnetic"]),
					coordinate,
					coordinate,
					coordinate,
					coordinate,
				),
				([style, fx, fy, tx, ty]) => {
					const motion = agentPaced(style === "adaptive" ? { style: "adaptive" } : { style: "magnetic" });
					if (motion === undefined) throw new Error("motion expected");
					const wait = glideWaitMilliseconds(motion, { x: fx, y: fy }, { x: tx, y: ty });
					expect(Number.isInteger(wait)).toBe(true);
					expect(wait >= 0 && wait <= GLIDE_WAIT_CAP_MILLISECONDS).toBe(true);
				},
				{ cases: 300 },
			);
			expect(run.cases).toBe(300);
		},
	);

	it("#given queued sends over async sockets #when delivered #then they arrive in send order with one connection at a time (invariant inv-676)", async () => {
		const run = await forAllAsync(
			gen.array(
				gen.tuple<[string, number | undefined, boolean]>(
					gen.pick(["set 1 2\n", "mode thinking\n", "hide\n", "highlight 1 2 3 4\n"]),
					gen.map(gen.int(0, 99999), (n) => (n === 0 ? undefined : n)),
					gen.bool(),
				),
				{ min: 1, max: 12 },
			),
			async (steps) => {
				const received: string[] = [];
				let inFlight = 0;
				let maxInFlight = 0;
				const transport = defaultSocketTransport(
					() => 0,
					() => ({ on: () => undefined, unref: () => undefined }),
					undefined,
					"/nonexistent/opencua-test.sock",
					() => {
						const emitter = new EventEmitter();
						inFlight += 1;
						maxInFlight = Math.max(maxInFlight, inFlight);
						let buffer = "";
						const socket = Object.assign(emitter, {
							write: (chunk: string) => {
								buffer += chunk;
								return true;
							},
							end: (chunk?: string) => {
								if (chunk !== undefined) buffer += chunk;
								received.push(buffer);
								queueMicrotask(() => {
									inFlight -= 1;
									emitter.emit("close");
								});
							},
							destroy: () => undefined,
							setTimeout: () => undefined,
						});
						queueMicrotask(() => emitter.emit("connect"));
						return socket as unknown as Socket;
					},
				);
				for (const [command, pid, direct] of steps) transport.send(command, pid, direct);
				for (let round = 0; round < 50 && received.length < steps.length; round += 1) await settle();
				const expected = steps.map(([command, pid, direct]) => {
					const body = direct ? command.replace(/^set /, "set-direct ") : command;
					return pid === undefined ? body : `pid ${pid} ${body}`;
				});
				expect(received).toEqual(expected);
				expect(maxInFlight).toBe(1);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});
});
