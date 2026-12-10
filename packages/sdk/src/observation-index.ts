import type { AXTreeElement } from "@opencua/core";
import { AX_PRESS_ACTION, type ElementMatch, type ElementQuery, normalizeText } from "@opencua/core/light";

const ROLE_PREFIX = "ax";
const WEB_AREA_ROLE = "AXWebArea";

const SCORE_LABEL = 40;
const SCORE_LABEL_CONTAINS = 25;
const SCORE_TEXT_ON_LABEL = 18;
const SCORE_TEXT_ON_VALUE = 14;
const SCORE_VALUE_CONTAINS = 12;
const SCORE_ROLE = 6;
const SCORE_PRESSABLE = 8;
const SCORE_ACTIONS = 2;
const SCORE_VISIBLE = 1;
const SCORE_EXACT_LABEL = 25;
const SCORE_LABEL_PREFIX = 10;
const SCORE_NATIVE = 6;

const FLAG_PRESSABLE = 1;
const FLAG_HAS_ACTIONS = 2;
const FLAG_VISIBLE = 4;
const FLAG_WEB_PAGE = 8;

function fastNormalizeText(value: string | null | undefined): string {
	if (value === null || value === undefined || value.length === 0) {
		return "";
	}
	const len = value.length;
	let start = 0;
	while (start < len && value.charCodeAt(start) === 32) {
		start += 1;
	}
	if (start === len) {
		return "";
	}
	let end = len - 1;
	while (end > start && value.charCodeAt(end) === 32) {
		end -= 1;
	}
	let needsRegex = false;
	let hasUpper = false;
	let prevSpace = false;
	for (let i = start; i <= end; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 32) {
			needsRegex = true;
			break;
		}
		if (code === 32) {
			if (prevSpace) {
				needsRegex = true;
				break;
			}
			prevSpace = true;
		} else {
			prevSpace = false;
			if (code >= 65 && code <= 90) {
				hasUpper = true;
			} else if (code >= 128) {
				needsRegex = true;
				break;
			}
		}
	}
	if (needsRegex) {
		return normalizeText(value);
	}
	const sliced = start === 0 && end === len - 1 ? value : value.slice(start, end + 1);
	return hasUpper ? sliced.toLowerCase() : sliced;
}

export function normalizeRoleName(role: string): string {
	const normalized = fastNormalizeText(role);
	return normalized.startsWith(ROLE_PREFIX) ? normalized.slice(ROLE_PREFIX.length) : normalized;
}

function addAsciiTrigrams(text: string, pos: number, map: Map<number, number[]>): void {
	const len = text.length;
	if (len < 3) {
		return;
	}
	let c0 = text.charCodeAt(0);
	let c1 = text.charCodeAt(1);
	for (let i = 2; i < len; i += 1) {
		const c2 = text.charCodeAt(i);
		if (c0 < 128 && c1 < 128 && c2 < 128) {
			const key = (c0 << 16) | (c1 << 8) | c2;
			let bucket = map.get(key);
			if (bucket === undefined) {
				bucket = [pos];
				map.set(key, bucket);
			} else if (bucket[bucket.length - 1] !== pos) {
				bucket.push(pos);
			}
		}
		c0 = c1;
		c1 = c2;
	}
}

function rarestTrigramBucket(needle: string, map: Map<number, number[]>): readonly number[] | undefined | null {
	const len = needle.length;
	if (len < 3) {
		return undefined;
	}
	let best: readonly number[] | undefined;
	let c0 = needle.charCodeAt(0);
	let c1 = needle.charCodeAt(1);
	for (let i = 2; i < len; i += 1) {
		const c2 = needle.charCodeAt(i);
		if (c0 < 128 && c1 < 128 && c2 < 128) {
			const key = (c0 << 16) | (c1 << 8) | c2;
			const bucket = map.get(key);
			if (bucket === undefined) {
				return null;
			}
			if (best === undefined || bucket.length < best.length) {
				best = bucket;
				if (best.length <= 2) {
					return best;
				}
			}
		}
		c0 = c1;
		c1 = c2;
	}
	return best;
}

export class ObservationIndex {
	readonly elements: readonly AXTreeElement[];
	readonly byId: Map<number, AXTreeElement>;
	private readonly byRoleIndices: Map<string, number[]>;
	private readonly byRoleElements: Map<string, readonly AXTreeElement[]>;
	private readonly byExactLabel: Map<string, number[]>;
	private readonly normRoles: string[];
	private readonly normLabels: string[];
	private readonly normValues: string[];
	private readonly flags: Uint8Array;
	private readonly frameY: Float64Array;
	private readonly frameX: Float64Array;
	private readonly elemIds: Int32Array;
	private readonly labelNonEmptyIndices: number[];
	private readonly valueNonEmptyIndices: number[];
	private labelTrigrams: Map<number, number[]> | undefined;
	private valueTrigrams: Map<number, number[]> | undefined;

	constructor(elements: readonly AXTreeElement[]) {
		const count = elements.length;
		this.elements = elements;
		const byId = new Map<number, AXTreeElement>();
		const idToPos = new Map<number, number | number[]>();
		const byRoleIndices = new Map<string, number[]>();
		const byExactLabel = new Map<string, number[]>();
		const normRoles = new Array<string>(count);
		const normLabels = new Array<string>(count);
		const normValues = new Array<string>(count);
		const flags = new Uint8Array(count);
		const frameY = new Float64Array(count);
		const frameX = new Float64Array(count);
		const elemIds = new Int32Array(count);
		const labelNonEmptyIndices: number[] = [];
		const valueNonEmptyIndices: number[] = [];
		const roleCache = new Map<string, string>();
		const webAreaRoots: number[] = [];

		for (let i = 0; i < count; i += 1) {
			const el = elements[i];
			if (el === undefined) {
				continue;
			}
			byId.set(el.id, el);
			const existingPos = idToPos.get(el.id);
			if (existingPos === undefined) {
				idToPos.set(el.id, i);
			} else if (typeof existingPos === "number") {
				idToPos.set(el.id, [existingPos, i]);
			} else {
				existingPos.push(i);
			}
			elemIds[i] = el.id;
			frameY[i] = el.frame.y;
			frameX[i] = el.frame.x;

			let role = roleCache.get(el.role);
			if (role === undefined) {
				role = normalizeRoleName(el.role);
				roleCache.set(el.role, role);
			}
			normRoles[i] = role;
			let roleBucket = byRoleIndices.get(role);
			if (roleBucket === undefined) {
				roleBucket = [];
				byRoleIndices.set(role, roleBucket);
			}
			roleBucket.push(i);

			if (el.role === WEB_AREA_ROLE) {
				webAreaRoots.push(i);
			}

			const label = el.label === null || el.label.length === 0 ? "" : fastNormalizeText(el.label);
			normLabels[i] = label;
			if (label.length > 0) {
				labelNonEmptyIndices.push(i);
				let labelBucket = byExactLabel.get(label);
				if (labelBucket === undefined) {
					labelBucket = [];
					byExactLabel.set(label, labelBucket);
				}
				labelBucket.push(i);
			}

			const value = el.value === null || el.value.length === 0 ? "" : fastNormalizeText(el.value);
			normValues[i] = value;
			if (value.length > 0) {
				valueNonEmptyIndices.push(i);
			}

			let bit = 0;
			if (el.actions.length > 0) {
				bit |= el.actions.includes(AX_PRESS_ACTION) ? FLAG_PRESSABLE : FLAG_HAS_ACTIONS;
			}
			if (el.frame.width > 0 && el.frame.height > 0) {
				bit |= FLAG_VISIBLE;
			}
			flags[i] = bit;
		}

		if (webAreaRoots.length > 0) {
			const stack: number[] = [];
			for (const rootPos of webAreaRoots) {
				const root = elements[rootPos];
				if (root !== undefined) {
					for (const childId of root.children) {
						stack.push(childId);
					}
				}
			}
			const visitedIds = new Set<number>();
			while (stack.length > 0) {
				const childId = stack.pop();
				if (childId === undefined || visitedIds.has(childId)) {
					continue;
				}
				visitedIds.add(childId);
				const posEntry = idToPos.get(childId);
				if (posEntry === undefined) {
					continue;
				}
				if (typeof posEntry === "number") {
					flags[posEntry] = (flags[posEntry] ?? 0) | FLAG_WEB_PAGE;
					const childEl = elements[posEntry];
					if (childEl !== undefined) {
						for (const grandChildId of childEl.children) {
							stack.push(grandChildId);
						}
					}
				} else {
					for (let k = 0; k < posEntry.length; k += 1) {
						const pos = posEntry[k];
						if (pos !== undefined) {
							flags[pos] = (flags[pos] ?? 0) | FLAG_WEB_PAGE;
						}
					}
					const lastPos = posEntry[posEntry.length - 1];
					const childEl = lastPos === undefined ? undefined : elements[lastPos];
					if (childEl !== undefined) {
						for (const grandChildId of childEl.children) {
							stack.push(grandChildId);
						}
					}
				}
			}
		}

		this.byId = byId;
		this.byRoleIndices = byRoleIndices;
		this.byRoleElements = new Map();
		this.byExactLabel = byExactLabel;
		this.normRoles = normRoles;
		this.normLabels = normLabels;
		this.normValues = normValues;
		this.flags = flags;
		this.frameY = frameY;
		this.frameX = frameX;
		this.elemIds = elemIds;
		this.labelNonEmptyIndices = labelNonEmptyIndices;
		this.valueNonEmptyIndices = valueNonEmptyIndices;
	}

	private ensureLabelTrigrams(): Map<number, number[]> {
		if (this.labelTrigrams === undefined) {
			const map = new Map<number, number[]>();
			const indices = this.labelNonEmptyIndices;
			const labels = this.normLabels;
			for (let i = 0; i < indices.length; i += 1) {
				const pos = indices[i];
				if (pos !== undefined) {
					addAsciiTrigrams(labels[pos] ?? "", pos, map);
				}
			}
			this.labelTrigrams = map;
		}
		return this.labelTrigrams;
	}

	private ensureValueTrigrams(): Map<number, number[]> {
		if (this.valueTrigrams === undefined) {
			const map = new Map<number, number[]>();
			const indices = this.valueNonEmptyIndices;
			const values = this.normValues;
			for (let i = 0; i < indices.length; i += 1) {
				const pos = indices[i];
				if (pos !== undefined) {
					addAsciiTrigrams(values[pos] ?? "", pos, map);
				}
			}
			this.valueTrigrams = map;
		}
		return this.valueTrigrams;
	}

	getByRole(role: string): readonly AXTreeElement[] {
		const wanted = normalizeRoleName(role);
		if (wanted.length === 0) {
			return [];
		}
		const cached = this.byRoleElements.get(wanted);
		if (cached !== undefined) {
			return cached;
		}
		const indices = this.byRoleIndices.get(wanted);
		if (indices === undefined) {
			return [];
		}
		const result = new Array<AXTreeElement>(indices.length);
		for (let i = 0; i < indices.length; i += 1) {
			const pos = indices[i];
			const el = pos === undefined ? undefined : this.elements[pos];
			if (el !== undefined) {
				result[i] = el;
			}
		}
		this.byRoleElements.set(wanted, result);
		return result;
	}

	match(query: ElementQuery): readonly ElementMatch[] {
		const rawRoleNorm = query.role === undefined ? undefined : fastNormalizeText(query.role);
		const roleNorm = query.role === undefined ? undefined : normalizeRoleName(query.role);
		const labelNorm = query.label === undefined ? undefined : fastNormalizeText(query.label);
		const labelContainsNorm = query.labelContains === undefined ? undefined : fastNormalizeText(query.labelContains);
		const valueContainsNorm = query.valueContains === undefined ? undefined : fastNormalizeText(query.valueContains);
		const textNorm = query.text === undefined ? undefined : fastNormalizeText(query.text);

		if (
			(rawRoleNorm === undefined || rawRoleNorm.length === 0) &&
			(labelNorm === undefined || labelNorm.length === 0) &&
			(labelContainsNorm === undefined || labelContainsNorm.length === 0) &&
			(valueContainsNorm === undefined || valueContainsNorm.length === 0) &&
			(textNorm === undefined || textNorm.length === 0)
		) {
			return [];
		}

		if (
			(labelNorm !== undefined && labelNorm.length === 0) ||
			(labelContainsNorm !== undefined && labelContainsNorm.length === 0) ||
			(valueContainsNorm !== undefined && valueContainsNorm.length === 0) ||
			(textNorm !== undefined && textNorm.length === 0)
		) {
			return [];
		}

		let candidates: readonly number[] | undefined;
		let roleAlreadyChecked = false;
		let labelAlreadyChecked = false;

		if (labelNorm !== undefined) {
			const labelBucket = this.byExactLabel.get(labelNorm);
			if (labelBucket === undefined) {
				return [];
			}
			candidates = labelBucket;
			labelAlreadyChecked = true;
		}

		if (roleNorm !== undefined) {
			const roleBucket = this.byRoleIndices.get(roleNorm);
			if (roleBucket === undefined) {
				return [];
			}
			if (candidates === undefined || roleBucket.length < candidates.length) {
				candidates = roleBucket;
				roleAlreadyChecked = true;
				labelAlreadyChecked = false;
			}
		}

		if (labelContainsNorm !== undefined && labelContainsNorm.length >= 3) {
			const tri = rarestTrigramBucket(labelContainsNorm, this.ensureLabelTrigrams());
			if (tri === null) {
				return [];
			}
			if (tri !== undefined && (candidates === undefined || tri.length < candidates.length)) {
				candidates = tri;
				roleAlreadyChecked = false;
				labelAlreadyChecked = false;
			}
		}

		if (valueContainsNorm !== undefined && valueContainsNorm.length >= 3) {
			const tri = rarestTrigramBucket(valueContainsNorm, this.ensureValueTrigrams());
			if (tri === null) {
				return [];
			}
			if (tri !== undefined && (candidates === undefined || tri.length < candidates.length)) {
				candidates = tri;
				roleAlreadyChecked = false;
				labelAlreadyChecked = false;
			}
		}

		if (textNorm !== undefined && textNorm.length >= 3) {
			const labelTri = rarestTrigramBucket(textNorm, this.ensureLabelTrigrams());
			const valueTri = rarestTrigramBucket(textNorm, this.ensureValueTrigrams());
			if (labelTri === null && valueTri === null) {
				return [];
			}
			if (labelTri !== undefined && valueTri !== undefined) {
				let chosen: readonly number[] | undefined;
				if (labelTri !== null && valueTri !== null) {
					const merged: number[] = [];
					let i = 0;
					let j = 0;
					while (i < labelTri.length && j < valueTri.length) {
						const a = labelTri[i] ?? 0;
						const b = valueTri[j] ?? 0;
						if (a < b) {
							merged.push(a);
							i += 1;
						} else if (b < a) {
							merged.push(b);
							j += 1;
						} else {
							merged.push(a);
							i += 1;
							j += 1;
						}
					}
					while (i < labelTri.length) {
						const a = labelTri[i];
						if (a !== undefined) merged.push(a);
						i += 1;
					}
					while (j < valueTri.length) {
						const b = valueTri[j];
						if (b !== undefined) merged.push(b);
						j += 1;
					}
					chosen = merged;
				} else if (labelTri !== null) {
					chosen = labelTri;
				} else if (valueTri !== null) {
					chosen = valueTri;
				}
				if (chosen !== undefined && (candidates === undefined || chosen.length < candidates.length)) {
					candidates = chosen;
					roleAlreadyChecked = false;
					labelAlreadyChecked = false;
				}
			}
		}

		if (candidates === undefined) {
			if (labelContainsNorm !== undefined) {
				candidates = this.labelNonEmptyIndices;
			} else if (valueContainsNorm !== undefined) {
				candidates = this.valueNonEmptyIndices;
			}
		}

		const needle = labelContainsNorm ?? textNorm ?? "";
		const checkSubstringBonus = needle.length > 0 && labelNorm === undefined;
		const bySubstring = labelNorm === undefined && (labelContainsNorm !== undefined || textNorm !== undefined);

		const matchedBase: string[] = [];
		if (roleNorm !== undefined) matchedBase.push("role");
		if (labelNorm !== undefined) matchedBase.push("label");
		if (labelContainsNorm !== undefined) matchedBase.push("label_contains");
		if (valueContainsNorm !== undefined) matchedBase.push("value_contains");
		if (textNorm !== undefined) matchedBase.push("text");
		const matchedPressable = [...matchedBase, "pressable"];

		let baseScore = 0;
		if (roleNorm !== undefined) baseScore += SCORE_ROLE;
		if (labelNorm !== undefined && SCORE_LABEL > baseScore) baseScore = SCORE_LABEL;
		if (labelContainsNorm !== undefined && SCORE_LABEL_CONTAINS > baseScore) baseScore = SCORE_LABEL_CONTAINS;
		if (valueContainsNorm !== undefined && SCORE_VALUE_CONTAINS > baseScore) baseScore = SCORE_VALUE_CONTAINS;

		const matchPos: number[] = [];
		const matchScore: number[] = [];
		const elements = this.elements;
		const normRoles = this.normRoles;
		const normLabels = this.normLabels;
		const normValues = this.normValues;
		const flags = this.flags;

		const evaluate = (pos: number): void => {
			if (!roleAlreadyChecked && roleNorm !== undefined && normRoles[pos] !== roleNorm) {
				return;
			}
			const label = normLabels[pos] ?? "";
			if (!labelAlreadyChecked && labelNorm !== undefined && label !== labelNorm) {
				return;
			}
			if (labelContainsNorm !== undefined && !label.includes(labelContainsNorm)) {
				return;
			}
			const value = normValues[pos] ?? "";
			if (valueContainsNorm !== undefined && !value.includes(valueContainsNorm)) {
				return;
			}
			let score = baseScore;
			if (textNorm !== undefined) {
				const onLabel = label.includes(textNorm);
				if (!onLabel && !value.includes(textNorm)) {
					return;
				}
				const textScore = onLabel ? SCORE_TEXT_ON_LABEL : SCORE_TEXT_ON_VALUE;
				if (textScore > score) score = textScore;
			}

			const bit = flags[pos] ?? 0;
			if (checkSubstringBonus && label.includes(needle)) {
				if (label === needle) {
					score += SCORE_EXACT_LABEL;
				} else if (label.startsWith(needle)) {
					score += SCORE_LABEL_PREFIX;
				}
				if ((bit & FLAG_WEB_PAGE) === 0) {
					score += SCORE_NATIVE;
				}
			}
			if ((bit & FLAG_PRESSABLE) !== 0) {
				score += SCORE_PRESSABLE;
			} else if ((bit & FLAG_HAS_ACTIONS) !== 0) {
				score += SCORE_ACTIONS;
			}
			if ((bit & FLAG_VISIBLE) !== 0) {
				score += SCORE_VISIBLE;
			}

			matchPos.push(pos);
			matchScore.push(score);
		};

		if (candidates !== undefined) {
			for (let i = 0; i < candidates.length; i += 1) {
				const pos = candidates[i];
				if (pos !== undefined) {
					evaluate(pos);
				}
			}
		} else {
			for (let pos = 0; pos < elements.length; pos += 1) {
				evaluate(pos);
			}
		}

		const matchCount = matchPos.length;
		if (matchCount === 0) {
			return [];
		}

		const order = new Array<number>(matchCount);
		for (let i = 0; i < matchCount; i += 1) {
			order[i] = i;
		}
		if (matchCount > 1) {
			const frameY = this.frameY;
			const frameX = this.frameX;
			const elemIds = this.elemIds;
			order.sort((a, b) => {
				const scoreDiff = (matchScore[b] ?? 0) - (matchScore[a] ?? 0);
				if (scoreDiff !== 0) {
					return scoreDiff;
				}
				const posA = matchPos[a] ?? 0;
				const posB = matchPos[b] ?? 0;
				if (bySubstring) {
					const lenDiff = (normLabels[posA]?.length ?? 0) - (normLabels[posB]?.length ?? 0);
					if (lenDiff !== 0) {
						return lenDiff;
					}
				}
				const yDiff = (frameY[posA] ?? 0) - (frameY[posB] ?? 0);
				if (yDiff !== 0) {
					return yDiff;
				}
				const xDiff = (frameX[posA] ?? 0) - (frameX[posB] ?? 0);
				if (xDiff !== 0) {
					return xDiff;
				}
				return (elemIds[posA] ?? 0) - (elemIds[posB] ?? 0);
			});
		}

		const result = new Array<ElementMatch>(matchCount);
		for (let i = 0; i < matchCount; i += 1) {
			const slot = order[i] ?? 0;
			const pos = matchPos[slot] ?? 0;
			const element = elements[pos];
			const score = matchScore[slot] ?? 0;
			if (element !== undefined) {
				result[i] = {
					element,
					score,
					matchedBy: ((flags[pos] ?? 0) & FLAG_PRESSABLE) !== 0 ? matchedPressable : matchedBase,
				};
			}
		}
		return result;
	}
}
