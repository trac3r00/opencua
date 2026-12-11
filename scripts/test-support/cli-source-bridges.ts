import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, delimiter, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "./ts-sources.js";

export const CLI_TS_REGISTER = "scripts/register-cli-ts-specifiers.mjs";

const STRIP_TYPES = "--experimental-strip-types";

export const CLI_SOURCE_BRIDGE_FIX =
	"Do not add a .js file beside a CLI .ts module. Node's type-stripping runner does not remap a .js specifier to the .ts source; buddy-commands.js and the other bridges under packages/cli/src existed for that. Load the source with scripts/register-cli-ts-specifiers.mjs, which resolves a missing relative .js import to the .ts file. A --experimental-strip-types command has to pass that hook.";

const FROM_SPECIFIER = /(?:from\s*|import\s*\(\s*)["']([^"']+)["']/g;

export function cliSourceNodeArgs(entry: string, root = repositoryRoot()): string[] {
	return [STRIP_TYPES, "--import", join(root, CLI_TS_REGISTER), entry];
}

export function findCliSourceBridgeProblems(root = repositoryRoot()): string[] {
	const problems: string[] = [];
	const cliSrc = join(root, "packages/cli/src");
	walk(cliSrc, (path) => {
		if (!path.endsWith(".js")) return;
		problems.push(`${display(root, path)}: delete this bridge`);
	});
	for (const directory of [join(root, "packages"), join(root, "scripts")]) {
		walk(directory, (path) => {
			if (!scanned(path)) return;
			const text = readFileSync(path, "utf8");
			if (text.includes(STRIP_TYPES) && !text.includes(CLI_TS_REGISTER)) {
				problems.push(`${display(root, path)}: ${STRIP_TYPES} does not load ${CLI_TS_REGISTER}`);
			}
		});
	}
	problems.push(...proveResolver(root));
	return problems;
}

function proveResolver(root: string): string[] {
	const node = nodeBinary();
	for (const candidate of proofCandidates(root)) {
		const loaded = spawnSync(node, cliSourceNodeArgs(candidate.entry, root), { encoding: "utf8" });
		if (loaded.status !== 0) continue;
		const bare = spawnSync(node, [STRIP_TYPES, candidate.entry], { encoding: "utf8" });
		const rel = display(root, candidate.entry);
		if (bare.status === 0) {
			return [`${rel} loaded without ${CLI_TS_REGISTER}; ${candidate.specifier} resolved`];
		}
		const output = `${bare.stdout}${bare.stderr}`;
		const missing = basename(candidate.specifier);
		if (!output.includes(missing)) {
			return [`${rel} failed without ${CLI_TS_REGISTER} but did not name ${missing}`];
		}
		return [];
	}
	return [`no packages/cli/src module loads through ${CLI_TS_REGISTER} and fails without it`];
}

interface ProofCandidate {
	readonly entry: string;
	readonly specifier: string;
}

function proofCandidates(root: string): ProofCandidate[] {
	const found: ProofCandidate[] = [];
	walk(join(root, "packages/cli/src"), (path) => {
		if (!path.endsWith(".ts") || path.endsWith(".d.ts") || path.endsWith(".test.ts")) return;
		const text = readFileSync(path, "utf8");
		const specifiers = [...text.matchAll(FROM_SPECIFIER)].map((match) => match[1] ?? "");
		const relativeJs = specifiers.filter((specifier) => isRelativeJs(specifier));
		if (relativeJs.length === 0) return;
		if (specifiers.some((specifier) => !specifier.startsWith("node:") && !isRelativeJs(specifier))) return;
		const specifier = relativeJs[0];
		if (specifier === undefined) return;
		const target = join(path, "..", `${specifier.slice(0, -3)}.ts`);
		if (!existsSync(target)) return;
		found.push({ entry: path, specifier });
	});
	found.sort((left, right) => (left.entry < right.entry ? -1 : left.entry > right.entry ? 1 : 0));
	return found;
}

function isRelativeJs(specifier: string): boolean {
	return (specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js");
}

function nodeBinary(): string {
	for (const directory of (process.env["PATH"] ?? "").split(delimiter)) {
		if (directory === "") continue;
		const candidate = join(directory, "node");
		if (!existsSync(candidate)) continue;
		if (!basename(realpathSync(candidate)).startsWith("bun")) return candidate;
	}
	return process.execPath;
}

function scanned(path: string): boolean {
	return path.endsWith(".ts") || path.endsWith(".mjs") || path.endsWith(".sh");
}

function display(root: string, path: string): string {
	return relative(root, path).split("\\").join("/");
}

function walk(directory: string, visit: (path: string) => void): void {
	for (const item of readdirSync(directory, { withFileTypes: true })) {
		if (item.name === "node_modules" || item.name === "dist" || item.name === "vendor") continue;
		const path = join(directory, item.name);
		if (item.isDirectory()) walk(path, visit);
		else visit(path);
	}
}

function isDirectRun(): boolean {
	const entry = process.argv[1];
	if (entry === undefined) return false;
	return import.meta.url === pathToFileURL(realpathSync(entry)).href;
}

if (isDirectRun()) {
	const problems = findCliSourceBridgeProblems();
	if (problems.length > 0) {
		process.stderr.write(`${CLI_SOURCE_BRIDGE_FIX}\n${problems.join("\n")}\n`);
		process.exit(1);
	}
}
