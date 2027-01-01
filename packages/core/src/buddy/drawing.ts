import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { buddyDir } from "./assistant.js";

export interface DrawPoint {
	readonly x: number;
	readonly y: number;
}

export type BuddyDrawingKind = "stroke" | "highlight" | "box" | "circle" | "arrow" | "sticky";

export interface BuddyDrawingItem {
	readonly id: string;
	readonly kind: BuddyDrawingKind;
	readonly color: string;
	readonly lineWidth: number;
	readonly opacity: number;
	readonly points: readonly DrawPoint[];
	readonly text?: string;
	readonly pinned?: boolean;
	readonly createdAt: string;
}

const DRAWINGS_FILE = "drawings.json";
const DRAW_TRIGGER_FILE = "draw-trigger.json";
const VALID_HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function buddyDrawingsPath(stateDir: string): string {
	return join(buddyDir(stateDir), DRAWINGS_FILE);
}

export function buddyDrawTriggerPath(stateDir: string): string {
	return join(buddyDir(stateDir), DRAW_TRIGGER_FILE);
}

function normalizeColor(raw: string | undefined, kind: BuddyDrawingKind): string {
	if (raw === undefined || raw.trim().length === 0) {
		if (kind === "highlight") return "#ffd60a";
		if (kind === "sticky") return "#fff3a0";
		return "#ff3b30";
	}
	const trimmed = raw.trim();
	if (!VALID_HEX_COLOR.test(trimmed)) {
		throw new Error(`invalid color "${raw}"; expected hex like #ff3b30`);
	}
	return trimmed.toLowerCase();
}

function validatePoints(kind: BuddyDrawingKind, points: readonly DrawPoint[]): readonly DrawPoint[] {
	const minPoints = kind === "sticky" ? 1 : 2;
	if (points.length < minPoints) {
		throw new Error(`drawing kind "${kind}" requires at least ${minPoints} point(s)`);
	}
	for (const pt of points) {
		if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
			throw new Error("drawing coordinates must be finite numbers");
		}
	}
	return points.map((pt) => ({ x: pt.x, y: pt.y }));
}

export function listBuddyDrawings(stateDir: string): readonly BuddyDrawingItem[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddyDrawingsPath(stateDir), "utf8"));
		return Array.isArray(parsed) ? (parsed as BuddyDrawingItem[]) : [];
	} catch {
		return [];
	}
}

function writeBuddyDrawings(stateDir: string, items: readonly BuddyDrawingItem[]): void {
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	writeFileAtomic(buddyDrawingsPath(stateDir), `${JSON.stringify(items, null, "\t")}\n`);
}

export function addBuddyDrawing(
	stateDir: string,
	input: {
		readonly kind: BuddyDrawingKind;
		readonly points: readonly DrawPoint[];
		readonly color?: string;
		readonly lineWidth?: number;
		readonly opacity?: number;
		readonly text?: string;
		readonly pinned?: boolean;
		readonly now?: () => Date;
	},
): BuddyDrawingItem {
	const points = validatePoints(input.kind, input.points);
	if (input.kind === "sticky" && (input.text === undefined || input.text.trim().length === 0)) {
		throw new Error("sticky note requires non-empty text");
	}
	const item: BuddyDrawingItem = {
		id: `drw_${randomUUID().slice(0, 8)}`,
		kind: input.kind,
		color: normalizeColor(input.color, input.kind),
		lineWidth: Math.max(1, Math.min(48, input.lineWidth ?? (input.kind === "highlight" ? 14 : 3))),
		opacity: Math.max(0.1, Math.min(1, input.opacity ?? (input.kind === "highlight" ? 0.35 : 1))),
		points,
		...(input.text !== undefined && input.text.trim().length > 0 ? { text: input.text.trim() } : {}),
		...(input.pinned === true ? { pinned: true } : {}),
		createdAt: (input.now?.() ?? new Date()).toISOString(),
	};
	const items = [...listBuddyDrawings(stateDir), item];
	writeBuddyDrawings(stateDir, items);
	return item;
}

export function removeBuddyDrawing(stateDir: string, id: string): boolean {
	const items = listBuddyDrawings(stateDir);
	const filtered = items.filter((item) => item.id !== id);
	if (filtered.length === items.length) return false;
	writeBuddyDrawings(stateDir, filtered);
	return true;
}

export function clearBuddyDrawings(stateDir: string): number {
	const count = listBuddyDrawings(stateDir).length;
	writeBuddyDrawings(stateDir, []);
	return count;
}

function escapeXml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderBuddyDrawingsSvg(items: readonly BuddyDrawingItem[], width = 1280, height = 720): string {
	const shapes: string[] = [];
	for (const item of items) {
		const p0 = item.points[0];
		const p1 = item.points[1];
		if (p0 === undefined) continue;
		if ((item.kind === "stroke" || item.kind === "highlight") && item.points.length >= 2) {
			const coords = item.points.map((p) => `${p.x},${p.y}`).join(" ");
			shapes.push(
				`<polyline fill="none" stroke="${item.color}" stroke-width="${item.lineWidth}" stroke-linecap="round" stroke-linejoin="round" opacity="${item.opacity}" points="${coords}"/>`,
			);
		} else if (item.kind === "box" && p1 !== undefined) {
			const x = Math.min(p0.x, p1.x);
			const y = Math.min(p0.y, p1.y);
			const w = Math.abs(p1.x - p0.x);
			const h = Math.abs(p1.y - p0.y);
			shapes.push(
				`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="none" stroke="${item.color}" stroke-width="${item.lineWidth}" opacity="${item.opacity}"/>`,
			);
		} else if (item.kind === "circle" && p1 !== undefined) {
			const cx = (p0.x + p1.x) / 2;
			const cy = (p0.y + p1.y) / 2;
			const rx = Math.abs(p1.x - p0.x) / 2;
			const ry = Math.abs(p1.y - p0.y) / 2;
			shapes.push(
				`<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="none" stroke="${item.color}" stroke-width="${item.lineWidth}" opacity="${item.opacity}"/>`,
			);
		} else if (item.kind === "arrow" && p1 !== undefined) {
			shapes.push(
				`<line x1="${p0.x}" y1="${p0.y}" x2="${p1.x}" y2="${p1.y}" stroke="${item.color}" stroke-width="${item.lineWidth}" stroke-linecap="round" opacity="${item.opacity}"/>`,
			);
		} else if (item.kind === "sticky") {
			const noteText = escapeXml(item.text ?? "");
			shapes.push(
				`<g opacity="${item.opacity}"><rect x="${p0.x}" y="${p0.y}" width="220" height="96" rx="10" fill="${item.color}" stroke="#d4b106" stroke-width="1.5"/><text x="${p0.x + 12}" y="${p0.y + 28}" font-family="-apple-system,Segoe UI,sans-serif" font-size="14" fill="#1c1c1e">${noteText}</text></g>`,
			);
		}
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${shapes.join("")}</svg>`;
}
