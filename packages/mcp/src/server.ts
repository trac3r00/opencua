#!/usr/bin/env node
// The process entry point. It loads only what its role needs: the supervisor that owns the client's stdio never
// loads the tool modules, so a new session reaches initialize after one load of them (in the child), not two.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { PERMISSION_REQUEST_FLAG, SELF_CHECK_FLAG } from "./entry-flags.js";
import { armProcessDeadline } from "./process-deadline.js";
import { SUPERVISED_CHILD_FLAG, nodeSupervisorOptions, startSupervisor } from "./supervisor.js";

/**
 * Serve through a supervisor that owns the client's stdio and runs the real server as a child: a crash, a rebuilt
 * server or a newly granted permission restarts the child behind the same connection, and the client is told to
 * list tools again, so no session restart is needed. OPENCUA_SUPERVISOR=off serves directly.
 */
function superviseServer(): void {
	const handle = startSupervisor(
		nodeSupervisorOptions(fileURLToPath(import.meta.url), process.argv.slice(2), SELF_CHECK_FLAG),
	);
	const exitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
	for (const [signal, code] of Object.entries(exitCodes)) {
		process.once(signal, () => {
			process.stdin.destroy();
			void handle.done.finally(() => process.exit(code));
			process.stdin.emit("end");
		});
	}
	void handle.done.then((code) => process.exit(code));
}

/**
 * Whether this file is the process entry point. The loader resolves the module's own path through symlinks while
 * argv keeps the path as typed, so both sides are compared as real paths: a checkout under a symlinked directory
 * (/tmp is one on macOS) would otherwise never start the server.
 */
function isEntryPoint(): boolean {
	const entry = process.argv[1];
	if (entry === undefined) {
		return false;
	}
	try {
		return realpathSync(entry) === fileURLToPath(import.meta.url);
	} catch {
		return false;
	}
}

/**
 * How long a self-check may run. It answers in about a second; whoever started it stops waiting well within this
 * (the supervisors end it with their session, `opencua doctor` after 30 s), so past it nobody reads the answer.
 */
const SELF_CHECK_DEADLINE_MS = 20_000;

/** The server's one-file build, written by scripts/bundle-server.mjs beside the compiled modules. */
export const SERVER_BUNDLE = "mcp-server.bundle.js";

/**
 * The module the server runs from: the one-file build while it is newer than every compiled module beside it, else
 * the compiled modules. A TypeScript-only rebuild (the watch in `pnpm dev`) leaves the bundle behind its sources, and
 * then it must not run. `modified` answers a file's modification time; `names` are the files of the directory.
 */
export function serverModuleName(
	names: readonly string[],
	modified: (name: string) => number,
	platform: NodeJS.Platform = "darwin",
): string {
	const bundle = platform === "win32" ? "windows-mcp-server.bundle.js" : SERVER_BUNDLE;
	const entry = platform === "win32" ? "windows-mcp-server.js" : "mcp-server.js";
	if (!names.includes(bundle)) {
		return entry;
	}
	const bundled = modified(bundle);
	const stale = names.some((name) => name.endsWith(".js") && name !== bundle && modified(name) > bundled);
	return stale ? entry : bundle;
}

function serverModuleUrl(): URL {
	const directory = fileURLToPath(new URL(".", import.meta.url));
	const name = serverModuleName(
		readdirSync(directory),
		(file) => statSync(join(directory, file)).mtimeMs,
		process.platform,
	);
	return new URL(`./${name}`, import.meta.url);
}

async function run(): Promise<void> {
	const requestIndex = process.argv.indexOf(PERMISSION_REQUEST_FLAG);
	if (process.platform === "win32") {
		if (requestIndex !== -1) throw new Error("macOS permission prompts are not available on Windows");
		const windows: typeof import("./windows-mcp-server.js") = await import(serverModuleUrl().href);
		if (process.argv.includes(SELF_CHECK_FLAG)) {
			armProcessDeadline(SELF_CHECK_DEADLINE_MS);
			const report = await windows.windowsSelfCheck();
			process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
			return;
		}
		await windows.main();
	} else if (process.argv.includes(SELF_CHECK_FLAG)) {
		armProcessDeadline(SELF_CHECK_DEADLINE_MS);
		const { selfCheckReport } = await import("./self-check.js");
		process.stdout.write(`${JSON.stringify(selfCheckReport())}\n`, () => process.exit(0));
	} else if (requestIndex !== -1) {
		const { parsePermissionRequests, requestPermissions } = await import("./self-check.js");
		const report = requestPermissions(parsePermissionRequests(process.argv[requestIndex + 1] ?? ""));
		process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
	} else if (!process.argv.includes(SUPERVISED_CHILD_FLAG) && process.env["OPENCUA_SUPERVISOR"] !== "off") {
		superviseServer();
	} else {
		warmWindowServerConnection();
		const { main }: typeof import("./mcp-server.js") = await import(serverModuleUrl().href);
		await main();
	}
}

/**
 * A process's first WindowServer window listing opens its connection to the WindowServer: about 180 ms, measured,
 * that every later listing is spared. A worker pays it while this thread loads the server's modules, and since the
 * connection is the process's, the first listing a call makes here then takes a millisecond instead of holding that
 * call. Where the worker cannot start, the first listing pays it as before.
 */
function warmWindowServerConnection(): void {
	if (process.platform !== "darwin") return;
	try {
		const windowList = new URL("./platform/macos-ffi/window-list.js", import.meta.resolve("@opencua/core")).href;
		const worker = new Worker(
			`import(${JSON.stringify(windowList)}).then((list) => list.listWindows({ onScreenOnly: true })).catch(() => {});`,
			{ eval: true },
		);
		worker.on("error", () => undefined);
		worker.unref();
	} catch {
		/* the first listing pays it */
	}
}

if (isEntryPoint()) {
	run().catch((error: unknown) => {
		const details = error instanceof Error ? (error.stack ?? error.message) : String(error);
		process.stderr.write(`Fatal error: ${details}\n`);
		process.exit(1);
	});
}
