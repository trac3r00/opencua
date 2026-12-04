import { describe, expect, it } from "bun:test";
import * as core from "./index.js";

describe("#given macos host computer", () => {
	describe("#when instantiated", () => {
		it("#then it reports screenshot, input and clipboard capabilities", () => {
			const computer = new core.MacOSHostComputer();
			expect(computer.capabilities.supportsScreenshot).toBe(true);
			expect(computer.capabilities.supportsInput).toBe(true);
			expect(computer.capabilities.supportsAccessibility).toBe(true);
			expect(computer.capabilities.supportsClipboard).toBe(true);
		});
	});
});

describe("#given the package entry point #when the OCR capability is imported the way consumers import it #then the API is actually reachable", () => {
	it("exports the OCR surface", () => {
		expect(typeof core.recognizeTextInImage).toBe("function");
		expect(typeof core.readImagePixelSize).toBe("function");
	});
});
