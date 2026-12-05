import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import type { HostName } from "./host-detection.js";
import { detectHost } from "./host-detection.js";

const MARKERS: readonly (readonly [string, HostName])[] = [
	["OMO_NATIVE", "omo"],
	["OMO_CODING_AGENT_DIR", "omo"],
	["SENPI_RUNTIME", "omo"],
	["SENPI_CODING_AGENT_DIR", "omo"],
	["CLAUDECODE", "claude-code"],
	["CODEX_SESSION", "codex"],
	["HERMES_SESSION_ID", "hermes"],
	["HERMES_HOME", "hermes"],
	["OPENCLAW_STATE_DIR", "openclaw"],
];

const VALUES: readonly string[] = ["1", " 1", "1 ", "true", "yes", "0", "", " ", "\t"];

describe("#given host detection and spawn guidance #when properties are checked #then invariants hold", () => {
	it("#given a single marker variable with a value #when detectHost runs without client info #then the marker counts iff trimmed non-empty except CLAUDECODE which must equal exactly 1 (invariant inv-1360)", () => {
		const run = exhaustive<[readonly [string, HostName], string]>([MARKERS, VALUES], (marker, value) => {
			const [key, host] = marker;
			const result = detectHost(undefined, { [key]: value });
			const counts = key === "CLAUDECODE" ? value === "1" : value.trim() !== "";
			if (counts) {
				expect(result.name).toBe(host);
				expect(result.source).toBe("environment");
			} else {
				expect(result.name).toBe("unknown");
				expect(result.source).toBe("none");
			}
		});
		expect(run.cases).toBe(MARKERS.length * VALUES.length);
	});
});
