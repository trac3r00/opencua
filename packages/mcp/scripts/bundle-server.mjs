#!/usr/bin/env node
// Packs the compiled server (dist/mcp-server.js with this package's modules, the MCP SDK and zod) into
// dist/mcp-server.bundle.js, which server.js loads instead: reading one file instead of about 400 answers a new
// session's first call about 70 ms sooner. @opencua/core stays its own modules, because it finds its native helpers
// and workers next to its compiled files. Bundling needs Bun; without it the old bundle is removed and server.js loads
// the compiled modules, which behave the same.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDirectory = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = join(packageDirectory, "dist", "mcp-server.bundle.js");

// A bundle left from an earlier build would otherwise outlive a failed or skipped one.
rmSync(bundle, { force: true });
const result = spawnSync(
	"bun",
	[
		"build",
		"dist/mcp-server.js",
		"--target=node",
		"--format=esm",
		`--outfile=${bundle}`,
		...["koffi", "get-windows", "@opencua/core", "@opencua/core/*"].flatMap((name) => ["--external", name]),
	],
	{ cwd: packageDirectory, stdio: "inherit" },
);
if (result.error !== undefined && "code" in result.error && result.error.code === "ENOENT") {
	process.stdout.write(
		"bundle-server: Bun is not installed, so the server loads its compiled modules (about 70 ms slower to start)\n",
	);
	process.exit(0);
}
if (result.status !== 0) {
	rmSync(bundle, { force: true });
	process.stderr.write("bundle-server: bun build failed; the server loads its compiled modules\n");
	process.exit(result.status ?? 1);
}
