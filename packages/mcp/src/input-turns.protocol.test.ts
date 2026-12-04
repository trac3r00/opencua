import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppTurns, type InputTurnKeeper, appTurnQueuePath } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

const FINDER = 1234;
const OTHER_OPENCUA_PROCESS = 777;

let stateDir = "";
let closeHarness: (() => Promise<void>) | undefined;

function heldTickets(): string[] {
	const path = appTurnQueuePath(stateDir, FINDER);
	if (!existsSync(path)) return [];
	const queue: { readonly id: string }[] = JSON.parse(readFileSync(path, "utf8")).queue;
	return queue.map((ticket) => ticket.id);
}

/** A host computer that takes input turns through the real cross-process queue, in a state directory of its own. */
class TurnTakingComputer extends FakeGuardedComputer {
	/** The tickets in Finder's queue each time work ran inside a turn on it. */
	readonly ticketsInTurn: string[][] = [];
	private readonly turns: AppTurns;

	constructor() {
		super();
		const clock = { time: 70_000 };
		this.turns = new AppTurns({
			stateDir: () => stateDir,
			waitMs: 1_000,
			clock: {
				now: () => clock.time,
				sleep: async (milliseconds) => {
					clock.time += milliseconds;
				},
			},
			identify: (pid) =>
				pid === process.pid ? "this-process" : pid === OTHER_OPENCUA_PROCESS ? "started-777" : undefined,
		});
	}

	keepInputTurns(): InputTurnKeeper {
		const keeper = this.turns.keeper();
		return {
			turn: (pid, work, signal) =>
				keeper.turn(
					pid,
					async () => {
						this.ticketsInTurn.push(heldTickets());
						return await work();
					},
					signal,
				),
			release: () => keeper.release(),
		};
	}
}

async function start() {
	const computer = new TurnTakingComputer();
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return { ...harness, computer };
}

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "opencua-input-turns-"));
});

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
	rmSync(stateDir, { recursive: true, force: true });
});

describe("#given a host whose apps take input one agent at a time", () => {
	it("#when a run_steps batch sends several inputs #then one turn on the app spans the whole batch and is let go after it", async () => {
		const harness = await start();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "type_text", text: "report" },
					{ type: "press_keys", keys: ["return"] },
					{ type: "set_value", element_index: "20", value: "saved" },
				],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(jsonPayload(result)["runSteps"]).toMatchObject({ requested: 3, completed: 3 });
		const batchTicket = harness.computer.ticketsInTurn[0];
		expect(batchTicket).toHaveLength(1);
		expect(harness.computer.ticketsInTurn.length).toBeGreaterThanOrEqual(4);
		for (const tickets of harness.computer.ticketsInTurn) expect(tickets).toEqual(batchTicket ?? []);
		expect(heldTickets()).toEqual([]);
	});

	it("#when two single actions follow each other #then each takes a turn of its own", async () => {
		const harness = await start();

		for (const text of ["first", "second"]) {
			const token = await observe(harness);
			const result = await harness.client.callTool({
				name: "type_text",
				arguments: { app: "Finder", observation_token: token, text },
			});
			expect(result.isError).not.toBe(true);
			expect(heldTickets()).toEqual([]);
		}

		const tickets = new Set(harness.computer.ticketsInTurn.flat());
		expect(tickets.size).toBe(2);
	});

	it("#when a batch only waits for the app #then it takes no turn: it sends nothing other agents must wait for", async () => {
		const harness = await start();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [{ type: "wait_for", target: { label: "Note" }, timeout_ms: 500 }],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.ticketsInTurn).toEqual([]);
	});

	it("#when a script sends inputs to one app #then the app's turn is taken at its first input and kept until the script ends", async () => {
		const harness = await start();

		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `
					const finder = apple.app("Finder");
					await finder.observe();
					await finder.setValue(20, "one");
					await finder.setValue(21, "two");
					return "done";
				`,
			},
		});

		expect(jsonPayload(result)).toMatchObject({ ok: true, value: "done" });
		expect(harness.computer.effects.filter((effect) => effect.kind === "setValue")).toHaveLength(2);
		const scriptTicket = harness.computer.ticketsInTurn[0];
		expect(scriptTicket).toHaveLength(1);
		for (const tickets of harness.computer.ticketsInTurn) expect(tickets).toEqual(scriptTicket ?? []);
		expect(heldTickets()).toEqual([]);
	});

	it("#when another opencua session keeps the app's turn past the wait #then nothing is sent, the refusal is safe to retry, and the same token works once the turn is free", async () => {
		const harness = await start();
		const token = await observe(harness);
		const path = appTurnQueuePath(stateDir, FINDER);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				queue: [
					{
						id: "their-batch",
						pid: OTHER_OPENCUA_PROCESS,
						startedAt: "started-777",
						session: "agent-a",
						queuedAt: 60_000,
						grantedAt: 60_000,
					},
				],
			}),
		);
		const typeText = { name: "type_text", arguments: { app: "Finder", observation_token: token, text: "mine" } };

		const refused = await harness.client.callTool(typeText);

		expect(refused.isError).toBe(true);
		expect(jsonPayload(refused)).toMatchObject({
			code: "APP_TURN_BUSY",
			retry: "safe",
			disposition: { retry: "safe", delivery: "not_sent" },
		});
		expect(harness.computer.effects).toEqual([]);

		rmSync(path);
		const retried = await harness.client.callTool(typeText);

		expect(retried.isError).not.toBe(true);
		expect(harness.computer.effects).toEqual([{ kind: "type", text: "mine" }]);
	});
});
