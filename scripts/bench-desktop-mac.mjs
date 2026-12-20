import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { capture } from "./bench-desktop-capture.mjs";
import { assess, compare } from "./bench-desktop-report.mjs";

function json(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

async function main([command, ...args]) {
	if (command === "capture") {
		const trace = await capture(args);
		return { ...trace, ...assess(trace) };
	}
	if (command === "compare" && args.length === 1) {
		const [file] = args;
		const plan = json(file === "-" ? 0 : file);
		return compare(plan, (path) => json(resolve(dirname(file), path)));
	}
	throw new Error("Use capture --live SUITE TASK VENDOR REP SECONDS or compare PLAN.json");
}

try {
	const report = await main(process.argv.slice(2));
	process.stdout.write(`${JSON.stringify(report)}\n`);
	// The monitor cannot certify keyboard delivery, even with a complete series of stable samples.
	process.exitCode = report.noninterference === "failed" ? 1 : 2;
} catch (error) {
	process.stderr.write(`Desktop benchmark: ${error.message}\n`);
	process.exitCode = 64;
}
