import { afterEach, describe, expect, it } from "bun:test";
import { currentCursorPurpose } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { type Effect, FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
});

function inputEffects(computer: FakeGuardedComputer): readonly Effect[] {
	return computer.effects.filter((effect) => effect.kind !== "close");
}

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("expected an object payload");
	}
	return Object.fromEntries(Object.entries(value));
}

async function started(delivery: "attended" | "background" = "background") {
	const computer = new FakeGuardedComputer();
	computer.delivery = delivery;
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	const token = await observe(harness);
	return { computer, harness, token };
}

function laneIntents(hands: Record<string, unknown>): (string | undefined)[] {
	const lanes = hands["lanes"];
	if (!Array.isArray(lanes)) throw new Error("expected lane reports");
	return lanes.map((lane) => {
		const report = record(lane);
		return "intent" in report ? String(report["intent"]) : undefined;
	});
}

function recordPurposes(computer: FakeGuardedComputer): Map<string, string | undefined> {
	const purposes = new Map<string, string | undefined>();
	computer.inputGate = async (effect) => {
		purposes.set(effect.kind, currentCursorPurpose());
	};
	return purposes;
}

describe("run_hands #given an intent on each lane #when the lanes run #then each hand's cursor carries its own intent and the reply echoes it", () => {
	it("labels the keyboard and pointer input with their lane's intent while they overlap", async () => {
		const { computer, harness, token } = await started();
		const purposes = recordPurposes(computer);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_hands",
				arguments: {
					app: "Finder",
					observation_token: token,
					keyboard: [{ type: "type_text", text: "hello" }],
					pointer: [{ type: "click", x: 10, y: 20 }],
					vision: { include_screenshot: false },
					intent: { keyboard: "  type the greeting ", pointer: "focus the note", vision: "watch the note" },
				},
			}),
		);
		const hands = record(payload["hands"]);

		expect(purposes.get("type")).toBe("type the greeting");
		expect(purposes.get("click")).toBe("focus the note");
		expect(hands["lanes"]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ lane: "keyboard", intent: "type the greeting" }),
				expect.objectContaining({ lane: "pointer", intent: "focus the note" }),
				expect.objectContaining({ lane: "vision", intent: "watch the note" }),
			]),
		);
	}, 2_000);

	it("keeps each chunk's own intents in a chunked call", async () => {
		const { computer, harness, token } = await started();
		const typed: (string | undefined)[] = [];
		computer.inputGate = async (effect) => {
			if (effect.kind === "type") typed.push(currentCursorPurpose());
		};

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_hands",
				arguments: {
					app: "Finder",
					observation_token: token,
					chunks: [
						{ keyboard: [{ type: "type_text", text: "one" }], intent: { keyboard: "write the subject" } },
						{ keyboard: [{ type: "type_text", text: "two" }] },
					],
				},
			}),
		);
		const hands = record(payload["hands"]);

		expect(typed).toEqual(["write the subject", undefined]);
		expect(laneIntents(hands)).toEqual(["write the subject", undefined]);
	}, 2_000);
});

describe("run_hands #given lanes without an intent #when they run #then the cursor has no purpose and the reply has no intent", () => {
	it("leaves the cursor and the lane reports as they were", async () => {
		const { computer, harness, token } = await started();
		const purposes = recordPurposes(computer);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_hands",
				arguments: {
					app: "Finder",
					observation_token: token,
					keyboard: [{ type: "type_text", text: "hello" }],
					pointer: [{ type: "click", x: 10, y: 20 }],
				},
			}),
		);
		const hands = record(payload["hands"]);

		expect(purposes.get("type")).toBeUndefined();
		expect(purposes.get("click")).toBeUndefined();
		expect(laneIntents(hands)).toEqual([undefined, undefined]);
	}, 2_000);
});

describe("run_hands #given an intent that is not a short single line #when called #then nothing dispatches", () => {
	for (const [name, intent] of [
		["a control character", "type\nthe greeting"],
		["over 200 characters", "x".repeat(201)],
		["only whitespace", "   "],
	] as const) {
		it(`refuses an intent with ${name}`, async () => {
			const { computer, harness, token } = await started();

			const result = await harness.client.callTool({
				name: "run_hands",
				arguments: {
					app: "Finder",
					observation_token: token,
					keyboard: [{ type: "type_text", text: "hello" }],
					intent: { keyboard: intent },
				},
			});

			expect(result.isError).toBe(true);
			expect(inputEffects(computer)).toEqual([]);
		});
	}
});

describe("run_hands #given a chunk expect that holds #when the chunk's input finishes #then the next chunk runs", () => {
	it("checks chunk 0 against a fresh read, reports it verified, and sends chunk 1", async () => {
		const { computer, harness, token } = await started();
		computer.inputGate = async (effect) => {
			if (effect.kind === "type" && effect.text === "first") computer.fieldValues.set(20, "first");
		};

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_hands",
				arguments: {
					app: "Finder",
					observation_token: token,
					chunks: [
						{
							keyboard: [{ type: "type_text", text: "first" }],
							expect: { checks: [{ element_index: "20", value: "first" }] },
						},
						{ keyboard: [{ type: "type_text", text: "second" }] },
					],
				},
			}),
		);
		const hands = record(payload["hands"]);

		expect(inputEffects(computer).at(-1)).toEqual(expect.objectContaining({ kind: "type", text: "second" }));
		expect(computer.stateOptions).toContainEqual(expect.objectContaining({ probe: true }));
		expect(hands["stoppedEarly"]).toBe(false);
		expect(hands["chunks"]).toEqual([
			expect.objectContaining({
				chunk: 0,
				status: "completed",
				verification: { verified: true, checks: [expect.objectContaining({ verified: true })] },
			}),
			expect.objectContaining({ chunk: 1, status: "completed" }),
		]);
	}, 2_000);
});

describe("run_hands #given a chunk expect that fails #when the chunk's input finishes #then later chunks send nothing", () => {
	it("marks the chunk failed with its verification, skips the rest, and reports stoppedEarly", async () => {
		const { computer, harness, token } = await started();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_hands",
				arguments: {
					app: "Finder",
					observation_token: token,
					chunks: [
						{
							keyboard: [{ type: "type_text", text: "first" }],
							expect: { checks: [{ element_index: "20", value: "first" }] },
						},
						{ keyboard: [{ type: "type_text", text: "second" }], pointer: [{ type: "click", x: 10, y: 20 }] },
					],
				},
			}),
		);
		const hands = record(payload["hands"]);

		expect(inputEffects(computer)).toEqual([expect.objectContaining({ kind: "type", text: "first" })]);
		expect(hands["stoppedEarly"]).toBe(true);
		expect(payload["effect"]).toBe("partial");
		expect(hands["chunks"]).toEqual([
			expect.objectContaining({
				chunk: 0,
				status: "failed",
				verification: {
					verified: false,
					checks: [expect.objectContaining({ verified: false, actual: 'value "draft"' })],
				},
			}),
			{ chunk: 1, status: "skipped", lanes: [], overlap_ms: 0 },
		]);
	}, 2_000);

	it("refuses an element id in a chunk after a checked chunk, whose read renumbers ids, before any input", async () => {
		const { computer, harness, token } = await started();

		const result = await harness.client.callTool({
			name: "run_hands",
			arguments: {
				app: "Finder",
				observation_token: token,
				chunks: [
					{
						keyboard: [{ type: "type_text", text: "first" }],
						expect: { checks: [{ element_index: "20", value: "first" }] },
					},
					{ pointer: [{ type: "click", element_index: "9" }] },
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(computer)).toEqual([]);
	});

	it("refuses an intent for a lane the call does not run before any input", async () => {
		const { computer, harness, token } = await started();

		const result = await harness.client.callTool({
			name: "run_hands",
			arguments: {
				app: "Finder",
				observation_token: token,
				keyboard: [{ type: "type_text", text: "first" }],
				intent: { pointer: "click the note" },
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(computer)).toEqual([]);
	});

	it("refuses a chunk expect that names no element before any input", async () => {
		const { computer, harness, token } = await started();

		const result = await harness.client.callTool({
			name: "run_hands",
			arguments: {
				app: "Finder",
				observation_token: token,
				chunks: [{ keyboard: [{ type: "type_text", text: "first" }], expect: { checks: [{ value: "first" }] } }],
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(computer)).toEqual([]);
	});
});

describe("run_script app.hands #given lane intents and a failing chunk expect #when the script runs #then it sees the intents and the stop", () => {
	it("returns each lane's intent, the chunk statuses and stoppedEarly to the script", async () => {
		const computer = new FakeGuardedComputer();
		computer.delivery = "background";
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const purposes = recordPurposes(computer);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					code: `
						const finder = apple.app("Finder");
						await finder.observe();
						const result = await finder.hands({
							chunks: [
								{
									keyboard: [{ type: "type_text", text: "one" }],
									intent: { keyboard: "write the note" },
									expect: { checks: [{ element_index: "20", value: "one" }] },
								},
								{ pointer: [{ type: "click", x: 10, y: 20 }] },
							],
						});
						return {
							intents: result.hands.lanes.map((lane) => lane.intent),
							statuses: result.hands.chunks.map((chunk) => chunk.status),
							stoppedEarly: result.hands.stoppedEarly,
						};
					`,
				},
			}),
		);

		expect(payload).toMatchObject({
			ok: true,
			value: { intents: ["write the note"], statuses: ["failed", "skipped"], stoppedEarly: true },
		});
		expect(purposes.get("type")).toBe("write the note");
		expect(inputEffects(computer).filter((effect) => effect.kind === "click")).toEqual([]);
	});
});
