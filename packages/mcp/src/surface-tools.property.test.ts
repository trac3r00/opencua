import { describe, expect, it, mock } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GuardedComputerInterface } from "@opencua/core";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";

interface OpenArgs {
	readonly url: string;
	readonly title: string;
	readonly frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	readonly pointers: string;
}

const BOARD = "http://127.0.0.1:1/board";
const state = {
	opened: [] as OpenArgs[],
	closed: [] as number[],
	listened: [] as number[],
	owned: [] as number[],
	nextPid: 5000,
};

function reset(): void {
	state.opened = [];
	state.closed = [];
	state.listened = [];
	state.owned = [];
	state.nextPid = 5000;
}

const realCore = await import("@opencua/core");

mock.module("@opencua/core", () => ({
	...realCore,
	boardPageUrl: () => BOARD,
	openOwnedSurface: (args: OpenArgs) => {
		state.opened.push(args);
		const pid = state.nextPid;
		state.nextPid += 1;
		state.owned.push(pid);
		return { pid, title: args.title };
	},
	closeOwnedSurface: (pid: number) => {
		state.closed.push(pid);
		const index = state.owned.indexOf(pid);
		if (index < 0) return false;
		state.owned.splice(index, 1);
		return true;
	},
	listenToSurface: async (pid: number, durationMs: number) => {
		state.listened.push(pid);
		return { pid, level: 0, duration_ms: durationMs };
	},
	readOwnedSurfaces: () => state.owned.map((pid) => ({ pid })),
}));

const { registerSurfaceTools } = await import("./surface-tools.js");

type Pointers = "single" | "multi";
interface Input {
	op: "open" | "close" | "listen";
	url?: string;
	frame?: number[];
	pid?: number;
	duration_ms?: number;
	pointers?: Pointers;
}
interface Schema {
	safeParse(value: unknown): { success: boolean };
}
type Handler = (input: Input) => Promise<unknown>;

const defaultListApps = async (): Promise<{ pid: number }[]> => state.owned.map((pid) => ({ pid }));

function setup(listApps: () => Promise<{ pid: number }[]> = defaultListApps): { handler: Handler; schema: Schema } {
	const got: { handler?: Handler; schema?: Schema } = {};
	const server = {
		registerTool: (_name: string, config: { inputSchema: Schema }, handler: Handler) => {
			got.handler = handler;
			got.schema = config.inputSchema;
		},
	};
	registerSurfaceTools(server as unknown as McpServer, { listApps } as unknown as GuardedComputerInterface);
	const handler = got.handler;
	const schema = got.schema;
	if (handler === undefined || schema === undefined) throw new Error("surface tool not registered");
	return { handler, schema };
}

async function rejects(promise: Promise<unknown>): Promise<boolean> {
	try {
		await promise;
		return false;
	} catch {
		return true;
	}
}

describe("surface tool properties", () => {
	it("shares a simultaneous inventory read but never reuses it for a later open", async () => {
		reset();
		const inventory = mock(defaultListApps);
		const { handler } = setup(inventory);
		const open = () => handler({ op: "open", url: "https://a.example", frame: [0, 0, 400, 300] });
		const results = await Promise.all([open(), open(), open()]);
		for (const [i, result] of results.entries()) {
			const { content } = result as { content: [{ text: string }] };
			expect(JSON.parse(content[0].text)).toMatchObject({ pid: 5000 + i, app: String(5000 + i) });
		}
		expect(inventory).toHaveBeenCalledTimes(1);
		await open();
		expect(inventory).toHaveBeenCalledTimes(2);
	});

	it("closes both surfaces on a shared failure and retries with a fresh inventory", async () => {
		reset();
		const inventory = mock(defaultListApps).mockRejectedValueOnce(new Error("inventory unavailable"));
		const { handler } = setup(inventory);
		const open = () => handler({ op: "open", url: "opencua:board", frame: [0, 0, 400, 300] });
		const results = await Promise.allSettled([open(), open()]);
		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(state.closed).toEqual([5000, 5001]);
		await open();
		expect(state.owned).toEqual([5002]);
		expect(inventory).toHaveBeenCalledTimes(2);
	});

	it("#given a valid open whose listApps poll rejects #when the handler rejects #then the opened surface pid was closed (invariant inv-1573)", async () => {
		const run = await forAllAsync(
			gen.record({
				url: gen.pick(["https://a.example", "opencua:board", "http://x"]),
				x: gen.int(-2000, 2000),
				y: gen.int(-2000, 2000),
				w: gen.int(200, 3000),
				h: gen.int(150, 3000),
			}),
			async ({ url, x, y, w, h }) => {
				reset();
				const { handler } = setup(async () => {
					throw new Error("denied by guard");
				});
				const failed = await rejects(handler({ op: "open", url, frame: [x, y, w, h] }));
				const opened = state.nextPid - 1;
				expect(failed).toBe(true);
				expect(state.closed).toContain(opened);
			},
			{ cases: 50 },
		);
		expect(run.cases).toBe(50);
	});

	it.failing(
		"#given arbitrary url strings #when open is handled #then the url reaching openOwnedSurface is the board url or a parseable http(s) url (invariant inv-1576)",
		async () => {
			const run = await forAllAsync(
				gen.oneOf(
					gen.pick([
						"http://",
						"https:// ",
						"http://\njavascript:alert(1)",
						"HTTP://example.com",
						" https://x",
						"https://[bad",
						"opencua:board ",
						"opencua:board",
						"file:///etc/passwd",
						"javascript:alert(1)",
						"data:text/html,x",
					]),
					gen.map(gen.string(), (rest) => `https://${rest}`),
					gen.map(gen.string(), (rest) => `http://${rest}`),
					gen.string(),
				),
				async (url) => {
					reset();
					const { handler } = setup();
					await rejects(handler({ op: "open", url, frame: [0, 0, 400, 300] }));
					const opened = state.opened[0];
					if (opened === undefined || opened.url === BOARD) return;
					let protocol = "";
					try {
						protocol = new URL(opened.url).protocol;
					} catch {
						protocol = "invalid";
					}
					expect(["http:", "https:"]).toContain(protocol);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given url board or web and every pointers choice #when open is handled #then pointers default and title follow the board flag (invariant inv-1578)", () => {
		const run = exhaustive<[string, Pointers | undefined]>(
			[
				["opencua:board", "https://x"],
				[undefined, "single", "multi"],
			],
			(url, pointers) => {
				reset();
				const { handler } = setup();
				handler({
					op: "open",
					url,
					frame: [0, 0, 400, 300],
					...(pointers === undefined ? {} : { pointers }),
				}).catch(() => undefined);
				const opened = state.opened[0];
				const board = url === "opencua:board";
				expect(opened?.pointers).toBe(pointers ?? (board ? "multi" : "single"));
				expect(opened?.title === "opencua board").toBe(board);
			},
		);
		expect(run.cases).toBe(6);
	});
});
