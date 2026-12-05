import { expect, it } from "bun:test";

import { forAll, gen } from "@opencua/test-support";

import {
	type ScreenshotViewport,
	resolveWindowScreenshotSize,
	screenRectToScreenshot,
	screenshotPointToScreen,
} from "./viewport.js";

const dimension = gen.oneOf(
	gen.float(1e-6, 0.5),
	gen.float(0.5, 1e5),
	gen.pick([Number.MIN_VALUE, 1e-9, 0.1, 0.49, 0.4999999, 0.5, 1, 2560, 2561, 1e5]),
);

const input = gen.record({
	x: gen.float(-5000, 5000),
	y: gen.float(-5000, 5000),
	width: dimension,
	height: dimension,
	px: gen.float(-100, 3000),
	py: gen.float(-100, 3000),
});

it.failing(
	"#given any positive finite window size #when building a viewport from resolveWindowScreenshotSize #then screenshotPointToScreen and screenRectToScreenshot never throw (invariant inv-244)",
	() => {
		const run = forAll(
			input,
			(value) => {
				const windowBounds = { x: value.x, y: value.y, width: value.width, height: value.height };
				const size = resolveWindowScreenshotSize({ width: value.width, height: value.height });
				const viewport: ScreenshotViewport = {
					windowBounds,
					screenshotWidth: size.width,
					screenshotHeight: size.height,
				};
				screenshotPointToScreen({ x: value.px, y: value.py }, viewport);
				screenRectToScreenshot(windowBounds, viewport);
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	},
);
