import type { AXTreeElement, AppState, AxTreeChangeSummary, AxTreeChanges, Point } from "@opencua/core";
import {
	type ElementMatch,
	type ElementQuery,
	diffAxTreeChanges,
	suggestNearMisses,
	withoutSecret,
} from "@opencua/core/light";
import { ObservationIndex } from "./observation-index.js";
import type { ObservationScreenshot, TableFormatOptions } from "./types.js";

export interface ObservationDiff {
	readonly changes: AxTreeChanges;
	readonly summary: AxTreeChangeSummary;
}

export class Observation {
	readonly state: AppState;
	private readonly elementsSnapshot: readonly AXTreeElement[];
	private index: ObservationIndex | undefined;

	constructor(state: AppState) {
		this.state = state;
		this.elementsSnapshot = Object.freeze([...state.elements]);
	}

	get app(): string {
		return this.state.app;
	}

	get bundleId(): string {
		return this.state.bundleId;
	}

	get pid(): number {
		return this.state.pid;
	}

	get windowId(): number | undefined {
		return this.state.windowId;
	}

	get windowTitle(): string | undefined {
		return this.state.windowTitle;
	}

	get observationKey(): string | undefined {
		return this.state.observationKey;
	}

	get elements(): readonly AXTreeElement[] {
		return this.elementsSnapshot;
	}

	private ensureIndex(): ObservationIndex {
		if (this.index === undefined) {
			this.index = new ObservationIndex(this.elementsSnapshot);
		}
		return this.index;
	}

	byId(id: number): AXTreeElement | undefined {
		if (!Number.isSafeInteger(id) || id < 0) {
			return undefined;
		}
		return this.ensureIndex().byId.get(id);
	}

	byRole(role: string): readonly AXTreeElement[] {
		return this.ensureIndex().getByRole(role);
	}

	findAll(query: ElementQuery): readonly ElementMatch[] {
		return this.ensureIndex().match(query);
	}

	find(query: ElementQuery): ElementMatch | undefined {
		return this.findAll(query)[0];
	}

	nearMisses(query: ElementQuery, limit = 5): readonly AXTreeElement[] {
		return suggestNearMisses(this.elementsSnapshot, query, limit);
	}

	diff(previous: Observation | AppState): ObservationDiff {
		const priorElements = previous instanceof Observation ? previous.elements : previous.elements;
		const changes = diffAxTreeChanges(priorElements, this.elementsSnapshot);
		return {
			changes,
			summary: {
				added: changes.added.length,
				removed: changes.removed.length,
				changed: changes.changed.length,
			},
		};
	}

	centerOf(elementOrId: number | AXTreeElement): Point | undefined {
		const element = typeof elementOrId === "number" ? this.byId(elementOrId) : elementOrId;
		if (element === undefined || element.frame.width <= 0 || element.frame.height <= 0) {
			return undefined;
		}
		return {
			x: Math.round(element.frame.x + element.frame.width / 2),
			y: Math.round(element.frame.y + element.frame.height / 2),
		};
	}

	screenshot(): ObservationScreenshot | undefined {
		if (!this.state.screenshotBase64) {
			return undefined;
		}
		return {
			data: Buffer.from(this.state.screenshotBase64, "base64"),
			mimeType: this.state.screenshotMimeType ?? "image/png",
			width: this.state.screenshotWidth,
			height: this.state.screenshotHeight,
		};
	}

	toTable(options?: TableFormatOptions): string {
		const includeFrames = options?.includeFrames ?? false;
		const includeActions = options?.includeActions ?? true;
		const maxRows = options?.maxRows;
		const elements =
			maxRows !== undefined && maxRows >= 0 ? this.elementsSnapshot.slice(0, maxRows) : this.elementsSnapshot;
		const headerCols = ["id", "role", "label", "value"];
		if (includeActions) {
			headerCols.push("actions");
		}
		if (includeFrames) {
			headerCols.push("frame");
		}
		const lines = new Array<string>(elements.length + 1);
		lines[0] = headerCols.join("\t");
		for (let i = 0; i < elements.length; i += 1) {
			const read = elements[i];
			if (read === undefined) {
				continue;
			}
			const el = withoutSecret(read);
			const label = el.label === null ? "" : el.label.replace(/\s+/g, " ").trim();
			const value = el.value === null ? "" : el.value.replace(/\s+/g, " ").trim();
			let line = `${el.id}\t${el.role}\t${label}\t${value}`;
			if (includeActions) {
				line += `\t${el.actions.join(",")}`;
			}
			if (includeFrames) {
				line += `\t${el.frame.x},${el.frame.y},${el.frame.width}x${el.frame.height}`;
			}
			lines[i + 1] = line;
		}
		return lines.join("\n");
	}
}
