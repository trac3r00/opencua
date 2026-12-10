import type { Rect } from "../types/index.js";
import { normalizeText } from "./normalize-text.js";

/**
 * The text an accessibility node claims, from any of its sources. An `AXTreeElement` fits as is; a node read with
 * its title and description adds those.
 */
export interface AxTextNode {
	readonly title?: string | null | undefined;
	readonly label?: string | null | undefined;
	readonly value?: string | null | undefined;
	readonly description?: string | null | undefined;
	/** Same space as the OCR frames. */
	readonly frame: Rect;
}

export interface OcrObservation {
	readonly text: string;
	readonly frame: Rect;
	/** Recogniser confidence in [0, 1]; 1 when absent. */
	readonly confidence?: number;
}

export type ConsistencyStatus = "consistent" | "mismatch" | "unverified";

export type ConsistencyReason =
	| "text-matches"
	| "text-differs"
	| "similarity-ambiguous"
	| "ax-has-no-text"
	| "no-ocr-in-bounds"
	| "ocr-unreliable";

export interface ConsistencyVerdict {
	readonly status: ConsistencyStatus;
	/** Confidence in `status`, in [0, 1]; 0 when unverified. */
	readonly confidence: number;
	/** The AX text that best matched what the pixels show (the node's first text when none matched). */
	readonly axLabel: string;
	/** The OCR text inside the node's bounds that the AX text was judged against. */
	readonly observedText: string;
	/** Best similarity of the AX text to the OCR text, in [0, 1]. */
	readonly similarity: number;
	readonly reason: ConsistencyReason;
	/** The AX node says something the pixels contradict (stale or hijacked): do not act on it. */
	readonly blockRecommended: boolean;
}

export interface ConsistencyOptions {
	/** Similarity at or above this is consistent. Default 0.7. */
	readonly matchThreshold?: number;
	/** Similarity at or below this is a mismatch. Default 0.45: two short different words ("Print", "Quit") reach 0.4. */
	readonly mismatchThreshold?: number;
	/** An observation counts when this fraction of its area is inside the node's padded frame. Default 0.5. */
	readonly minOverlap?: number;
	/** Points added around the node's frame, for OCR boxes drawn wider than the control. Default 4. */
	readonly framePadding?: number;
	/** Below this mean OCR confidence a would-be mismatch is only unverified. Default 0.5. */
	readonly minOcrConfidence?: number;
}

/** Letters and digits only, in lower case, words split by single spaces ("Save…" and "save" compare equal). */
function comparable(text: string): string {
	return normalizeText(text)
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

function bigramDice(a: string, b: string): number {
	if (a.length < 2 || b.length < 2) return 0;
	const counts = new Map<string, number>();
	for (let i = 0; i < a.length - 1; i++) {
		const gram = a.slice(i, i + 2);
		counts.set(gram, (counts.get(gram) ?? 0) + 1);
	}
	let shared = 0;
	for (let i = 0; i < b.length - 1; i++) {
		const gram = b.slice(i, i + 2);
		const left = counts.get(gram) ?? 0;
		if (left === 0) continue;
		counts.set(gram, left - 1);
		shared++;
	}
	return (2 * shared) / (a.length - 1 + b.length - 1);
}

// Long values (a document's text) only need their start compared; this bounds the O(n * m) edit distance.
const EDIT_LIMIT = 128;

function editSimilarity(a: string, b: string): number {
	const [s, t] = [a.slice(0, EDIT_LIMIT), b.slice(0, EDIT_LIMIT)];
	if (s.length === 0 || t.length === 0) return 0;
	let previous = Array.from({ length: t.length + 1 }, (_, j) => j);
	for (let i = 1; i <= s.length; i++) {
		const current = [i];
		for (let j = 1; j <= t.length; j++) {
			const substitution = (previous[j - 1] ?? 0) + (s[i - 1] === t[j - 1] ? 0 : 1);
			current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
		}
		previous = current;
	}
	return 1 - (previous[t.length] ?? 0) / Math.max(s.length, t.length);
}

/** Token Jaccard, character-bigram Dice, word- and character-level containment, and edit similarity; the best wins. */
function similarity(a: string, b: string): number {
	const [compactA, compactB] = [a.replaceAll(" ", ""), b.replaceAll(" ", "")];
	if (compactA === compactB) return 1;
	const [tokensA, tokensB] = [new Set(a.split(" ")), new Set(b.split(" "))];
	const shared = [...tokensA].filter((token) => tokensB.has(token)).length;
	const jaccard = shared / (tokensA.size + tokensB.size - shared);
	const [shorter, longer] = compactA.length <= compactB.length ? [compactA, compactB] : [compactB, compactA];
	const wordContained = shared === Math.min(tokensA.size, tokensB.size) && shorter.length >= 2 ? 0.9 : 0;
	const charContained =
		shorter.length >= 3 && longer.includes(shorter) ? 0.4 + (0.5 * shorter.length) / longer.length : 0;
	return Math.max(
		jaccard,
		wordContained,
		charContained,
		bigramDice(compactA, compactB),
		editSimilarity(compactA, compactB),
	);
}

function overlapsNode(observation: Rect, node: Rect, minOverlap: number): boolean {
	const width = Math.min(observation.x + observation.width, node.x + node.width) - Math.max(observation.x, node.x);
	const height = Math.min(observation.y + observation.height, node.y + node.height) - Math.max(observation.y, node.y);
	const area = observation.width * observation.height;
	if (area <= 0) {
		const [cx, cy] = [observation.x + observation.width / 2, observation.y + observation.height / 2];
		return cx >= node.x && cx <= node.x + node.width && cy >= node.y && cy <= node.y + node.height;
	}
	return width > 0 && height > 0 && (width * height) / area >= minOverlap;
}

/** Lines top to bottom, words on one line left to right. */
function readingOrder(a: OcrObservation, b: OcrObservation): number {
	const [centreA, centreB] = [a.frame.y + a.frame.height / 2, b.frame.y + b.frame.height / 2];
	const sameLine = Math.abs(centreA - centreB) < Math.min(a.frame.height, b.frame.height) / 2;
	return sameLine ? a.frame.x - b.frame.x : centreA - centreB;
}

function assertUnit(name: string, value: number): void {
	if (!(value >= 0 && value <= 1)) throw new RangeError(`${name} must be in [0, 1], got ${value}`);
}

/**
 * Source-aware pixel-versus-AX gate: does the text the accessibility node claims match what OCR reads inside its
 * bounds? A node that says "Save" over pixels that say "Delete" is a mismatch, and acting on it is blocked.
 */
export function evaluateAxPixelConsistency(
	axNode: AxTextNode,
	ocrObservations: readonly OcrObservation[],
	options: ConsistencyOptions = {},
): ConsistencyVerdict {
	const matchThreshold = options.matchThreshold ?? 0.7;
	const mismatchThreshold = options.mismatchThreshold ?? 0.45;
	const minOverlap = options.minOverlap ?? 0.5;
	const minOcrConfidence = options.minOcrConfidence ?? 0.5;
	const padding = options.framePadding ?? 4;
	for (const [name, value] of Object.entries({ matchThreshold, mismatchThreshold, minOverlap, minOcrConfidence })) {
		assertUnit(name, value);
	}
	if (mismatchThreshold >= matchThreshold) {
		throw new RangeError(`mismatchThreshold ${mismatchThreshold} must be below matchThreshold ${matchThreshold}`);
	}
	const claims = [axNode.title, axNode.label, axNode.value, axNode.description]
		.map((text) => (text ?? "").trim())
		.filter((text) => comparable(text) !== "");
	const unverified = (reason: ConsistencyReason, observedText: string, best = 0): ConsistencyVerdict => ({
		status: "unverified",
		confidence: 0,
		axLabel: claims[0] ?? "",
		observedText,
		similarity: best,
		reason,
		blockRecommended: false,
	});
	if (claims.length === 0) return unverified("ax-has-no-text", "");
	const frame = axNode.frame;
	const padded = {
		x: frame.x - padding,
		y: frame.y - padding,
		width: frame.width + 2 * padding,
		height: frame.height + 2 * padding,
	};
	const inside = ocrObservations
		.filter(
			(observation) => comparable(observation.text) !== "" && overlapsNode(observation.frame, padded, minOverlap),
		)
		.sort(readingOrder);
	if (inside.length === 0) return unverified("no-ocr-in-bounds", "");
	const joined = inside.map((observation) => observation.text.trim()).join(" ");
	const readings = inside.length === 1 ? [joined] : [joined, ...inside.map((observation) => observation.text.trim())];
	let best = { score: -1, claim: claims[0] ?? "", reading: joined };
	for (const claim of claims) {
		for (const reading of readings) {
			const score = similarity(comparable(claim), comparable(reading));
			if (score > best.score) best = { score, claim, reading };
		}
	}
	const ocrConfidence =
		inside.reduce((sum, observation) => sum + Math.min(1, Math.max(0, observation.confidence ?? 1)), 0) /
		inside.length;
	const verdict = { axLabel: best.claim, observedText: best.reading, similarity: best.score };
	if (best.score >= matchThreshold) {
		const confidence = best.score * ocrConfidence;
		return { ...verdict, status: "consistent", confidence, reason: "text-matches", blockRecommended: false };
	}
	if (best.score > mismatchThreshold) return unverified("similarity-ambiguous", best.reading, best.score);
	if (ocrConfidence < minOcrConfidence) return unverified("ocr-unreliable", best.reading, best.score);
	const confidence = (1 - best.score) * ocrConfidence;
	return { ...verdict, status: "mismatch", confidence, reason: "text-differs", blockRecommended: true };
}
