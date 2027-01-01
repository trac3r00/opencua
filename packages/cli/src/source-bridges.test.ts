import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY = "cli.ts";
const RELATIVE_SPECIFIER = /(?:from|import)\s*\(?\s*["'](\.\/[^"']+)["']/g;
const FIX =
	"Do not add a .js bridge beside a CLI module. Node loads CLI source through scripts/register-cli-ts-specifiers.mjs, which resolves a missing relative .js import to the .ts file.";

const relativeImportsOf = (file: string): string[] =>
	[...readFileSync(join(SRC_DIR, file), "utf8").matchAll(RELATIVE_SPECIFIER)]
		.map((match) => match[1] ?? "")
		.filter((specifier) => specifier !== "")
		.map((specifier) => specifier.slice("./".length));

describe("source bridges", () => {
	test("#given src #when it is listed #then no .js bridge sits beside a .ts module", () => {
		const bridges = readdirSync(SRC_DIR).filter((file) => file.endsWith(".js"));
		expect(bridges, FIX).toEqual([]);
	});

	test("#given cli.ts and its transitive relative imports #when the import graph is walked #then each .js specifier names a .ts module and no bridge file", () => {
		const visited = new Set<string>([ENTRY]);
		const queue = [ENTRY];
		const problems: string[] = [];
		for (let index = 0; index < queue.length; index++) {
			const file = queue[index] ?? ENTRY;
			for (const specifier of relativeImportsOf(file)) {
				const target = specifier.replace(/\.js$/, ".ts");
				if (!existsSync(join(SRC_DIR, target))) {
					problems.push(`${file} imports ${specifier}: ${target} is missing`);
					continue;
				}
				if (!visited.has(target)) {
					visited.add(target);
					queue.push(target);
				}
			}
		}
		for (const target of visited) {
			if (target === ENTRY) continue;
			const bridge = target.replace(/\.ts$/, ".js");
			if (existsSync(join(SRC_DIR, bridge))) {
				problems.push(`${bridge} is a source bridge; ${FIX}`);
			}
		}
		expect(problems, FIX).toEqual([]);
	});
});
