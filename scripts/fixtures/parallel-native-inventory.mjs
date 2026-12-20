// Optional Bun preload for bench-parallel.ts. Enumerate running application metadata
// through NSWorkspace. No application identity leaves this process or enters the fixture.
// From the checkout with core built:
// bun --preload ./scripts/fixtures/parallel-native-inventory.mjs scripts/bench-parallel.ts --runs 30
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const local = (p) => import(pathToFileURL(resolve(p)).href);
assert.equal(process.platform, "darwin");
const { getRunningApplications } = await local("packages/core/dist/platform/macos-ffi/workspace.js");
const { FakeGuardedComputer } = await local("packages/mcp/src/protocol-test-harness.ts");
const list = FakeGuardedComputer.prototype.listApps;
let reads = 0;
FakeGuardedComputer.prototype.listApps = async function () {
	const identities = getRunningApplications();
	assert(identities.length > 0, "NSWorkspace supplied no running applications");
	reads++;
	return list.call(this);
};
process.on("beforeExit", () => {
	assert(reads > 0, "native inventory not exercised");
	process.stderr.write(`NSWorkspace calls=${reads}\n`);
});
