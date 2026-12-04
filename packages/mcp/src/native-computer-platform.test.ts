import { describe, expect, it } from "bun:test";
import { MacOSHostComputer } from "@opencua/core";
import { createNativeComputer } from "./native-policy.js";

describe("#given the host OS #when the native computer is created #then only macOS gets a host computer", () => {
	it.each(["linux", "win32"] as const)("refuses %s as not implemented", (platform) => {
		expect(() => createNativeComputer(platform)).toThrow(
			`Not implemented: OpenCUA has no host computer for ${platform}`,
		);
	});

	it("keeps the macOS host computer on darwin", async () => {
		const computer = createNativeComputer("darwin");
		expect(computer).toBeInstanceOf(MacOSHostComputer);
		await computer.close();
	});
});
