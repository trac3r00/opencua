import { createHash, randomInt } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLock } from "./file-lock.js";
import { resolveStateDir } from "./stop-switch.js";

const COLORS_FILE = "cursor-colors.json";
const GOLDEN_ANGLE = 137.50776;

// Each process has its own cursor unless callers supply a stable cursor identity.
const DEFAULT_CURSOR_IDENTITY = `process-${process.pid}`;

export function validCursorIdentity(identity = process.env["OPENCUA_CURSOR_ID"] ?? DEFAULT_CURSOR_IDENTITY): string {
	if (
		identity.length === 0 ||
		identity.length > 1_024 ||
		Array.from(identity).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
	) {
		throw new Error("OPENCUA_CURSOR_ID must be a non-empty identity without control characters");
	}
	return identity;
}

interface ColorBook {
	startHue: number;
	cursors: Record<string, { slot: number; pids: number[] }>;
}

const colors = new Map<string, string>();
const localStartHue = randomInt(360);
const localSlots = new Map<string, number>();

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

function readBook(path: string): ColorBook {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null || !("startHue" in parsed) || !("cursors" in parsed)) {
			throw new Error("not a color book");
		}
		const { startHue, cursors } = parsed;
		if (typeof startHue !== "number" || typeof cursors !== "object" || cursors === null) {
			throw new Error("not a color book");
		}
		const book: ColorBook = { startHue, cursors: {} };
		for (const [id, entry] of Object.entries(cursors)) {
			if (typeof entry !== "object" || entry === null || !("slot" in entry) || !("pids" in entry)) continue;
			const { slot, pids } = entry;
			if (!Number.isSafeInteger(slot) || !Array.isArray(pids)) continue;
			book.cursors[id] = { slot: Number(slot), pids: pids.filter((pid) => Number.isSafeInteger(pid)) };
		}
		return book;
	} catch {
		return { startHue: randomInt(360), cursors: {} };
	}
}

/**
 * Hands the identity the lowest slot no live cursor on this machine holds, in the state directory every opencua
 * process shares: separately launched servers and their workers then stay a golden angle apart, and processes sharing
 * one OPENCUA_CURSOR_ID draw one color. A slot is freed when every process that used it has exited; once none is
 * left the next cursor starts the wheel at a new random hue.
 */
function sharedHue(key: string, stateDir: string): number | undefined {
	const path = join(stateDir, COLORS_FILE);
	let hue: number | undefined;
	try {
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		withFileLock(path, () => {
			const book = readBook(path);
			for (const [id, entry] of Object.entries(book.cursors)) {
				entry.pids = entry.pids.filter(alive);
				if (entry.pids.length === 0) delete book.cursors[id];
			}
			if (Object.keys(book.cursors).length === 0) book.startHue = randomInt(360);
			const id = createHash("sha256").update(key).digest("hex").slice(0, 24);
			let entry = book.cursors[id];
			if (entry === undefined) {
				const taken = new Set(Object.values(book.cursors).map(({ slot }) => slot));
				let slot = 0;
				while (taken.has(slot)) slot += 1;
				entry = { slot, pids: [] };
				book.cursors[id] = entry;
			}
			if (!entry.pids.includes(process.pid)) entry.pids.push(process.pid);
			const temporary = `${path}.${process.pid}.tmp`;
			writeFileSync(temporary, `${JSON.stringify(book)}\n`, { mode: 0o600 });
			renameSync(temporary, path);
			hue = (book.startHue + entry.slot * GOLDEN_ANGLE) % 360;
		});
	} catch {
		return undefined;
	}
	return hue;
}

function localHue(key: string): number {
	let slot = localSlots.get(key);
	if (slot === undefined) {
		slot = localSlots.size;
		localSlots.set(key, slot);
	}
	return (localStartHue + slot * GOLDEN_ANGLE) % 360;
}

/**
 * The cursor color of one identity as six hex digits, the same on the desktop overlay, surface labels and Windows.
 * Saturation and lightness are fixed so the white outline and the dark edge read on every hue. Coloring is cosmetic:
 * a state directory that cannot be written falls back to this process's own wheel.
 */
export function cursorColor(identity?: string, stateDir = resolveStateDir()): string {
	const key = validCursorIdentity(identity);
	const cacheKey = `${stateDir}\0${key}`;
	const cached = colors.get(cacheKey);
	if (cached !== undefined) return cached;
	const hue = sharedHue(key, stateDir) ?? localHue(key);
	const saturation = 0.78;
	const lightness = 0.56;
	const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
	const channel = (offset: number): string => {
		const k = (offset + hue / 30) % 12;
		const value = lightness - (chroma / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return Math.round(value * 255)
			.toString(16)
			.padStart(2, "0");
	};
	const color = `${channel(0)}${channel(8)}${channel(4)}`;
	colors.set(cacheKey, color);
	return color;
}
