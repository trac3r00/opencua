import { describe, expect, it } from "bun:test";
import { HostInteractionDenied } from "../../computer/host-interaction-policy.js";
import { raiseWindowInApp } from "./accessibility.js";

/** No process runs under this pid, so nothing here can reach an app. */
const NO_SUCH_PID = 0x7ffffff0;

describe("raiseWindowInApp #given background delivery, where the process never opted into attended delivery", () => {
	it("#when a window raise is asked for #then it is refused before any accessibility call: AXRaise would order the window over the person's app", () => {
		expect(() => raiseWindowInApp(NO_SUCH_PID, 1)).toThrow(HostInteractionDenied);
	});
});
