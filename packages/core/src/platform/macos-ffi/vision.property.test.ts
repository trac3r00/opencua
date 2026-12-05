import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import {
	type OcrBox,
	type OcrTextObservation,
	type RecognizeBindings,
	clampRecognitionRegion,
	filterByMinimumConfidence,
	recognizeWithBindings,
} from "./vision.js";

const specialDouble: Gen<number> = gen.oneOf(
	gen.pick([
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		0,
		-0,
		0.5,
		-3.7,
		1e308,
		-1e308,
		5,
		2 ** 53,
	]),
	gen.float(-1e4, 1e4),
);

const imageDimension: Gen<number> = gen.oneOf(
	gen.pick([0, 1, 7, 100, 10.5, Number.POSITIVE_INFINITY, Number.NaN]),
	gen.int(0, 10000),
);

function isValidCrop(box: OcrBox, width: number, height: number): boolean {
	return (
		Number.isInteger(box.x) &&
		Number.isInteger(box.y) &&
		Number.isInteger(box.width) &&
		Number.isInteger(box.height) &&
		box.x >= 0 &&
		box.y >= 0 &&
		box.width >= 1 &&
		box.height >= 1 &&
		box.x + box.width <= width &&
		box.y + box.height <= height
	);
}

describe("#given clampRecognitionRegion #when regions are clamped #then crops are whole pixels inside the image", () => {
	it.failing(
		"#given any region and image size #when clamped #then the result is undefined or a finite integer box inside the image (invariant inv-790)",
		() => {
			const run = forAll(
				gen.tuple(specialDouble, specialDouble, specialDouble, specialDouble, imageDimension, imageDimension),
				([x, y, width, height, imageWidth, imageHeight]) => {
					const result = clampRecognitionRegion({ x, y, width, height }, imageWidth, imageHeight);
					if (result === undefined) return true;
					return isValidCrop(result, imageWidth, imageHeight);
				},
				{ cases: 400 },
			);
			expect(run.cases).toBe(400);
		},
	);

	it.failing(
		"#given a region with zero or negative width or height #when clamped #then no crop is returned (invariant inv-792)",
		() => {
			const run = forAll(
				gen.tuple(
					gen.int(1, 500),
					gen.int(1, 500),
					gen.float(0, 1),
					gen.float(0, 1),
					gen.float(-10, 0),
					gen.float(-10, 0),
				),
				([imageWidth, imageHeight, fx, fy, width, height]) => {
					const region = { x: fx * imageWidth, y: fy * imageHeight, width, height };
					return clampRecognitionRegion(region, imageWidth, imageHeight) === undefined;
				},
				{ cases: 300 },
			);
			expect(run.cases).toBe(300);
		},
	);

	it("#given a clamped region #when clamped again or when it covers the image #then the crop is stable and covers the whole image (invariant inv-791)", () => {
		const coordinate: Gen<number> = gen.oneOf(
			gen.pick([0, -0.5, 0.5, -1e6, 1e6, 2 ** 53, -(2 ** 53), 123.75]),
			gen.float(-1e6, 1e6),
		);
		const dimension: Gen<number> = gen.oneOf(gen.pick([0, 1, 10000]), gen.int(0, 10000));
		const run = forAll(
			gen.tuple(
				coordinate,
				coordinate,
				coordinate,
				coordinate,
				dimension,
				dimension,
				gen.float(0, 1e6),
				gen.float(0, 1e6),
				gen.float(0, 1e6),
				gen.float(0, 1e6),
			),
			([x, y, width, height, imageWidth, imageHeight, padLeft, padTop, padRight, padBottom]) => {
				const result = clampRecognitionRegion({ x, y, width, height }, imageWidth, imageHeight);
				if (result !== undefined) {
					expect(clampRecognitionRegion(result, imageWidth, imageHeight)).toEqual(result);
				}
				if (imageWidth >= 1 && imageHeight >= 1) {
					const covering = {
						x: -padLeft,
						y: -padTop,
						width: imageWidth + padLeft + padRight,
						height: imageHeight + padTop + padBottom,
					};
					expect(clampRecognitionRegion(covering, imageWidth, imageHeight)).toEqual({
						x: 0,
						y: 0,
						width: imageWidth,
						height: imageHeight,
					});
				}
			},
			{ cases: 400 },
		);
		expect(run.cases).toBe(400);
	});
});

const confidencePool = [0, 0.3, Math.fround(0.3), 0.5, 0.7, Math.fround(0.7), 1, Number.NaN];

function observation(index: number, confidence: number): OcrTextObservation {
	return { text: `line${index}`, confidence, box: { x: 0, y: 0, width: 1, height: 1 } };
}

function isSubsequence(part: readonly OcrTextObservation[], whole: readonly OcrTextObservation[]): boolean {
	let at = 0;
	for (const item of whole) {
		if (at < part.length && part[at] === item) at += 1;
	}
	return at === part.length;
}

describe("#given filterByMinimumConfidence #when observations are filtered #then the threshold is applied exactly", () => {
	it("#given observations and thresholds #when filtered #then the result is the ordered, idempotent, monotonic set of passing observations (invariant inv-794)", () => {
		const run = forAll(
			gen.tuple(
				gen.array(gen.pick(confidencePool), { max: 12 }),
				gen.oneOf<number | undefined>(
					gen.pick<number | undefined>([undefined, ...confidencePool]),
					gen.float(0, 1),
				),
				gen.oneOf(gen.pick(confidencePool), gen.float(0, 1)),
			),
			([confidences, threshold, other]) => {
				const observations = confidences.map((confidence, index) => observation(index, confidence));
				const out = filterByMinimumConfidence(observations, threshold);
				if (threshold === undefined) {
					expect(out.length).toBe(observations.length);
					expect(out.every((item, index) => item === observations[index])).toBe(true);
					return;
				}
				expect(isSubsequence(out, observations)).toBe(true);
				expect(out.every((item) => item.confidence >= threshold)).toBe(true);
				let passing = 0;
				for (const item of observations) if (item.confidence >= threshold) passing += 1;
				expect(out.length).toBe(passing);
				const again = filterByMinimumConfidence(out, threshold);
				expect(again.length).toBe(out.length);
				expect(again.every((item, index) => item === out[index])).toBe(true);
				if (!Number.isNaN(threshold) && !Number.isNaN(other)) {
					const low = filterByMinimumConfidence(observations, Math.min(threshold, other));
					const high = filterByMinimumConfidence(observations, Math.max(threshold, other));
					expect(high.every((item) => low.includes(item))).toBe(true);
				}
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});
});

type Failure =
	| "none"
	| "performFalse"
	| "requestsNull"
	| "initTextRequestThrows"
	| "setLevelThrows"
	| "addObjectThrows"
	| "resultsThrows";

describe("#given recognizeWithBindings over fake bindings #when a step fails #then every Objective-C object is released once", () => {
	it.failing(
		"#given an injected failure at each call site #when recognition runs #then handler request and requests array are released exactly once (invariant inv-795)",
		() => {
			const failures: readonly Failure[] = [
				"none",
				"performFalse",
				"requestsNull",
				"initTextRequestThrows",
				"setLevelThrows",
				"addObjectThrows",
				"resultsThrows",
			];
			const languageSets: readonly (readonly string[] | undefined)[] = [undefined, [], ["en-US", "fr-FR"]];
			const run = exhaustive<[Failure, readonly string[] | undefined]>(
				[failures, languageSets],
				(failure, languages) => {
					const releases = new Map<object, number>();
					let handler: object | undefined;
					let request: object | undefined;
					let requestsArray: object | undefined;
					const pointer = (kind: string): object => ({ kind });
					const fail = (): never => {
						throw new Error(`injected ${failure}`);
					};
					const bound: RecognizeBindings = {
						selector: (name) => ({ selector: name }),
						imageRequestHandlerClass: pointer("handlerClass"),
						recognizeTextRequestClass: pointer("requestClass"),
						mutableArrayClass: pointer("arrayClass"),
						stringClass: pointer("stringClass"),
						alloc: () => pointer("alloc"),
						initTextRequest: () => {
							if (failure === "initTextRequestThrows") fail();
							request = pointer("request");
							return request;
						},
						initHandlerWithImage: () => {
							handler = pointer("handler");
							return handler;
						},
						setRecognitionLevel: () => {
							if (failure === "setLevelThrows") fail();
						},
						setUsesLanguageCorrection: () => undefined,
						setRecognitionLanguages: () => undefined,
						arrayWithCapacity: (_receiver, _selector, capacity) => {
							if (capacity !== 1) return pointer("languages");
							if (failure === "requestsNull") return null;
							requestsArray = pointer("requests");
							return requestsArray;
						},
						addObject: (receiver) => {
							if (failure === "addObjectThrows" && receiver === requestsArray) fail();
						},
						stringWithUtf8: () => pointer("string"),
						performRequests: () => failure !== "performFalse",
						release: (receiver) => {
							releases.set(receiver, (releases.get(receiver) ?? 0) + 1);
						},
						results: () => {
							if (failure === "resultsThrows") fail();
							return null;
						},
						count: () => 0,
						objectAtIndex: () => null,
						boundingBox: () => ({ x: 0, y: 0, width: 0, height: 0 }),
						topCandidates: () => null,
						string: () => null,
						utf8String: () => "",
						confidence: () => 0,
					};
					try {
						recognizeWithBindings(bound, pointer("image"), languages === undefined ? {} : { languages }, 10, 10);
					} catch {
						// failures are injected on purpose
					}
					for (const created of [handler, request, requestsArray]) {
						if (created !== undefined) expect(releases.get(created) ?? 0).toBe(1);
					}
					for (const times of releases.values()) expect(times).toBe(1);
				},
			);
			expect(run.cases).toBe(21);
		},
	);
});
