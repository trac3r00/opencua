import { describe, expect, it } from "bun:test";
import { join } from "node:path";

const NATIVE_PACKAGES = ["koffi", "get-windows", "node-mac-permissions"];

/**
 * Imports `entry` in a fresh Bun process whose native packages are stubs that record being loaded, so the probe never
 * evaluates a native addon and the result says which ones the entry's import graph reaches.
 */
async function nativePackagesLoadedBy(entry: string): Promise<{ readonly loaded: string[]; readonly error?: string }> {
	const probe = `
const loaded = [];
Bun.plugin({
	name: "native-probe",
	setup(build) {
		for (const name of ${JSON.stringify(NATIVE_PACKAGES)}) {
			build.module(name, () => {
				loaded.push(name);
				return { exports: {}, loader: "object" };
			});
		}
	},
});
let error;
try {
	await import(${JSON.stringify(entry)});
} catch (caught) {
	error = String(caught);
}
console.log(JSON.stringify({ loaded, error }));
`;
	const child = Bun.spawn([process.execPath, "-e", probe], {
		cwd: import.meta.dir,
		env: { ...process.env, OPENCUA_CURSOR: "off" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(`import probe for ${entry} exited ${exitCode}: ${stderr}`);
	}
	return JSON.parse(stdout);
}

describe("portable entry points #given native packages are stubbed #when the entry is imported", () => {
	it("#then the SDK, phone exports included, loads no native package", async () => {
		expect(await nativePackagesLoadedBy(join(import.meta.dir, "index.ts"))).toEqual({ loaded: [] });
	});

	it("#then the MCP phone tools load no native package", async () => {
		expect(await nativePackagesLoadedBy(join(import.meta.dir, "../../mcp/src/phone-tools.ts"))).toEqual({
			loaded: [],
		});
	});
});
