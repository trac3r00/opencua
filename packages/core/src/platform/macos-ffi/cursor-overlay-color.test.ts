import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "@opencua/test-support";

vi.mock("node:fs", () => ({ ...require("node:fs"), existsSync: () => true }));

const { cursorColorIdentity, defaultSocketTransport } = await import("./cursor-overlay.js");
const { cursorColor } = await import("../cursor-colors.js");

const stateDirs: string[] = [];
function stateDir(): string {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "opencua-cursor-colors-")));
	stateDirs.push(directory);
	return directory;
}

function refusedConnection(): Socket {
	const socket = new Socket();
	queueMicrotask(() => socket.destroy(new Error("ECONNREFUSED")));
	return socket;
}

function recordingSpawn() {
	const { promise: spawned, resolve } = Promise.withResolvers<readonly string[]>();
	const spawnProcess = (_command: string, args: readonly string[]) => {
		resolve(args);
		const child = new EventEmitter();
		return { on: child.on.bind(child), unref: () => undefined };
	};
	return { spawned, spawnProcess };
}

function hue(hex: string): number {
	const [r, g, b] = [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255) as [
		number,
		number,
		number,
	];
	const max = Math.max(r, g, b);
	const delta = max - Math.min(r, g, b);
	const sector = max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
	return sector * 60;
}

function hueGap(first: string, second: string): number {
	const gap = Math.abs(hue(first) - hue(second)) % 360;
	return Math.min(gap, 360 - gap);
}

function expectSpread(colors: readonly string[], degrees: number): void {
	for (const [index, first] of colors.entries()) {
		for (const second of colors.slice(index + 1)) expect(hueGap(first, second)).toBeGreaterThanOrEqual(degrees);
	}
}

/** Starts agent processes that each take a color and keep running until told to stop, like live servers. */
async function liveProcesses(directory: string, identities: readonly (string | undefined)[]) {
	const modulePath = fileURLToPath(new URL("../cursor-colors.ts", import.meta.url));
	const children = identities.map((identity) =>
		Bun.spawn(
			[
				process.execPath,
				"-e",
				`const m = await import(${JSON.stringify(modulePath)}); console.log(m.cursorColor(undefined, ${JSON.stringify(directory)})); for await (const _ of Bun.stdin.stream()) {}`,
			],
			{
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
				env: { ...process.env, ...(identity === undefined ? {} : { OPENCUA_CURSOR_ID: identity }) },
			},
		),
	);
	const colors = await Promise.all(
		children.map(async (child) => {
			const { value } = await child.stdout.getReader().read();
			return new TextDecoder().decode(value).trim();
		}),
	);
	return {
		colors,
		stop: async () => {
			for (const child of children) child.stdin.end();
			return Promise.all(children.map((child) => child.exited));
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const directory of stateDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("#given cursor identities in one process #when picking their colors #then each worker gets its own stable color", () => {
	it("returns six hex digits, the same for the same identity", () => {
		const directory = stateDir();
		const color = cursorColor("painter-1", directory);
		expect(color).toMatch(/^[0-9a-f]{6}$/);
		expect(cursorColor("painter-1", directory)).toBe(color);
	});

	it("keeps five workers drawing at once at least 45 degrees apart on the hue wheel", () => {
		const directory = stateDir();
		expectSpread(
			Array.from({ length: 5 }, (_, index) => cursorColor(`team-${index}`, directory)),
			45,
		);
	});

	it("gives 64 workers 64 different colors covering the whole wheel", () => {
		const directory = stateDir();
		const colors = Array.from({ length: 64 }, (_, index) => cursorColor(`worker-${index}`, directory));
		expect(new Set(colors).size).toBe(64);
		expect(new Set(colors.map((color) => Math.floor(hue(color) / 60))).size).toBe(6);
	});

	it("keeps every color bright enough for the white outline and dark edge", () => {
		const directory = stateDir();
		for (let index = 0; index < 200; index += 1) {
			const channels = [0, 2, 4].map((offset) =>
				Number.parseInt(cursorColor(`session-${index}`, directory).slice(offset, offset + 2), 16),
			);
			expect(Math.max(...channels)).toBeGreaterThanOrEqual(180);
			expect(Math.max(...channels) - Math.min(...channels)).toBeGreaterThanOrEqual(100);
		}
	});

	it("rejects an identity the socket path also rejects", () => {
		expect(() => cursorColor("", stateDir())).toThrow();
		expect(() => cursorColor("bad\nid", stateDir())).toThrow();
	});

	it("still colors the cursor when the state directory cannot be written", () => {
		const blocked = join(stateDir(), "file");
		Bun.write(blocked, "not a directory");
		expect(cursorColor("offline", join(blocked, "state"))).toMatch(/^[0-9a-f]{6}$/);
	});
});

describe("#given the cursors one session draws #when picking whose color each is drawn in #then a window shows one color per holder", () => {
	const worker = { agentName: "painter", sessionId: "coordinator" };

	it("draws every cursor of the session's own (the per-app cursors of a parallel batch) in the session's color", () => {
		const directory = stateDir();
		const session = cursorColor(undefined, directory);

		expect(cursorColor(cursorColorIdentity("parallel-cursor-of-app-1", undefined), directory)).toBe(session);
		expect(cursorColor(cursorColorIdentity("parallel-cursor-of-app-2", undefined), directory)).toBe(session);
		expect(cursorColor(cursorColorIdentity(undefined, undefined), directory)).toBe(session);
	});

	it("draws a worker's cursor in the worker's own color, the same wherever its cursor id is used", () => {
		const directory = stateDir();
		const session = cursorColor(undefined, directory);
		const own = cursorColor(cursorColorIdentity("worker-cursor", worker), directory);

		expect(own).not.toBe(session);
		expect(own).toBe(cursorColor("worker-cursor", directory));
	});
});

describe("#given separately launched servers #when each draws its cursor at once #then the machine's cursors stay apart", () => {
	it("spreads five live servers at least 45 degrees apart", async () => {
		const directory = stateDir();
		const live = await liveProcesses(directory, [undefined, undefined, undefined, undefined, undefined]);
		try {
			expect(live.colors.every((color) => /^[0-9a-f]{6}$/.test(color))).toBe(true);
			expectSpread(live.colors, 45);
		} finally {
			expect(await live.stop()).toEqual([0, 0, 0, 0, 0]);
		}
	});

	it("draws one color for servers that share one OPENCUA_CURSOR_ID", async () => {
		const directory = stateDir();
		const live = await liveProcesses(directory, ["shared-cursor", "shared-cursor"]);
		try {
			expect(live.colors[0]).toBe(live.colors[1]);
		} finally {
			await live.stop();
		}
	});

	it("frees an exited server's color for the next server", async () => {
		const directory = stateDir();
		const first = await liveProcesses(directory, ["first", "second"]);
		await first.stop();
		const next = await liveProcesses(directory, ["third"]);
		try {
			const book = JSON.parse(readFileSync(join(directory, "cursor-colors.json"), "utf8"));
			expect(Object.values(book.cursors)).toEqual([{ slot: 0, pids: [expect.any(Number)] }]);
		} finally {
			await next.stop();
		}
	});
});

describe("#given no daemon listening #when a worker's cursor first moves #then the daemon starts in that worker's color", () => {
	it("passes --color to the spawned overlay", async () => {
		const { spawned, spawnProcess } = recordingSpawn();
		const transport = defaultSocketTransport(
			() => 0,
			spawnProcess,
			undefined,
			"opencua-color-test.sock",
			refusedConnection,
			"ab12cd",
		);
		transport.send("set 1 1\n");
		const args = await Promise.race([
			spawned,
			Bun.sleep(2_000).then(() => {
				throw new Error("the overlay was never spawned");
			}),
		]);
		transport.close();
		expect(args[args.indexOf("--color") + 1]).toBe("ab12cd");
	});
});
