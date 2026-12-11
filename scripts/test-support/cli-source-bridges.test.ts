import { describe, expect, it } from "bun:test";
import { CLI_SOURCE_BRIDGE_FIX, findCliSourceBridgeProblems } from "./cli-source-bridges.js";

describe("#given CLI source #when Node runs it with type stripping #then no .js bridge stands in for a .ts module", () => {
	it("rejects a bridge and a strip-types command that skips the resolver", () => {
		expect(findCliSourceBridgeProblems(), CLI_SOURCE_BRIDGE_FIX).toEqual([]);
	});
});
