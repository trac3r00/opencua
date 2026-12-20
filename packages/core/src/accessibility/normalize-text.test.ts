import { expect, it } from "bun:test";
import { normalizeText } from "./normalize-text.js";

it("normalizes plain labels and preserves typography and whitespace equivalence across scripts", () => {
	for (const label of [" File 1 ", "FILE   1", "\tFILE\n1", "File\u00a01", "File\u20031", "File 1\r\n"]) {
		expect(normalizeText(label)).toBe("file 1");
	}
	expect(normalizeText("  저장 ‘İ’ — “A”  ")).toBe("저장 'i\u0307' - \"a\"");
	expect(normalizeText(" ~A! Z~ ")).toBe("~a! z~");
	expect(normalizeText(null)).toBe("");
	expect(normalizeText(undefined)).toBe("");
});
