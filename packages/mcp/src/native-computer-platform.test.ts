import { describe, expect, it } from "bun:test";
import { MacOSHostComputer } from "@opencua/core";
import { WindowsHostComputer } from "@opencua/core/windows";
import { createNativeComputer } from "./native-policy.js";

describe("#given the host OS #when the native computer is created #then macOS and Windows get native host computers", () => {
	it("refuses unsupported platforms as not implemented", () => {
		expect(() => createNativeComputer("linux")).toThrow("Not implemented: OpenCUA has no host computer for linux");
	});

	it("returns WindowsHostComputer on win32", async () => {
		const computer = createNativeComputer("win32");
		expect(computer).toBeInstanceOf(WindowsHostComputer);
		await computer.close();
	});

	it("keeps the macOS host computer on darwin", async () => {
		const computer = createNativeComputer("darwin");
		expect(computer).toBeInstanceOf(MacOSHostComputer);
		await computer.close();
	});
});
