import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import { evaluateAxPixelConsistency } from "./consistency-gate.js";
import type { AxTextNode, OcrObservation } from "./consistency-gate.js";
import type { AXTreeElement } from "./types.js";

const BUTTON = { x: 100, y: 200, width: 80, height: 24 };

function node(text: Partial<Omit<AxTextNode, "frame">>): AxTextNode {
	return { frame: BUTTON, ...text };
}

function ocr(text: string, frame = { x: 112, y: 204, width: 50, height: 16 }, confidence?: number): OcrObservation {
	return confidence === undefined ? { text, frame } : { text, frame, confidence };
}

describe("evaluateAxPixelConsistency", () => {
	it("#given AX and pixels that say the same #when gating #then it is consistent and allowed", () => {
		expect(evaluateAxPixelConsistency(node({ label: "Save" }), [ocr("Save")])).toEqual({
			status: "consistent",
			confidence: 1,
			axLabel: "Save",
			observedText: "Save",
			similarity: 1,
			reason: "text-matches",
			blockRecommended: false,
		});
	});

	it("#given AX that says Save over pixels that say Delete #when gating #then it is a blocked mismatch", () => {
		const verdict = evaluateAxPixelConsistency(node({ label: "Save" }), [ocr("Delete")]);
		expect(verdict.status).toBe("mismatch");
		expect(verdict.reason).toBe("text-differs");
		expect(verdict.blockRecommended).toBe(true);
		expect(verdict.axLabel).toBe("Save");
		expect(verdict.observedText).toBe("Delete");
		expect(verdict.similarity).toBeLessThan(0.45);
		expect(verdict.confidence).toBeGreaterThan(0.55);
	});

	it.each([
		["an OCR misread", "Save", "Sav3"],
		["case and an ellipsis", "Save…", "SAVE"],
		["words OCR ran together", "Save As", "SaveAs"],
		["a longer visible caption", "Send", "Send now"],
		["smart quotes", "Don\u2019t Save", "Don't Save"],
	])("#given %s #when gating #then it is consistent", (_name, label, seen) => {
		const verdict = evaluateAxPixelConsistency(node({ label }), [ocr(seen)]);
		expect(verdict.status).toBe("consistent");
		expect(verdict.blockRecommended).toBe(false);
	});

	it("#given text only in the title #when gating #then the title is the claim", () => {
		const verdict = evaluateAxPixelConsistency(node({ title: "Print", label: null, value: null }), [ocr("Print")]);
		expect(verdict.status).toBe("consistent");
		expect(verdict.axLabel).toBe("Print");
	});

	it("#given a junk label and a real description #when gating #then the description that matches is reported", () => {
		const verdict = evaluateAxPixelConsistency(node({ label: "btn-42", description: "Send message" }), [ocr("Send")]);
		expect(verdict.status).toBe("consistent");
		expect(verdict.axLabel).toBe("Send message");
	});

	it("#given words in scrambled order on one line #when gating #then they are read left to right", () => {
		const words = [
			ocr("As", { x: 140, y: 205, width: 20, height: 14 }),
			ocr("Save", { x: 104, y: 204, width: 30, height: 16 }),
		];
		const verdict = evaluateAxPixelConsistency(node({ label: "Save As" }), words);
		expect(verdict.observedText).toBe("Save As");
		expect(verdict.similarity).toBe(1);
	});

	it("#given a shortcut hint next to the label inside the node #when gating #then the label alone still matches", () => {
		const parts = [
			ocr("Open", { x: 102, y: 204, width: 30, height: 16 }),
			ocr("⌘O", { x: 150, y: 204, width: 20, height: 16 }),
		];
		const verdict = evaluateAxPixelConsistency(node({ label: "Open" }), parts);
		expect(verdict.status).toBe("consistent");
		expect(verdict.observedText).toBe("Open");
	});

	it("#given OCR only outside the node or barely touching it #when gating #then it is unverified", () => {
		const elsewhere = ocr("Delete", { x: 400, y: 200, width: 50, height: 16 });
		const grazing = ocr("Delete", { x: 175, y: 204, width: 60, height: 16 });
		const verdict = evaluateAxPixelConsistency(node({ label: "Save" }), [elsewhere, grazing]);
		expect(verdict).toMatchObject({ status: "unverified", reason: "no-ocr-in-bounds", blockRecommended: false });
	});

	it("#given a node with no usable text #when gating #then it is unverified", () => {
		for (const text of [{}, { label: "  ", value: null }, { label: "…" }]) {
			const verdict = evaluateAxPixelConsistency(node(text), [ocr("Delete")]);
			expect(verdict).toMatchObject({ status: "unverified", reason: "ax-has-no-text", confidence: 0 });
		}
	});

	it("#given a near miss #when gating #then it is unverified, not blocked", () => {
		const verdict = evaluateAxPixelConsistency(node({ label: "Save" }), [ocr("Unsaved")]);
		expect(verdict).toMatchObject({ status: "unverified", reason: "similarity-ambiguous", blockRecommended: false });
		expect(verdict.similarity).toBeGreaterThan(0.45);
		expect(verdict.similarity).toBeLessThan(0.7);
	});

	it("#given unreliable OCR #when the texts differ #then it is unverified instead of blocked", () => {
		const verdict = evaluateAxPixelConsistency(node({ label: "Save" }), [ocr("Delete", undefined, 0.2)]);
		expect(verdict).toMatchObject({ status: "unverified", reason: "ocr-unreliable", blockRecommended: false });
	});

	it("#given less confident OCR #when the texts match #then confidence scales with it", () => {
		const verdict = evaluateAxPixelConsistency(node({ label: "Save" }), [ocr("Save", undefined, 0.6)]);
		expect(verdict.status).toBe("consistent");
		expect(verdict.confidence).toBeCloseTo(0.6, 10);
	});

	it("#given an accessibility tree element #when gating #then it is accepted as the node", () => {
		const element: AXTreeElement = {
			id: 3,
			role: "AXButton",
			label: "Reply",
			value: null,
			frame: BUTTON,
			actions: [],
			children: [],
		};
		expect(evaluateAxPixelConsistency(element, [ocr("Archive")]).status).toBe("mismatch");
	});

	it.each([
		["mismatch at or above match", { matchThreshold: 0.5, mismatchThreshold: 0.5 }],
		["a threshold above 1", { matchThreshold: 1.5 }],
		["a negative overlap", { minOverlap: -0.1 }],
	])("#given %s #when gating #then it throws a RangeError", (_name, options) => {
		expect(() => evaluateAxPixelConsistency(node({ label: "Save" }), [ocr("Save")], options)).toThrow(RangeError);
	});

	it("#given clearly different button words #when one is claimed over the other #then every pair is a blocked mismatch", () => {
		const words = [
			"Save",
			"Delete",
			"Print",
			"Quit",
			"Send",
			"Archive",
			"Reply",
			"Open",
			"Cancel",
			"Close",
			"Copy",
			"Paste",
		];
		const missed = words.flatMap((claimed) =>
			words
				.filter((shown) => shown !== claimed)
				.filter((shown) => !evaluateAxPixelConsistency(node({ label: claimed }), [ocr(shown)]).blockRecommended)
				.map((shown) => `${claimed} over ${shown}`),
		);
		expect(missed).toEqual([]);
	});

	const label: Gen<string> = gen.string({ chars: "abcdefghijklmnopqrstuvwxyzé한 ", min: 1, max: 24 });
	const decorated: Gen<{ label: string; shown: string }> = (random, size) => {
		const text = label(random, size);
		const cased = Array.from(text, (char) => (random.bool() ? char.toUpperCase() : char)).join("");
		return { label: `${text}${random.pick(["", "…", ":", "!"])}`, shown: `${random.pick(["", "“", "("])}${cased}` };
	};

	it("#given any label #when OCR shows it with other case and punctuation #then it is never blocked, and consistent when it has letters", () => {
		forAll(decorated, ({ label: claimed, shown }) => {
			const verdict = evaluateAxPixelConsistency(node({ label: claimed }), [ocr(shown)]);
			expect(verdict.blockRecommended).toBe(false);
			if (claimed.trim() !== "")
				expect(verdict.status === "consistent" || verdict.reason === "ax-has-no-text").toBe(true);
		});
	});

	it("#given any claim and reading #when gating #then scores are in range and only a mismatch blocks", () => {
		const anyCase = gen.tuple(label, label, gen.float(0, 1));
		forAll(anyCase, ([claimed, seen, confidence]) => {
			const verdict = evaluateAxPixelConsistency(node({ label: claimed }), [ocr(seen, undefined, confidence)]);
			expect(verdict.blockRecommended).toBe(verdict.status === "mismatch");
			for (const value of [verdict.confidence, verdict.similarity]) {
				expect(value).toBeGreaterThanOrEqual(0);
				expect(value).toBeLessThanOrEqual(1);
			}
		});
	});
});
