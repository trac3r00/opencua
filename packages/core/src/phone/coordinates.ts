/**
 * Coordinate space conversions and orientation-aware transforms for iPhone and iPad.
 *
 * Adapted from minpeter/agent-iphone v0.2.0 (MIT License):
 * - agent-iphone-vision/src/coordinates.rs
 */

import {
	type PhoneCoordinateSpace,
	type PhoneOrientation,
	type PhonePoint,
	type PhoneRect,
	type PhoneUiElement,
	orientationRotationDegrees,
} from "./types.js";

export const PHONE_HID_MAX = 65_535;

export interface PhoneScreenGeometry {
	readonly widthPx: number;
	readonly heightPx: number;
	readonly scaleFactor: number;
	readonly orientation?: PhoneOrientation;
}

export function parseCoordinateSpace(raw: string | undefined): PhoneCoordinateSpace {
	if (raw === undefined) return "pixel";
	switch (raw.trim().toLowerCase()) {
		case "pixel":
		case "px":
			return "pixel";
		case "point":
		case "pt":
			return "point";
		case "normalized":
		case "norm":
			return "normalized";
		case "hid":
			return "hid";
		default:
			throw new RangeError(`Unsupported coordinate space "${raw}"; expected pixel, point, normalized, or hid`);
	}
}

export function clampUnit(value: number): number {
	if (!Number.isFinite(value)) {
		throw new RangeError(`Coordinate must be a finite number, got ${String(value)}`);
	}
	return Math.max(0, Math.min(1, value));
}

export function clampHid(value: number): number {
	if (!Number.isFinite(value)) {
		throw new RangeError(`HID coordinate must be a finite number, got ${String(value)}`);
	}
	return Math.max(0, Math.min(PHONE_HID_MAX, Math.round(value)));
}

/**
 * Rotate normalized display coordinates `(nx, ny)` into hardware portrait sensor space
 * before encoding into 16-bit CoreDevice HID coordinates.
 * Essential for iPad landscape mode and rotated iPhone apps.
 */
export function rotateNormalizedForHid(nx: number, ny: number, orientation: PhoneOrientation = "portrait"): PhonePoint {
	const u = clampUnit(nx);
	const v = clampUnit(ny);
	switch (orientationRotationDegrees(orientation)) {
		case 0:
			return { x: u, y: v };
		case 90:
			return { x: 1 - v, y: u };
		case 180:
			return { x: 1 - u, y: 1 - v };
		case 270:
			return { x: v, y: 1 - u };
	}
}

export function unrotateNormalizedFromHid(
	hxNorm: number,
	hyNorm: number,
	orientation: PhoneOrientation = "portrait",
): PhonePoint {
	const u = clampUnit(hxNorm);
	const v = clampUnit(hyNorm);
	switch (orientationRotationDegrees(orientation)) {
		case 0:
			return { x: u, y: v };
		case 90:
			return { x: v, y: 1 - u };
		case 180:
			return { x: 1 - u, y: 1 - v };
		case 270:
			return { x: 1 - v, y: u };
	}
}

function validateGeometry(geometry: PhoneScreenGeometry): {
	readonly widthPx: number;
	readonly heightPx: number;
	readonly scaleFactor: number;
	readonly orientation: PhoneOrientation;
} {
	if (!Number.isFinite(geometry.widthPx) || geometry.widthPx <= 0) {
		throw new RangeError(`Screen widthPx must be positive, got ${String(geometry.widthPx)}`);
	}
	if (!Number.isFinite(geometry.heightPx) || geometry.heightPx <= 0) {
		throw new RangeError(`Screen heightPx must be positive, got ${String(geometry.heightPx)}`);
	}
	const scaleFactor = Number.isFinite(geometry.scaleFactor) && geometry.scaleFactor > 0 ? geometry.scaleFactor : 1;
	return {
		widthPx: geometry.widthPx,
		heightPx: geometry.heightPx,
		scaleFactor,
		orientation: geometry.orientation ?? "portrait",
	};
}

export function toPixelPoint(
	x: number,
	y: number,
	space: PhoneCoordinateSpace,
	geometry: PhoneScreenGeometry,
): PhonePoint {
	if (!Number.isFinite(x) || !Number.isFinite(y)) {
		throw new RangeError(`Coordinates must be finite numbers, got (${String(x)}, ${String(y)})`);
	}
	const { widthPx, heightPx, scaleFactor, orientation } = validateGeometry(geometry);
	switch (space) {
		case "pixel":
			return {
				x: Math.max(0, Math.min(widthPx, x)),
				y: Math.max(0, Math.min(heightPx, y)),
			};
		case "point":
			return {
				x: Math.max(0, Math.min(widthPx, x * scaleFactor)),
				y: Math.max(0, Math.min(heightPx, y * scaleFactor)),
			};
		case "normalized":
			return {
				x: clampUnit(x) * widthPx,
				y: clampUnit(y) * heightPx,
			};
		case "hid": {
			const unrotated = unrotateNormalizedFromHid(x / PHONE_HID_MAX, y / PHONE_HID_MAX, orientation);
			return {
				x: unrotated.x * widthPx,
				y: unrotated.y * heightPx,
			};
		}
	}
}

export function toHidPoint(
	x: number,
	y: number,
	space: PhoneCoordinateSpace,
	geometry: PhoneScreenGeometry,
): { readonly x: number; readonly y: number } {
	if (space === "hid") {
		return { x: clampHid(x), y: clampHid(y) };
	}
	const { widthPx, heightPx, orientation } = validateGeometry(geometry);
	const px = toPixelPoint(x, y, space, geometry);
	const rotated = rotateNormalizedForHid(px.x / widthPx, px.y / heightPx, orientation);
	return {
		x: clampHid(rotated.x * PHONE_HID_MAX),
		y: clampHid(rotated.y * PHONE_HID_MAX),
	};
}

export function pixelToPoint(pointPx: PhonePoint, scaleFactor: number): PhonePoint {
	const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
	return { x: pointPx.x / scale, y: pointPx.y / scale };
}

export function rectPtToPx(rect: PhoneRect, scaleFactor: number): PhoneRect {
	const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
	return {
		x: Math.round(rect.x * scale),
		y: Math.round(rect.y * scale),
		width: Math.round(rect.width * scale),
		height: Math.round(rect.height * scale),
	};
}

export function formatSomRef(index1Based: number): { readonly ref: string; readonly badge: string } {
	const n = Math.max(1, Math.trunc(index1Based));
	return {
		ref: `@e${String(n)}`,
		badge: String(n).padStart(4, "0"),
	};
}

export function parseSomRef(raw: string): number | undefined {
	const trimmed = raw.trim();
	const eMatch = /^@?e(\d+)$/i.exec(trimmed);
	if (eMatch !== null) {
		const id = Number.parseInt(eMatch[1] ?? "", 10);
		return id >= 1 ? id : undefined;
	}
	const badgeMatch = /^0*(\d{1,4})$/.exec(trimmed);
	if (badgeMatch !== null && trimmed.length === 4 && trimmed.startsWith("0")) {
		const id = Number.parseInt(badgeMatch[1] ?? "", 10);
		return id >= 1 ? id : undefined;
	}
	return undefined;
}

export function resolveSomElement(elements: readonly PhoneUiElement[], target: string): PhoneUiElement | undefined {
	const id = parseSomRef(target);
	if (id === undefined) return undefined;
	return elements.find((el) => el.id === id);
}
