import { expect, it } from "bun:test";
import { LineBuffer } from "./line-buffer.js";

it("emits each LF-terminated line exactly once across every pair of chunk boundaries", () => {
	const input = ' \r\n{"id":1,"text":"가🌲"}\n\nbroken\n{"id":2}\npartial';
	for (let i = 0; i <= input.length; i++) {
		for (let j = i; j <= input.length; j++) {
			const buffer = new LineBuffer();
			const chunks = [input.slice(0, i), input.slice(i, j), input.slice(j)];
			expect(chunks.flatMap((chunk) => buffer.push(chunk))).toEqual(input.split("\n").slice(0, -1));
			expect(buffer.push(" end\n")).toEqual(["partial end"]);
		}
	}
});
