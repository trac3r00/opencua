#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = {
	...process.env,
	OPENCUA_CURSOR: process.env["OPENCUA_CURSOR"] ?? "off",
	OPENCUA_GESTURE_FOCUS_SETTLE_MS: process.env["OPENCUA_GESTURE_FOCUS_SETTLE_MS"] ?? "1",
	OPENCUA_GESTURE_HOVER_MS: process.env["OPENCUA_GESTURE_HOVER_MS"] ?? "1",
	OPENCUA_GESTURE_PRIMER_TO_CLICK_MS: process.env["OPENCUA_GESTURE_PRIMER_TO_CLICK_MS"] ?? "1",
	OPENCUA_GESTURE_CLICK_DRAIN_MS: process.env["OPENCUA_GESTURE_CLICK_DRAIN_MS"] ?? "1",
	OPENCUA_GESTURE_PRIMER_SETTLE_MS: process.env["OPENCUA_GESTURE_PRIMER_SETTLE_MS"] ?? "1",
	OPENCUA_TYPE_CHAR_DELAY_MS: process.env["OPENCUA_TYPE_CHAR_DELAY_MS"] ?? "1",
	OPENCUA_USER_IDLE_SECONDS: process.env["OPENCUA_USER_IDLE_SECONDS"] ?? "0",
};

const targets = process.argv.slice(2);
const scratch = mkdtempSync(join(tmpdir(), "opencua-bun-test-"));
const junitPath = join(scratch, "junit.xml");
const bunCommand = process.platform === "win32" ? "bun.exe" : "bun";

function extractFilesToRerun(logText, junitFile) {
	const files = new Set();
	for (const line of logText.split(/\r?\n/)) {
		const match = /^✗ ([^ ]+) \((?:worker crashed|aborted)/.exec(line);
		if (match?.[1]) files.add(match[1]);
	}
	try {
		const xml = readFileSync(junitFile, "utf8").replace(/\r?\n/g, " ");
		const pattern = /<testcase [^>]*file="([^"]*)"[^>]*>\s*<failure/g;
		for (let match = pattern.exec(xml); match !== null; match = pattern.exec(xml)) {
			if (match[1]) files.add(match[1]);
		}
	} catch {
		// junit file absent when bun aborted before writing it
	}
	return [...files].sort();
}

function runBun(args) {
	rmSync(junitPath, { force: true });
	const result = spawnSync(
		bunCommand,
		["test", "--parallel", "--timeout=30000", "--reporter=junit", `--reporter-outfile=${junitPath}`, ...args],
		{
			env,
			encoding: "utf8",
			stdio: ["inherit", "pipe", "pipe"],
		},
	);
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error) {
		process.stderr.write(`Failed to launch ${bunCommand}: ${result.error.message}\n`);
		return { status: 1, output: result.error.message };
	}
	return {
		status: result.status ?? 1,
		output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
	};
}

try {
	let current = runBun(targets);
	let attempt = 1;
	while (current.status !== 0 && attempt <= 3 && current.output.includes("a test worker process crashed")) {
		const rerun = extractFilesToRerun(current.output, junitPath);
		if (rerun.length === 0) break;
		process.stderr.write(
			`Bun crashed a test worker (a Bun runtime fault, not a test failure); running the ${rerun.length} affected files again (attempt ${attempt} of 3).\n`,
		);
		current = runBun(rerun);
		attempt += 1;
	}
	process.exitCode = current.status;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
