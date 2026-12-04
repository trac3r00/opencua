import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const coverage = join(root, "docs/internal/property-coverage");
const TESTED = new Set([
	"property-test",
	"property-test-failing",
	"proven-exhaustive",
	"holds-sampled",
	"counterexample-bug",
	"counterexample-hardening",
	"counterexample-disputed",
]);

interface Entry {
	readonly key: string;
	readonly status: string;
	readonly file: string;
	readonly reason: string;
}

function fields(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a JSON object");
	return Object.fromEntries(Object.entries(value));
}

function entry(value: unknown, keyField: string): Entry {
	const raw = fields(value);
	const text = (name: string): string => {
		const found = raw[name];
		return typeof found === "string" ? found : "";
	};
	return { key: text(keyField), status: text("status"), file: text("file"), reason: text("reason") };
}

function tally(entries: readonly Entry[]): Record<string, number> {
	const result: Record<string, number> = {};
	for (const item of entries) result[item.status] = (result[item.status] ?? 0) + 1;
	return result;
}

const sources = new Map<string, string>();
function source(path: string): string {
	const known = sources.get(path);
	if (known !== undefined) return known;
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	sources.set(path, text);
	return text;
}

function propertyTestFiles(directory: string): string[] {
	const found: string[] = [];
	for (const item of readdirSync(directory, { withFileTypes: true })) {
		if (item.name === "node_modules" || item.name === "dist" || item.name.startsWith(".")) continue;
		const path = join(directory, item.name);
		if (item.isDirectory()) found.push(...propertyTestFiles(path));
		else if (/\.property(-\d+)?\.test\.(ts|mjs)$/.test(item.name)) found.push(path);
	}
	return found;
}

function tagged(pattern: RegExp): Map<string, string> {
	const owners = new Map<string, string>();
	for (const directory of ["packages", "scripts"]) {
		for (const path of propertyTestFiles(join(root, directory))) {
			for (const match of source(path).matchAll(pattern)) {
				const key = match[1];
				if (key !== undefined) owners.set(key, relative(root, path));
			}
		}
	}
	return owners;
}

const fixMap: unknown = JSON.parse(readFileSync(join(coverage, "fix-map.json"), "utf8"));
const fixList = fields(fixMap)["fixes"];
const fixes = (Array.isArray(fixList) ? fixList : []).map((value: unknown) => entry(value, "sha"));
const lines = readFileSync(join(coverage, "invariant-map.jsonl"), "utf8")
	.split("\n")
	.filter((line) => line !== "");
const invariantHeader: unknown = JSON.parse(lines[0] ?? "{}");
const invariants = lines.slice(1).map((line) => {
	const parsed: unknown = JSON.parse(line);
	return entry(parsed, "id");
});

describe.each([
	{
		name: "fix commits",
		entries: fixes,
		header: fields(fields(fixMap)["counts"]),
		tags: tagged(/\(fix ([0-9a-f]{7,40})\)/g),
		tag: (key: string) => `(fix ${key})`,
	},
	{
		name: "invariants",
		entries: invariants,
		header: fields(fields(invariantHeader)["counts"]),
		tags: tagged(/\(invariant (inv-\d+)\)/g),
		tag: (key: string) => `(invariant ${key})`,
	},
])("#given the coverage map of $name", ({ entries, header, tags, tag }) => {
	it("#when it is read #then it is not empty and its counts match its entries", () => {
		expect(entries.length).toBeGreaterThan(0);
		expect(header).toEqual(tally(entries));
	});

	it("#when an entry names a test #then that file carries the entry's tag", () => {
		const missing = entries
			.filter((item) => TESTED.has(item.status))
			.filter((item) => !source(join(root, item.file)).includes(tag(item.key)))
			.map((item) => `${item.key} -> ${item.file}`);
		expect(missing).toEqual([]);
	});

	it("#when an entry names no test #then it gives a reason", () => {
		const silent = entries
			.filter((item) => !TESTED.has(item.status) && item.status !== "code-removed" && item.reason === "")
			.map((item) => item.key);
		expect(silent).toEqual([]);
	});

	it("#when a property test carries a tag #then the map sends that entry to the same file", () => {
		const byKey = new Map<string, Entry>(entries.map((item): [string, Entry] => [item.key, item]));
		const stray = [...tags]
			.filter(([key, file]) => byKey.get(key)?.file !== file)
			.map(([key, file]) => `${key} in ${file}`);
		expect(stray).toEqual([]);
	});
});
