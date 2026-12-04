import { describe, expect, it } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { forAllAsync, gen } from "@opencua/test-support";
import { gracefulShutdown } from "./mcp-server.js";

type CloseMode = "resolve" | "reject" | "hang" | "throw";

function fakeServer(mode: CloseMode): McpServer {
	const server = new McpServer({ name: "property-test", version: "0.0.0" });
	if (mode === "resolve") {
		server.close = async () => {};
	} else if (mode === "reject") {
		server.close = async () => {
			throw new Error("async close failure");
		};
	} else if (mode === "hang") {
		server.close = () => new Promise<void>(() => {});
	} else {
		server.close = () => {
			throw new Error("sync close failure");
		};
	}
	return server;
}

describe("gracefulShutdown", () => {
	it.failing(
		"#given a server whose close resolves, rejects, hangs or throws synchronously #when gracefulShutdown runs #then the promise resolves after exit was called once with the code (invariant inv-1390)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					mode: gen.pick<CloseMode>(["resolve", "reject", "hang", "throw"]),
					graceMs: gen.int(0, 15),
					code: gen.int(0, 255),
				}),
				async ({ mode, graceMs, code }) => {
					const calls: number[] = [];
					const shutdown = gracefulShutdown(fakeServer(mode), graceMs, (exitCode) => {
						calls.push(exitCode);
					});
					await shutdown(code);
					expect(calls).toEqual([code]);
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);
});
