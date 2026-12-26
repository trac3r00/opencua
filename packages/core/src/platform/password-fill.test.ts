import { describe, expect, it } from "bun:test";
import {
	PASSWORD_FILL_BINARY,
	fillSavedPassword,
	helperAppOf,
	parsePasswordFill,
	passwordHelperCommand,
	runPasswordHelper,
} from "./password-fill.js";

describe("#given the password helper's answer #when it is read #then only an explicit success counts as filled", () => {
	it.each([
		['{"filled":true}', { filled: true }],
		['{"filled":false,"reason":"not-approved"}', { filled: false, reason: "not-approved" }],
		['{"filled":"yes"}', { filled: false, reason: "helper-failed" }],
		["", { filled: false, reason: "helper-failed" }],
	])("%s", (output, answer) => {
		expect(parsePasswordFill(output)).toEqual(answer);
	});
});

describe("#given a server that may run in an SSH or terminal-server session #when it needs the password helper", () => {
	const app = "/Users/x/.opencua/app/packages/mcp/dist/opencua-mcp.app";

	it("returns cancellation before checking the host or starting a helper", async () => {
		const signal = AbortSignal.abort();
		const result = { filled: false, reason: "cancelled" };
		expect(parsePasswordFill(await runPasswordHelper(["fill", "42"], app, undefined, signal))).toEqual(result);
		expect(await fillSavedPassword(42, signal)).toEqual(result);
	});

	it("#then the helper is opened as its own instance of the signed app, which runs in the person's login session", () => {
		const { command, args } = passwordHelperCommand(["fill", "42"], app, "/tmp/answer");

		expect(command).toBe("/usr/bin/open");
		expect(args.slice(0, 8)).toEqual(["-n", "-g", "-W", "--stdout", "/tmp/answer", "-a", app, "--args"]);
		expect(args.slice(8)).toEqual([
			"-e",
			expect.stringContaining("spawnSync(binary, args"),
			PASSWORD_FILL_BINARY,
			"fill",
			"42",
		]);
	});

	it("#then the app is the one the server runs in, and a server outside it has none", () => {
		expect(helperAppOf(`${app}/Contents/Resources/node`)).toBe(app);
		expect(helperAppOf(`${app}/Contents/MacOS/../Resources/node`)).toBe(app);
		expect(helperAppOf("/opt/homebrew/bin/node")).toBeUndefined();
	});
});
