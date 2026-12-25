import { describe, expect, it } from "bun:test";
import { parsePasswordFill } from "./password-fill.js";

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
