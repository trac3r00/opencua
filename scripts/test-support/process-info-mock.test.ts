import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readTypeScriptSources, repositoryRoot } from "./ts-sources.js";

const FIX =
	"A whole-module mock of process-info.js must export every function process-info.ts exports, or spread the real module. macos-preflight.test.ts mocked only processStartTime at 2405336, and hostsWebPages then threw because listProcessIds, processExecutablePath, and responsibleProcess were missing. packages/core/src/platform/macos-input-iphone-mirroring.test.ts still mocks only processStartTime.";

function processInfoExports(source: string): string[] {
	return [...source.matchAll(/^export function (\w+)/gm)]
		.map((match) => match[1] ?? "")
		.filter((name) => name.length > 0);
}

function mockFactories(text: string): string[] {
	const factories: string[] = [];
	const pattern = /(?:vi\.mock|mock\.module)\(\s*["'][^"']*process-info\.js["']\s*,\s*\(\)\s*=>\s*/g;
	for (const match of text.matchAll(pattern)) {
		const start = match.index + match[0].length;
		const rest = text.slice(start);
		const objectAt = rest.startsWith("({") ? 1 : rest.startsWith("{") ? 0 : -1;
		if (objectAt >= 0) {
			factories.push(balanced(rest.slice(objectAt), "{", "}"));
			continue;
		}
		const ident = /^[A-Za-z_][\w]*/.exec(rest)?.[0];
		if (ident === undefined) {
			factories.push(rest.slice(0, 200));
			continue;
		}
		const declared = new RegExp(`(?:const|let)\\s+${ident}\\s*=\\s*`).exec(text);
		if (declared === null) {
			factories.push(ident);
			continue;
		}
		const init = text.slice(declared.index + declared[0].length);
		const initObjectAt = init.indexOf("{");
		factories.push(
			initObjectAt >= 0 && initObjectAt < 80 ? balanced(init.slice(initObjectAt), "{", "}") : init.slice(0, 200),
		);
	}
	return factories;
}

function balanced(text: string, open: string, close: string): string {
	let depth = 0;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (char === open) depth += 1;
		if (char === close) {
			depth -= 1;
			if (depth === 0) return text.slice(0, index + 1);
		}
	}
	return text;
}

function spreadsRealModule(factory: string): boolean {
	return /\.\.\.\s*(?:real\w*|actual\w*|\w*[Pp]rocessInfo\w*)/.test(factory) || factory.includes("importActual");
}

describe("#given a test that replaces process-info #when the host loads web content #then the mock keeps every export", () => {
	it("rejects a process-info mock that drops an export", () => {
		const root = repositoryRoot();
		const exports = processInfoExports(
			readFileSync(join(root, "packages/core/src/platform/macos-ffi/process-info.ts"), "utf8"),
		);
		const problems: string[] = [];
		for (const source of readTypeScriptSources(["packages"])) {
			if (!source.path.endsWith(".test.ts")) continue;
			for (const factory of mockFactories(source.text)) {
				if (spreadsRealModule(factory)) continue;
				const missing = exports.filter((name) => !factory.includes(`${name}:`));
				if (missing.length > 0) problems.push(`${source.path} omits ${missing.join(", ")}`);
			}
		}
		expect(problems, FIX).toEqual([]);
	});
});
