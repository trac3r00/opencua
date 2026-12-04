import { describe, expect, it } from "bun:test";
import { forAll, forAllAsync, gen } from "@opencua/test-support";
import type { TerminalAccess } from "./terminal-session.js";
import { TerminalAutomationPermissionError, createTerminalSession } from "./terminal-session.js";

const terminal = { pid: 4242, bundleId: "com.apple.Terminal" };

interface Fake {
	readonly access: TerminalAccess;
	readonly scripts: string[];
	readonly reads: (number | undefined)[];
}

type Outcome = { kind: "ok" } | { kind: "error"; text: string } | { kind: "string"; text: string };

function fake(
	read: (pid: number, windowId?: number) => string,
	run: (script: string, index: number) => Promise<number | undefined> = async () => 91,
): Fake {
	const scripts: string[] = [];
	const reads: (number | undefined)[] = [];
	const access: TerminalAccess = {
		find: () => terminal,
		run: async (script) => {
			scripts.push(script);
			return run(script, scripts.length - 1);
		},
		read: (pid, windowId) => {
			reads.push(windowId);
			return read(pid, windowId);
		},
	};
	return { access, scripts, reads };
}

function parseLiteral(script: string, prefix: string): { value: string; rest: string; rawTerminator: boolean } {
	const start = script.indexOf(prefix);
	if (start < 0) throw new Error("prefix missing");
	let index = start + prefix.length;
	if (script[index] !== '"') throw new Error("no opening quote");
	index += 1;
	let value = "";
	let rawTerminator = false;
	while (index < script.length) {
		const char = script[index] ?? "";
		if (char === '"') return { value, rest: script.slice(index + 1), rawTerminator };
		if (char === "\n" || char === "\r") rawTerminator = true;
		if (char === "\\") {
			const next = script[index + 1] ?? "";
			if (next === "\\") value += "\\";
			else if (next === '"') value += '"';
			else if (next === "n") value += "\n";
			else if (next === "r") value += "\r";
			else throw new Error(`bad escape ${next}`);
			index += 2;
			continue;
		}
		value += char;
		index += 1;
	}
	throw new Error("unterminated literal");
}

describe("terminal-session properties", () => {
	it.failing(
		"#given arbitrary visible text and a non-negative tail size #when readVisibleText runs #then it returns a suffix of length min(tail, length) (invariant inv-1054)",
		() => {
			const run = forAll(
				gen.tuple(gen.string({ max: 60 }), gen.oneOf(gen.int(0, 80), gen.constant(0))),
				([full, tail]) => {
					const session = createTerminalSession(fake(() => full).access);
					const result = session.readVisibleText(7, tail);
					expect(result.length).toBe(Math.min(tail, full.length));
					expect(full.endsWith(result)).toBe(true);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given any numeric windowId #when runCommand builds its scripts #then every window id token is a positive safe integer (invariant inv-1056)",
		async () => {
			const run = await forAllAsync(
				gen.oneOf(
					gen.pick([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, 1e21, Number.MAX_SAFE_INTEGER + 2]),
					gen.int(1, 1_000_000),
				),
				async (windowId) => {
					const f = fake(() => "");
					await createTerminalSession(f.access).runCommand({ command: "echo hi", windowId });
					for (const script of f.scripts) {
						for (const match of script.matchAll(/window id (\S+)/g)) {
							const token = match[1] ?? "";
							expect(token).toMatch(/^[1-9][0-9]*$/);
							expect(Number.isSafeInteger(Number(token))).toBe(true);
						}
					}
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a marker and a terminal transcript with or without the echo output #when runAndCapture polls #then markerSeen is true iff the echo executed (invariant inv-1057)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.pick(["", "m1", "opencua-marker-x", "a  b"]), gen.bool()),
				async ([marker, executed]) => {
					const echoOutput = marker
						.split(/\s+/)
						.filter((part) => part !== "")
						.join(" ");
					const text = `prompt$ echo ${marker}\n\n${executed ? `${echoOutput}\n` : ""}prompt$ `;
					const session = createTerminalSession(fake(() => text).access);
					const capture = await session.runAndCapture("true", {
						attempts: 1,
						createMarker: () => marker,
						delay: async () => undefined,
					});
					expect(capture.markerSeen).toBe(executed);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a caller windowId and a resolve step that throws or returns another id #when runAndCapture polls #then every read targets the caller window (invariant inv-1059)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.int(1, 100_000), gen.pick(["throw", "undefined", "other"] as const)),
				async ([windowId, mode]) => {
					const f = fake(
						() => "nothing",
						async (_script, index) => {
							if (index === 0) return undefined;
							if (mode === "throw") throw new Error("resolve failed");
							return mode === "undefined" ? undefined : windowId + 1;
						},
					);
					await createTerminalSession(f.access).runAndCapture("echo x", {
						windowId,
						attempts: 2,
						createMarker: () => "mk",
						delay: async () => undefined,
					});
					expect(f.reads.length).toBe(2);
					for (const read of f.reads) expect(read).toBe(windowId);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given an arbitrary unicode command #when runCommand dispatches it #then the do script literal is well formed and unescapes to the command (invariant inv-1055)", async () => {
		const run = await forAllAsync(
			gen.string({ chars: 'ab \\"\n\r\t\u2028\u2029\u0000é😀$`', max: 40 }),
			async (command) => {
				const f = fake(() => "");
				await createTerminalSession(f.access).runCommand({ command });
				const parsed = parseLiteral(f.scripts[0] ?? "", "do script ");
				expect(parsed.rawTerminator).toBe(false);
				expect(parsed.value).toBe(command);
				expect(parsed.rest.startsWith("\n\tend tell")).toBe(true);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given attempts from -5 to 50 or NaN and a marker that never appears #when runAndCapture polls #then reads and delays follow max(0, attempts) and max(0, attempts - 1) (invariant inv-1058)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.oneOf(gen.int(-5, 50), gen.constant(Number.NaN), gen.constant(0)), gen.int(0, 1000)),
			async ([attempts, pollIntervalMs]) => {
				let reads = 0;
				const f = fake(() => {
					reads += 1;
					return `poll ${reads}`;
				});
				const delays: number[] = [];
				const capture = await createTerminalSession(f.access).runAndCapture("echo x", {
					attempts,
					pollIntervalMs,
					createMarker: () => "never-marker",
					delay: async (ms) => {
						delays.push(ms);
					},
				});
				const expected = Number.isNaN(attempts) ? 0 : Math.max(0, attempts);
				expect(reads).toBe(expected);
				expect(delays.length).toBe(Math.max(0, expected - 1));
				for (const ms of delays) expect(ms).toBe(pollIntervalMs);
				expect(f.scripts.length).toBe(2);
				expect(capture.markerSeen).toBe(false);
				if (expected === 0) expect(capture).toEqual({ text: "", markerSeen: false });
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given scripted dispatch and resolve outcomes with arbitrary error messages #when runCommand runs #then dispatch happens once, resolve failures give undefined and permission errors follow the message rule (invariant inv-1060)", async () => {
		const message = gen.oneOf(
			gen.string({ max: 20 }),
			gen.pick([
				"Not allowed to send (-1743)",
				"NOT ALLOWED",
				"is Not Allowed here",
				"error -1743",
				"timeout",
				"not  allowed",
			]),
		);
		const outcome = gen.oneOf<Outcome>(
			gen.constant<Outcome>({ kind: "ok" }),
			gen.map<string, Outcome>(message, (text) => ({ kind: "error", text })),
			gen.map<string, Outcome>(message, (text) => ({ kind: "string", text })),
		);
		const run = await forAllAsync(gen.tuple(outcome, outcome), async ([dispatch, resolve]) => {
			const thrown: unknown[] = [];
			const act = (o: Outcome): Promise<number | undefined> => {
				if (o.kind === "ok") return Promise.resolve(17);
				const value: unknown = o.kind === "error" ? new Error(o.text) : o.text;
				thrown.push(value);
				return Promise.reject(value);
			};
			const f = fake(
				() => "",
				(_script, index) => act(index === 0 ? dispatch : resolve),
			);
			let result: number | undefined;
			let failure: unknown = "none";
			try {
				result = await createTerminalSession(f.access).runCommand({ command: "echo 'not allowed' -1743" });
			} catch (error) {
				failure = error;
			}
			expect(f.scripts.filter((s) => s.includes("ignoring application responses")).length).toBe(1);
			if (dispatch.kind === "ok") {
				expect(failure).toBe("none");
				expect(result).toBe(resolve.kind === "ok" ? 17 : undefined);
				return;
			}
			const denied =
				dispatch.kind === "error" &&
				(dispatch.text.includes("-1743") || dispatch.text.toLowerCase().includes("not allowed"));
			if (denied) expect(failure).toBeInstanceOf(TerminalAutomationPermissionError);
			else expect(failure).toBe(thrown[0]);
		});
		expect(run.cases).toBe(200);
	});
});
