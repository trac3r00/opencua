import { describe, expect, it } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { StartCache, SupervisedChild, SupervisorHandle } from "./supervisor.js";
import { LineFramer, startSupervisor } from "./supervisor.js";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Sink extends Writable {
	readonly lines: Record<string, unknown>[] = [];
	private readonly framer = new LineFramer(
		(line) => {
			const value: unknown = JSON.parse(line);
			if (isRecord(value)) this.lines.push(value);
		},
		() => undefined,
	);

	override write(chunk: unknown): boolean {
		if (typeof chunk === "string") this.framer.write(Buffer.from(chunk));
		else if (Buffer.isBuffer(chunk)) this.framer.write(chunk);
		return true;
	}
}

class FakeChild implements SupervisedChild {
	readonly stdin = new Sink();
	readonly stdout = new PassThrough();
	readonly kills: (NodeJS.Signals | undefined)[] = [];
	private readonly exits = new Set<() => void>();

	onExit(listener: () => void): () => void {
		this.exits.add(listener);
		return () => this.exits.delete(listener);
	}

	kill(signal?: NodeJS.Signals): void {
		this.kills.push(signal);
	}

	exit(): void {
		for (const listener of [...this.exits]) listener();
	}

	reply(message: unknown): void {
		this.stdout.emit("data", Buffer.from(`${JSON.stringify(message)}\n`));
	}
}

interface Harness {
	readonly input: PassThrough;
	readonly output: Sink;
	readonly children: FakeChild[];
	readonly handle: SupervisorHandle;
}

function harness(startCache?: StartCache): Harness {
	const input = new PassThrough();
	const output = new Sink();
	const children: FakeChild[] = [];
	const handle = startSupervisor({
		input,
		output,
		log: () => undefined,
		notify: () => undefined,
		now: () => 0,
		...(startCache === undefined ? {} : { startCache }),
		spawnChild: () => {
			const child = new FakeChild();
			children.push(child);
			return child;
		},
	});
	return { input, output, children, handle };
}

function sendClient(h: Harness, message: unknown): void {
	h.input.emit("data", Buffer.from(`${JSON.stringify(message)}\n`));
}

function childAt(h: Harness, index: number): FakeChild {
	const child = h.children[index];
	if (!child) throw new Error(`Missing child ${index}`);
	return child;
}

function finish(h: Harness): void {
	h.input.emit("end");
}

function responsesFor(h: Harness, id: unknown): Record<string, unknown>[] {
	return h.output.lines.filter((line) => line["id"] === id && !("method" in line));
}

function frame(chunks: readonly Buffer[], maxBytes: number): string[] {
	const events: string[] = [];
	const framer = new LineFramer(
		(line) => events.push(`L:${line}`),
		() => events.push("R"),
		maxBytes,
	);
	for (const chunk of chunks) framer.write(chunk);
	framer.end();
	return events;
}

function split(data: Buffer, cuts: readonly number[]): Buffer[] {
	const points = cuts.map((cut) => cut % (data.length + 1)).sort((a, b) => a - b);
	const chunks: Buffer[] = [];
	let previous = 0;
	for (const point of points) {
		chunks.push(data.subarray(previous, point));
		previous = point;
	}
	chunks.push(data.subarray(previous));
	return chunks;
}

const pieces: readonly Buffer[] = [
	Buffer.from("a"),
	Buffer.from("é"),
	Buffer.from("한"),
	Buffer.from("😀"),
	Buffer.from("\n"),
	Buffer.from("\n\n"),
	Buffer.alloc(0),
	Buffer.from([0xff]),
	Buffer.from([0xe2, 0x82]),
];

describe("LineFramer properties", () => {
	it("#given any bytes and any chunk split #when written then ended #then line and reject callbacks match a single write (invariant inv-1565)", () => {
		const run = forAll(
			gen.record({
				parts: gen.array(gen.pick(pieces), { max: 40 }),
				maxBytes: gen.int(1, 16),
				cuts: gen.array(gen.int(0, 1000), { max: 12 }),
			}),
			({ parts, maxBytes, cuts }) => {
				const data = Buffer.concat(parts);
				expect(frame(split(data, cuts), maxBytes)).toEqual(frame([data], maxBytes));
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given lines around maxBytes #when framed in arbitrary chunks #then exactly the lines within maxBytes are emitted and each oversized line is rejected once (invariant inv-1566)", () => {
		const line = gen.string({ chars: "aé😀", max: 8 });
		const run = forAll(
			gen.record({
				maxBytes: gen.int(0, 8),
				lines: gen.array(line, { max: 6 }),
				final: line,
				cuts: gen.array(gen.int(0, 1000), { max: 10 }),
			}),
			({ maxBytes, lines, final, cuts }) => {
				const data = Buffer.from(lines.map((text) => `${text}\n`).join("") + final);
				const all = final.length > 0 ? [...lines, final] : lines;
				const expected = all.map((text) => (Buffer.byteLength(text) <= maxBytes ? `L:${text}` : "R"));
				expect(frame(split(data, cuts), maxBytes)).toEqual(expected);
			},
		);
		expect(run.cases).toBe(200);
	});
});

describe("supervisor properties", () => {
	it.failing(
		"#given any OPENCUA_SUPERVISOR_DRAIN_MS string #when a restart waits for an in-flight call #then the drain delay is a non-negative safe integer and non-digit strings use the default (invariant inv-1572)",
		() => {
			const original = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
			const real = globalThis.setTimeout;
			const delays: number[] = [];
			Object.defineProperty(globalThis, "setTimeout", {
				configurable: true,
				writable: true,
				value: (_handler: unknown, delay?: number) => {
					delays.push(delay ?? -1);
					return real(() => undefined, 0);
				},
			});
			const previous = process.env["OPENCUA_SUPERVISOR_DRAIN_MS"];
			try {
				const run = forAll(
					gen.oneOf(
						gen.string({ chars: "0123456789", min: 1, max: 30 }),
						gen.map(gen.int(16, 40), (n) => "9".repeat(n)),
						gen.string(),
						gen.pick(["", " ", "0", " 7 ", "-1", "1e3", "0x10", "1.5", "9".repeat(400)]),
					),
					(value) => {
						process.env["OPENCUA_SUPERVISOR_DRAIN_MS"] = value;
						delays.length = 0;
						const h = harness();
						sendClient(h, { jsonrpc: "2.0", id: 1, method: "tools/call" });
						h.handle.requestRestart("r");
						const delay = delays.at(-1);
						finish(h);
						expect(delay).toBeDefined();
						const d = delay ?? -1;
						expect(Number.isSafeInteger(d) && d >= 0).toBe(true);
						if (!/^\d+$/.test(value.trim())) expect(d).toBe(15_000);
					},
				);
				expect(run.cases).toBe(200);
			} finally {
				if (original) Object.defineProperty(globalThis, "setTimeout", original);
				if (previous === undefined) Reflect.deleteProperty(process.env, "OPENCUA_SUPERVISOR_DRAIN_MS");
				else process.env["OPENCUA_SUPERVISOR_DRAIN_MS"] = previous;
			}
		},
	);

	it.failing(
		"#given a client id equal to a supervisor internal id #when the child answers it #then the client receives exactly one response (invariant inv-1568)",
		() => {
			const run = exhaustive(
				[
					[
						"opencua-supervisor-early-initialize",
						"opencua-supervisor-early-tools",
						"opencua-supervisor-tools-1",
						"opencua-supervisor-init-1",
						7,
					],
					["tools/call", "tools/list"],
				] as const,
				(id: string | number, method: string) => {
					const h = harness();
					sendClient(h, { jsonrpc: "2.0", id, method });
					childAt(h, 0).reply({ jsonrpc: "2.0", id, result: { ok: true } });
					const count = responsesFor(h, id).length;
					finish(h);
					expect(count).toBe(1);
				},
			);
			expect(run.cases).toBe(10);
		},
	);

	it.failing(
		"#given a cached start then a restart #when client messages arrive before re-initialization completes #then the new child sees only the handshake first and queued messages later in order (invariant inv-1569)",
		() => {
			const cache: StartCache = {
				read: () => ({ initialize: { capabilities: {} }, tools: { tools: [] } }),
				write: () => undefined,
			};
			const methods = ["tools/call", "tools/list"];
			const run = exhaustive([methods, methods] as const, (first: string, second: string) => {
				const h = harness(cache);
				sendClient(h, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
				sendClient(h, { jsonrpc: "2.0", method: "notifications/initialized" });
				h.handle.requestRestart("r");
				childAt(h, 0).exit();
				sendClient(h, { jsonrpc: "2.0", id: 10, method: first });
				sendClient(h, { jsonrpc: "2.0", id: 11, method: second });
				const child = childAt(h, 1);
				const before = child.stdin.lines.map((line) => line["id"]);
				const init = child.stdin.lines[0];
				child.reply({ jsonrpc: "2.0", id: init?.["id"], result: { capabilities: {} } });
				const probe = child.stdin.lines.at(-1);
				child.reply({ jsonrpc: "2.0", id: probe?.["id"], result: { tools: [] } });
				const forwarded = child.stdin.lines.map((line) => line["id"]).filter((id) => id === 10 || id === 11);
				finish(h);
				expect(before.every((id) => typeof id === "string" && id.startsWith("opencua-supervisor-init-"))).toBe(
					true,
				);
				expect(forwarded).toEqual([10, 11]);
			});
			expect(run.cases).toBe(4);
		},
	);

	it.failing(
		"#given a restart before any initialize #when a client request arrives during the restart and the new child echoes everything #then the client gets exactly one response (invariant inv-1567)",
		() => {
			const run = exhaustive(
				[
					["tools/call", "tools/list", "resources/list"],
					[1, "a", 2],
				] as const,
				(method: string, id: string | number) => {
					const h = harness();
					h.handle.requestRestart("r");
					sendClient(h, { jsonrpc: "2.0", id, method });
					childAt(h, 0).exit();
					const child = childAt(h, 1);
					for (const line of [...child.stdin.lines]) {
						if (typeof line["method"] === "string" && "id" in line) {
							child.reply({ jsonrpc: "2.0", id: line["id"], result: {} });
						}
					}
					const count = responsesFor(h, id).length;
					finish(h);
					expect(count).toBe(1);
				},
			);
			expect(run.cases).toBe(9);
		},
	);

	it("#given any initialize result shape from the child or the start cache #when the first initialize is answered #then the client sees capabilities.tools.listChanged true (invariant inv-1570)", () => {
		const results: Record<string, unknown>[] = [
			{ protocolVersion: "p" },
			{ protocolVersion: "p", capabilities: null },
			{ protocolVersion: "p", capabilities: 5 },
			{ protocolVersion: "p", capabilities: [] },
			{ protocolVersion: "p", capabilities: {} },
			{ protocolVersion: "p", capabilities: { tools: null } },
			{ protocolVersion: "p", capabilities: { tools: 5 } },
			{ protocolVersion: "p", capabilities: { tools: { listChanged: false } } },
			{ protocolVersion: "p", capabilities: { tools: { x: 1 } } },
		];
		const run = exhaustive(
			[results, ["child", "cache"]] as const,
			(result: Record<string, unknown>, source: string) => {
				const h =
					source === "cache"
						? harness({ read: () => ({ initialize: result }), write: () => undefined })
						: harness();
				sendClient(h, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
				if (source === "child") childAt(h, 0).reply({ jsonrpc: "2.0", id: 1, result });
				const response = responsesFor(h, 1)[0];
				finish(h);
				const answer = response?.["result"];
				const capabilities = isRecord(answer) ? answer["capabilities"] : undefined;
				const tools = isRecord(capabilities) ? capabilities["tools"] : undefined;
				expect(isRecord(tools) ? tools["listChanged"] : undefined).toBe(true);
			},
		);
		expect(run.cases).toBe(18);
	});
});
