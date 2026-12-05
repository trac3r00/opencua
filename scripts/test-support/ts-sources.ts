import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRECTORIES = new Set(["node_modules", "dist", ".git", "vendor", ".build", ".omo"]);

export interface TypeScriptSource {
	/** Path relative to the repository root, with `/` separators. */
	readonly path: string;
	readonly text: string;
}

export function repositoryRoot(): string {
	let directory = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		if (existsSync(join(directory, "pnpm-workspace.yaml"))) return directory;
		const parent = dirname(directory);
		if (parent === directory) throw new Error("pnpm-workspace.yaml not found above the source scanner");
		directory = parent;
	}
}

export function readTypeScriptSources(directories: readonly string[]): TypeScriptSource[] {
	const root = repositoryRoot();
	const found: TypeScriptSource[] = [];
	const walk = (directory: string): void => {
		for (const item of readdirSync(directory, { withFileTypes: true })) {
			if (SKIP_DIRECTORIES.has(item.name)) continue;
			const path = join(directory, item.name);
			if (item.isDirectory()) {
				walk(path);
				continue;
			}
			if (!item.name.endsWith(".ts") || item.name.endsWith(".d.ts")) continue;
			found.push({ path: relative(root, path).split("\\").join("/"), text: readFileSync(path, "utf8") });
		}
	};
	for (const directory of directories) walk(join(root, directory));
	found.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	return found;
}
