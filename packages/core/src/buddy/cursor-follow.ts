import type { CursorFollowSide } from "../platform/hud-settings.js";

export interface ScreenPoint {
	readonly x: number;
	readonly y: number;
}

export interface FollowCursorOverlay {
	set(x: number, y: number): void;
	hide(): void;
}

export interface CursorFollowOptions {
	readonly side?: CursorFollowSide;
	readonly offsetX?: number;
	readonly offsetY?: number;
	readonly smoothing?: number;
	readonly deadzone?: number;
}

export interface CursorFollowSnapshot {
	readonly enabled: boolean;
	readonly docked: boolean;
	readonly agentActive: boolean;
	readonly side: CursorFollowSide;
	readonly position: ScreenPoint | null;
}

const DEFAULT_OFFSET_X = 28;
const DEFAULT_OFFSET_Y = 18;
const DEFAULT_SMOOTHING = 0.35;
const DEFAULT_DEADZONE = 0.5;

export function computeFollowTarget(
	mainCursor: ScreenPoint,
	side: CursorFollowSide,
	offsetX = DEFAULT_OFFSET_X,
	offsetY = DEFAULT_OFFSET_Y,
): ScreenPoint {
	const dx = side === "left" ? -Math.abs(offsetX) : Math.abs(offsetX);
	return { x: mainCursor.x + dx, y: mainCursor.y + offsetY };
}

export class MainCursorFollower {
	private readonly readMainCursor: () => ScreenPoint | null;
	private readonly overlay: FollowCursorOverlay;
	private readonly offsetX: number;
	private readonly offsetY: number;
	private readonly smoothing: number;
	private readonly deadzone: number;
	private side: CursorFollowSide;
	private enabled = false;
	private agentActive = false;
	private current: ScreenPoint | null = null;
	private visible = false;

	constructor(
		readMainCursor: () => ScreenPoint | null,
		overlay: FollowCursorOverlay,
		options: CursorFollowOptions = {},
	) {
		this.readMainCursor = readMainCursor;
		this.overlay = overlay;
		this.side = options.side ?? "right";
		this.offsetX = options.offsetX ?? DEFAULT_OFFSET_X;
		this.offsetY = options.offsetY ?? DEFAULT_OFFSET_Y;
		this.smoothing = Math.min(1, Math.max(0.05, options.smoothing ?? DEFAULT_SMOOTHING));
		this.deadzone = Math.max(0, options.deadzone ?? DEFAULT_DEADZONE);
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		if (!enabled) {
			this.dock();
		}
	}

	setSide(side: CursorFollowSide): void {
		this.side = side;
	}

	setAgentActive(active: boolean): void {
		this.agentActive = active;
		if (active) {
			this.dock();
		}
	}

	dock(): void {
		if (this.visible) {
			this.overlay.hide();
			this.visible = false;
		}
		this.current = null;
	}

	tick(): ScreenPoint | null {
		if (!this.enabled || this.agentActive) {
			this.dock();
			return null;
		}
		const main = this.readMainCursor();
		if (main === null || !Number.isFinite(main.x) || !Number.isFinite(main.y)) {
			return this.current;
		}
		const target = computeFollowTarget(main, this.side, this.offsetX, this.offsetY);
		if (this.current === null) {
			this.current = target;
			this.overlay.set(target.x, target.y);
			this.visible = true;
			return this.current;
		}
		const dx = target.x - this.current.x;
		const dy = target.y - this.current.y;
		if (Math.hypot(dx, dy) < this.deadzone) {
			return this.current;
		}
		const next: ScreenPoint = {
			x: this.current.x + dx * this.smoothing,
			y: this.current.y + dy * this.smoothing,
		};
		this.current = next;
		this.overlay.set(next.x, next.y);
		this.visible = true;
		return next;
	}

	snapshot(): CursorFollowSnapshot {
		return {
			enabled: this.enabled,
			docked: !this.visible,
			agentActive: this.agentActive,
			side: this.side,
			position: this.current,
		};
	}
}
