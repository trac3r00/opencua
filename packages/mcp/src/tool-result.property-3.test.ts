import { describe, expect, it } from "bun:test";
import type { AppState } from "@opencua/core";
import { exhaustive } from "@opencua/test-support";
import { targetStateResult } from "./tool-result.js";

const base: AppState = {
	app: "Fixture",
	bundleId: "test.fixture",
	pid: 1234,
	frontmost: true,
	axAvailable: true,
	elements: [],
	screenshotBase64: "",
	screenshotWidth: 100,
	screenshotHeight: 100,
	display: { width: 100, height: 100, scaleFactor: 1 },
};

describe("targetStateResult content shape", () => {
	it("#given any screenshot option and state #when targetStateResult builds content #then an image leads exactly when requested and present and isError is never set (invariant inv-1624)", () => {
		const run = exhaustive<[boolean | undefined, string, "image/jpeg" | undefined]>(
			[
				[undefined, false, true],
				["", "AAAA"],
				[undefined, "image/jpeg"],
			],
			(include, data, mime) => {
				const state: AppState = {
					...base,
					screenshotBase64: data,
					...(mime === undefined ? {} : { screenshotMimeType: mime }),
				};
				const options = include === undefined ? {} : { includeScreenshot: include };
				const result = targetStateResult(state, { query: "x" }, options);
				const wantImage = include === true && data.length > 0;
				expect(result.isError).toBeUndefined();
				expect(result.content.length).toBe(wantImage ? 2 : 1);
				const last = result.content[result.content.length - 1];
				expect(last?.type).toBe("text");
				const first = result.content[0];
				if (wantImage) {
					expect(first).toEqual({ type: "image", data, mimeType: mime ?? "image/png" });
				}
				expect(result.content.filter((item) => item.type === "image").length).toBe(wantImage ? 1 : 0);
			},
		);
		expect(run.cases).toBe(12);
	});
});
