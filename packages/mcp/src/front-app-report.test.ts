import { describe, expect, it } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { type LeftInFront, installFrontAppReport, leftInFront, withLeftInFront } from "./front-app-report.js";
import { ReplyLedger, compactToolResult } from "./reply-economy.js";

const FINDER_LEFT = leftInFront({ pid: 5742, reason: "pointer_on_dock" }, "Finder");

function payloadOf(result: CallToolResult, index: number): unknown {
	const item = result.content[index];
	return item?.type === "text" ? JSON.parse(item.text) : undefined;
}

/** A server whose registered handlers the test calls itself, with one app left in front waiting to be told. */
function serverWith(pending: LeftInFront | undefined): {
	readonly server: { registerTool(name: string, config: unknown, callback: (...args: unknown[]) => unknown): void };
	readonly call: (name: string) => Promise<CallToolResult>;
} {
	let left = pending;
	const registered = new Map<string, (...args: unknown[]) => unknown>();
	const server = {
		registerTool: (name: string, _config: unknown, callback: (...args: unknown[]) => unknown) => {
			registered.set(name, callback);
		},
	};
	installFrontAppReport(server as unknown as McpServer, () => {
		const taken = left;
		left = undefined;
		return taken;
	});
	return { server, call: async (name) => (await registered.get(name)?.({}, {})) as CallToolResult };
}

describe("#given an app the keeper left in front #when it is told to the agent", () => {
	it("#then it names the app, its pid and the reason; an app with no name is named by its pid", () => {
		expect(FINDER_LEFT).toMatchObject({ app: "Finder", pid: 5742, why: "pointer_on_dock" });
		expect(leftInFront({ pid: 5742, reason: "no_own_input" }, undefined)).toMatchObject({
			app: "pid 5742",
			pid: 5742,
			why: "no_own_input",
		});
	});

	it("#when the answer is a JSON object #then left_in_front joins it, beside what the tool said", () => {
		const answer: CallToolResult = {
			content: [
				{ type: "text", text: "plain words" },
				{ type: "text", text: JSON.stringify({ observation_token: "t-1", effect: "observed_change" }) },
			],
		};

		const told = withLeftInFront(answer, FINDER_LEFT);

		expect(told.content[0]).toEqual({ type: "text", text: "plain words" });
		expect(payloadOf(told, 1)).toEqual({
			observation_token: "t-1",
			effect: "observed_change",
			left_in_front: FINDER_LEFT,
		});
	});

	it("#when the answer carries no JSON object #then it goes ahead of the answer as its own text", () => {
		const answer: CallToolResult = { content: [{ type: "text", text: "plain words" }], isError: false };

		const told = withLeftInFront(answer, FINDER_LEFT);

		expect(payloadOf(told, 0)).toEqual({ left_in_front: FINDER_LEFT });
		expect(told.content[1]).toEqual({ type: "text", text: "plain words" });
		expect(told.isError).toBe(false);
	});

	it("#when the compact reply style rewrites the answer #then left_in_front passes through whole", () => {
		const told = withLeftInFront({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }, FINDER_LEFT);

		const compact = compactToolResult(new ReplyLedger(), { name: "click", args: { app: "Finder" } }, told);

		expect(payloadOf(compact, 0)).toMatchObject({ left_in_front: FINDER_LEFT });
	});
});

describe("#given a server whose tools are wrapped #when an app was left in front", () => {
	it("#then the next answer of any tool says it, once", async () => {
		const { server, call } = serverWith(FINDER_LEFT);
		server.registerTool("list_apps", {}, async () => ({
			content: [{ type: "text", text: JSON.stringify({ apps: [] }) }],
		}));

		expect(payloadOf(await call("list_apps"), 0)).toEqual({ apps: [], left_in_front: FINDER_LEFT });
		expect(payloadOf(await call("list_apps"), 0)).toEqual({ apps: [] });
	});

	it("#when the tool throws #then nothing is taken, and the answer after it says it", async () => {
		const { server, call } = serverWith(FINDER_LEFT);
		let fail = true;
		server.registerTool("click", {}, async () => {
			if (fail) throw new Error("refused");
			return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
		});

		await expect(call("click")).rejects.toThrow("refused");
		fail = false;

		expect(payloadOf(await call("click"), 0)).toEqual({ ok: true, left_in_front: FINDER_LEFT });
	});

	it("#when nothing was left in front #then the answer is the tool's own", async () => {
		const { server, call } = serverWith(undefined);
		const answer: CallToolResult = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
		server.registerTool("click", {}, async () => answer);

		expect(await call("click")).toBe(answer);
	});
});
