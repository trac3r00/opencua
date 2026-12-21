#!/usr/bin/env node
// Time to first output of the CLI (--help, --version) and of the MCP server (initialize, tools/list) for one or two
// builds, interleaved run by run so machine drift hits every build alike. A build is a monorepo root with dist output.
//
//   <node> scripts/bench-startup.mjs [--runs N] <build> [<build>]
//
// Run it with a real Node binary: every path is spawned with the binary that runs this script. The MCP server is
// built the way the protocol tests build it (an injected fake computer), so a run spawns no menu bar item, cursor
// overlay or other helper; native start-up work that only a real computer triggers is therefore not timed.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SERVE_FLAG = "--serve-mcp";

/** Serve one build's MCP server on stdio with a fake computer; the bench spawns this script in this mode. */
async function serveMcp(build) {
	const dist = join(resolve(build), "packages/mcp/dist");
	const sdk = realpathSync(join(dist, "../node_modules/@modelcontextprotocol/sdk"));
	const { createMcpServer } = await import(pathToFileURL(join(dist, "mcp-server.js")).href);
	const { StdioServerTransport } = await import(pathToFileURL(join(sdk, "dist/esm/server/stdio.js")).href);
	const { HotFrameSource } = await import(pathToFileURL(join(dist, "../../core/dist/index.js")).href);
	const computer = { delivery: "background" };
	// Builds differ in how many parameters come before the options, so the options are placed by name.
	const names = /\(([^)]*)\)/.exec(String(createMcpServer))?.[1].split(",") ?? [];
	const optionsAt = names.findIndex((name) => name.trim().split(/[\s=]/)[0] === "options");
	if (optionsAt < 1) throw new Error(`cannot find the options parameter of createMcpServer in ${dist}`);
	const parameters = new Array(optionsAt + 1).fill(undefined);
	parameters[0] = computer;
	parameters[optionsAt] = { hotFramesSource: new HotFrameSource({ spawnWorker: () => undefined }) };
	const server = createMcpServer(...parameters);
	process.stdin.once("end", () => process.exit(0));
	await server.connect(new StdioServerTransport());
}

function median(values) {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function elapsedSince(start) {
	return Number(process.hrtime.bigint() - start) / 1e6;
}

/** Milliseconds from spawn to the first stdout byte, or to exit when the command prints nothing. */
function timeFirstOutput(args, env) {
	return new Promise((resolveRun, rejectRun) => {
		const start = process.hrtime.bigint();
		const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "inherit"] });
		let first;
		child.stdout.on("data", () => {
			first ??= elapsedSince(start);
		});
		child.once("error", rejectRun);
		child.once("close", (code) => {
			if (code !== 0) rejectRun(new Error(`${args.join(" ")} exited with ${code}`));
			else resolveRun(first ?? elapsedSince(start));
		});
	});
}

/** Milliseconds from spawn to the initialize reply and to the tools/list reply of one MCP server process. */
function timeMcp(build, env) {
	return new Promise((resolveRun, rejectRun) => {
		const start = process.hrtime.bigint();
		const child = spawn(process.execPath, [process.argv[1], SERVE_FLAG, build], {
			env,
			timeout: 30_000,
			stdio: ["pipe", "pipe", "inherit"],
		});
		const times = {};
		let buffer = "";
		const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const message = JSON.parse(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				if (
					(message.id === 1 && !message.result?.protocolVersion) ||
					(message.id === 2 && !Array.isArray(message.result?.tools))
				) {
					child.kill();
					rejectRun(new Error(`Invalid MCP reply ${message.id} from ${build}: ${JSON.stringify(message.error)}`));
					return;
				}
				if (message.id === 1) {
					times.initialize = elapsedSince(start);
					send({ jsonrpc: "2.0", method: "notifications/initialized" });
					send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
				} else if (message.id === 2) {
					times.toolsList = elapsedSince(start);
					child.stdin.end();
				}
			}
		});
		child.once("error", rejectRun);
		child.once("close", (code) => {
			if (code !== 0 || times.toolsList === undefined)
				rejectRun(new Error(`MCP server for ${build} exited with ${code}`));
			else resolveRun(times);
		});
		send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "bench-startup", version: "1" },
			},
		});
	});
}

async function bench(builds, runs) {
	const scratch = mkdtempSync(join(tmpdir(), "opencua-bench-startup-"));
	try {
		const emptyScript = join(scratch, "empty.mjs");
		writeFileSync(emptyScript, "");
		const env = {
			...process.env,
			OPENCUA_STATE_DIR: join(scratch, "state"),
			OPENCUA_CURSOR: "off",
			// Builds from before the browser bridge was removed must not start it.
			OPENCUA_BROWSER: "off",
			OPENCUA_CLI_DAEMON: "off",
		};
		const samples = new Map();
		const record = (path, build, value) => {
			const key = `${path}\t${build}`;
			samples.set(key, [...(samples.get(key) ?? []), value]);
		};
		// One unrecorded round first: it fills the compile cache and the file cache for every build.
		for (let run = -1; run < runs; run += 1) {
			for (const build of builds) {
				const cli = join(build, "packages/cli/dist/cli.js");
				const floor = await timeFirstOutput([emptyScript], env);
				const help = await timeFirstOutput([cli, "--help"], env);
				const version = await timeFirstOutput([cli, "--version"], env);
				const mcp = await timeMcp(build, env);
				if (run < 0) continue;
				record("floor (empty script)", build, floor);
				record("cli --help", build, help);
				record("cli --version", build, version);
				record("mcp initialize", build, mcp.initialize);
				record("mcp tools/list", build, mcp.toolsList);
			}
		}
		return samples;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function report(samples, builds) {
	const paths = [...new Set([...samples.keys()].map((key) => key.split("\t")[0]))];
	for (const path of paths) {
		const medians = builds.map((build) => median(samples.get(`${path}\t${build}`)));
		const cells = medians.map((value, index) => `${String.fromCharCode(65 + index)} ${value.toFixed(1)} ms`);
		const ratio = medians.length === 2 ? `  B/A ${(medians[1] / medians[0]).toFixed(3)}` : "";
		process.stdout.write(`${path.padEnd(22)} ${cells.join("  ")}${ratio}\n`);
	}
	for (const [index, build] of builds.entries()) {
		process.stdout.write(`${String.fromCharCode(65 + index)} = ${build}\n`);
	}
	process.stdout.write(
		`raw ${JSON.stringify(Object.fromEntries([...samples].map(([key, values]) => [key, values.map((value) => Number(value.toFixed(1)))])))}\n`,
	);
}

const args = process.argv.slice(2);
if (args[0] === SERVE_FLAG && args[1] !== undefined) {
	await serveMcp(args[1]);
} else {
	const runsIndex = args.indexOf("--runs");
	const runs = runsIndex === -1 ? 15 : Number(args[runsIndex + 1]);
	const builds = args
		.filter((_arg, index) => runsIndex === -1 || (index !== runsIndex && index !== runsIndex + 1))
		.map((build) => realpathSync(build));
	if (!Number.isInteger(runs) || runs < 1 || builds.length < 1 || builds.length > 2) {
		process.stderr.write("usage: bench-startup.mjs [--runs N] <build> [<build>]\n");
		process.exit(2);
	}
	if (new Set(builds).size !== builds.length) {
		throw new Error("Compare two distinct build directories");
	}
	report(await bench(builds, runs), builds);
}
