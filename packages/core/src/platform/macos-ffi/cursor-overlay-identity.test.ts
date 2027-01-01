import { describe, expect, it } from "bun:test";
import { EventEmitter, once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { type Server, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withCursorIdentity } from "../../computer/cursor-scope.js";
import { createCursorOverlay, cursorOverlaySocketPath, defaultSocketTransport } from "./cursor-overlay.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return {
		promise,
		resolve(): void {
			resolvePromise?.();
		},
	};
}

describe("#given a TMPDIR too long for a unix socket path #when the daemon socket is chosen #then it goes to a short directory only this user can enter", () => {
	// macOS cuts a socket path past 103 bytes: the daemon would bind a name nobody connects to.
	const longDirectory = `/var/folders/tz/9h9jcw_s2jn6qm8cfsn5tkr40000gn/T/${"x".repeat(40)}`;

	it("#when the short root is free #then a private directory is made there and the path fits", async () => {
		const root = await mkdtemp("/tmp/oc-");
		try {
			const fallback = cursorOverlaySocketPath("agent-one", longDirectory, root);

			expect(Buffer.byteLength(fallback)).toBeLessThanOrEqual(103);
			expect(fallback).toMatch(/ac-[a-f0-9]{24}\.sock$/);
			expect(fallback).not.toBe(cursorOverlaySocketPath("agent-two", longDirectory, root));
			expect((await stat(join(fallback, ".."))).mode & 0o777).toBe(0o700);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("#when the directory there is open to others #then it is refused instead of used", async () => {
		const root = await mkdtemp("/tmp/oc-");
		try {
			const shared = join(root, `opencua-${process.getuid?.() ?? 0}`);
			await mkdir(shared);
			await chmod(shared, 0o777);

			expect(() => cursorOverlaySocketPath("agent-one", longDirectory, root)).toThrow(/private directory/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("#given cursor identities #when resolving daemon sockets #then routing is isolated and stable", () => {
	it("routes distinct identities separately and repeats the same route deterministically", () => {
		const first = cursorOverlaySocketPath("agent-one");
		const second = cursorOverlaySocketPath("agent-two");

		expect(first).not.toBe(second);
		expect(cursorOverlaySocketPath("agent-one")).toBe(first);
		expect(first).toMatch(/ac-[a-f0-9]{24}\.sock$/);
	});

	it("rejects unsafe identities before they can form socket paths", () => {
		expect(cursorOverlaySocketPath("../other")).toMatch(/ac-[a-f0-9]{24}\.sock$/);
		expect(() => cursorOverlaySocketPath("")).toThrow(/identity/);
		expect(cursorOverlaySocketPath("agent-one", "/tmp/short")).toMatch(/^\/tmp\/short\/ac-[a-f0-9]{24}\.sock$/);
		expect(() => cursorOverlaySocketPath("bad\u0000identity")).toThrow(/identity/);
		expect(() => cursorOverlaySocketPath("x".repeat(1_025))).toThrow(/identity/);
	});

	it("uses a process-specific default while explicit identities reconnect across processes", () => {
		const firstDefault = cursorOverlaySocketPath();
		const explicit = cursorOverlaySocketPath("stable-cli-session");

		expect(firstDefault).toBe(cursorOverlaySocketPath());
		expect(firstDefault).not.toBe(explicit);
		expect(cursorOverlaySocketPath("stable-cli-session")).toBe(explicit);
	});

	it("#given an overlay #when identities interleave #then each lazily owns its transport", async () => {
		const routes: { readonly identity: string; readonly commands: string[]; closes: number }[] = [];
		const overlay = createCursorOverlay((identity) => {
			const route = { identity: identity ?? "unscoped", commands: [] as string[], closes: 0 };
			routes.push(route);
			return {
				send(command: string): void {
					route.commands.push(command);
				},
				close(): void {
					route.closes += 1;
				},
			};
		});
		const firstStarted = deferred();
		const resumeFirst = deferred();
		const first = withCursorIdentity("overlay-one", async () => {
			overlay.set({ x: 10, y: 11 });
			firstStarted.resolve();
			await resumeFirst.promise;
			overlay.hide();
		});
		await firstStarted.promise;

		await withCursorIdentity("overlay-two", async () => {
			overlay.set({ x: 20, y: 21 });
			await Promise.resolve();
		});
		resumeFirst.resolve();
		await first;
		overlay.close();

		expect(routes.map(({ identity, commands, closes }) => ({ identity, commands, closes }))).toEqual([
			{ identity: "overlay-one", commands: ["set 10 11\n", "hide\n"], closes: 1 },
			{ identity: "overlay-two", commands: ["set 20 21\n"], closes: 1 },
		]);
	});

	it("#given a named cursor #when choosing its socket #then macOS can bind the actual path", async () => {
		const path = cursorOverlaySocketPath(`socket-qa-${process.pid}`);
		const server = createServer();
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.once("listening", resolve);
				server.listen(path);
			});
			expect(server.listening).toBe(true);
		} finally {
			if (server.listening) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}
	});

	it("keeps hide and close operations on one transport away from another socket", async () => {
		const directory = await mkdtemp(join(tmpdir(), "opencua-identity-test-"));
		const paths = [join(directory, "one.sock"), join(directory, "two.sock")];
		const received = [[], []] as string[][];
		const servers: Server[] = [];
		const events = new EventEmitter();
		try {
			for (const [index, path] of paths.entries()) {
				const server = createServer((socket) => {
					socket.on("data", (chunk: Buffer) => {
						const command = chunk.toString("utf8");
						received[index]?.push(command);
						events.emit(`data-${index}`, command);
					});
				});
				servers.push(server);
				const listening = once(server, "listening");
				server.listen(path);
				await listening;
			}

			// Only these owned sockets are reached; the human desktop's overlay daemon is never started.
			const refuseSpawn = (): never => {
				throw new Error("An identity test attempted to start the overlay daemon.");
			};
			const first = defaultSocketTransport(Date.now, refuseSpawn, undefined, paths[0], (path) => connect(path));
			const second = defaultSocketTransport(Date.now, refuseSpawn, undefined, paths[1], (path) => connect(path));
			const firstHidden = once(events, "data-0");
			first.send("hide\n");
			await firstHidden;
			first.close();

			const secondSet = once(events, "data-1");
			second.send("set 1 2\n");
			await secondSet;

			expect(received).toEqual([["hide\n"], ["set 1 2\n"]]);
		} finally {
			await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("#given cursors of several identities #when the overlay closes on the way out #then flush waits for every hide", () => {
	const refuseSpawn = (): never => {
		throw new Error("A flush test attempted to start the overlay daemon.");
	};

	it("#when each daemon takes the hides #then flush resolves only after every identity's hide reached it", async () => {
		const directory = await mkdtemp(join(tmpdir(), "opencua-flush-test-"));
		const received = new Map<string, string[]>();
		const servers: Server[] = [];
		try {
			const paths = new Map<string, string>();
			for (const identity of ["unscoped", "worker-one"]) {
				const path = join(directory, `${identity}.sock`);
				const commands: string[] = [];
				received.set(identity, commands);
				const server = createServer((socket) => {
					socket.on("data", (chunk: Buffer) => commands.push(chunk.toString("utf8")));
				});
				servers.push(server);
				const listening = once(server, "listening");
				server.listen(path);
				await listening;
				paths.set(identity, path);
			}
			const overlay = createCursorOverlay(
				(identity) =>
					defaultSocketTransport(Date.now, refuseSpawn, undefined, paths.get(identity ?? "unscoped"), (path) =>
						connect(path),
					),
				null,
			);
			overlay.frame?.({ x: 0, y: 0, width: 100, height: 80 }, 41, 7);
			withCursorIdentity("worker-one", () => overlay.set({ x: 5, y: 6 }, 42));

			overlay.close();
			await overlay.flush?.(5_000);

			// Without the flush the process exits here, and both cursors stay drawn on the person's screen.
			expect(Object.fromEntries(received)).toEqual({
				unscoped: ["pid 41 frame 0 0 100 80 7\n", "pid 41 hide\n"],
				"worker-one": ["pid 42 set 5 6\n", "pid 42 hide\n"],
			});
		} finally {
			await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("#when a daemon never answers #then flush gives up at its deadline instead of holding the exit", async () => {
		// A socket that never connects, errors or closes: the hide stays queued for good.
		const silent = new EventEmitter() as unknown as ReturnType<typeof connect>;
		const transport = defaultSocketTransport(Date.now, refuseSpawn, undefined, "/tmp/unused.sock", () => silent);
		transport.send("hide\n", 41);

		const started = Date.now();
		await transport.flush(25);

		expect(Date.now() - started).toBeGreaterThanOrEqual(20);
	});

	it("#when nothing is queued #then flush resolves at once", async () => {
		const transport = defaultSocketTransport(Date.now, refuseSpawn, undefined, "/tmp/unused.sock", () => {
			throw new Error("nothing was sent, so nothing connects");
		});

		await transport.flush(60_000);
	});
});
