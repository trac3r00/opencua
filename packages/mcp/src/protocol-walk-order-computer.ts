import { ObservedElementIds, diffAxTreeChanges, diffAxTreeChangesById } from "@opencua/core";
import type {
	AXTreeElement,
	AppState,
	AppStateOptions,
	InputObservation,
	Rect,
	SelectTextOptions,
} from "@opencua/core";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

/**
 * A computer that numbers elements as the macOS accessibility walk does: by their position in each walk, so an
 * element that appears early renumbers every one after it. With `stableIds` it answers as the native computer of a
 * server does, with ids that stay with their element (ObservedElementIds) and a diff matched by them; without, with
 * the walk's positions and the diff matched by content, as that computer answered before. Either way the diff is the
 * real one of its two trees, and its summary counts it.
 */
export class WalkOrderComputer extends FakeGuardedComputer {
	private readonly ids: ObservedElementIds | undefined;
	/** The fake's own id of each position of the latest walk. */
	private walked: readonly number[] = [];
	private readonly lastTree = new Map<number, AXTreeElement[]>();
	private readonly observedIds = new WeakMap<InputObservation, InputObservation>();
	private latestIds: ReadonlySet<number> = new Set();
	private observedAt: (position: number) => number | undefined = (position) => position;

	constructor(options: { readonly stableIds: boolean }) {
		super();
		this.ids = options.stableIds ? new ObservedElementIds(() => false) : undefined;
	}

	/** The id the latest read gave the element the fake itself numbers `ownId`. */
	observedId(ownId: number): number {
		const id = this.observedAt(this.walked.indexOf(ownId));
		if (id === undefined) throw new Error(`element ${ownId} is not in the latest walk`);
		return id;
	}

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		const { subtreeOf, ...rest } = options ?? {};
		const root = subtreeOf === undefined ? undefined : this.ownId(targetPid, subtreeOf);
		const state = await super.getAppState(targetPid, { ...rest, diffOnly: false });
		if (state.treeSkipped === true) return state;
		const listed = root === undefined ? state.elements : subtreeInWalkOrder(state.elements, root);
		const position = new Map(listed.map((element, index) => [element.id, index] as const));
		this.walked = listed.map((element) => element.id);
		const numbered = listed.map((element, index) => ({
			...element,
			id: index,
			children: element.children.flatMap((child) => {
				const at = position.get(child);
				return at === undefined ? [] : [at];
			}),
		}));
		const observed = this.ids?.observe(targetPid, this.windowless ? undefined : this.windowId, numbered, {
			complete: !this.elementsTruncated,
			subtreeOf,
		});
		const elements = observed?.elements ?? numbered;
		this.observedAt =
			observed?.stableId ?? ((at) => (Number.isInteger(at) && at >= 0 && at < numbered.length ? at : undefined));
		const previous = this.lastTree.get(targetPid);
		const axChanges =
			previous === undefined || subtreeOf !== undefined
				? undefined
				: (this.ids === undefined ? diffAxTreeChanges : diffAxTreeChangesById)(previous, elements);
		if (options?.probe !== true) {
			this.lastTree.set(targetPid, elements);
			this.latestIds = new Set(elements.map((element) => element.id));
		}
		const { axChanges: _scripted, axChangeSummary: _summary, treeOmitted: _omitted, ...read } = state;
		const omitted = options?.diffOnly === true && previous !== undefined;
		return {
			...read,
			elements: omitted ? [] : elements,
			...(omitted ? { treeOmitted: true } : {}),
			...(axChanges === undefined
				? {}
				: {
						axChanges,
						axChangeSummary: {
							added: axChanges.added.length,
							removed: axChanges.removed.length,
							changed: axChanges.changed.length,
						},
					}),
		};
	}

	override getInputObservation(targetPid: number): InputObservation | undefined {
		const own = super.getInputObservation(targetPid);
		if (own === undefined) return undefined;
		const known = this.observedIds.get(own);
		if (known !== undefined) return known;
		const observation = { ...own, observedElementIds: this.latestIds };
		this.observedIds.set(own, observation);
		return observation;
	}

	override async performAction(pid: number, id: number, action: string): Promise<void> {
		await super.performAction(pid, this.ownId(pid, id), action);
	}
	override async setValue(pid: number, id: number, value: string): Promise<void> {
		await super.setValue(pid, this.ownId(pid, id), value);
	}
	override async selectText(pid: number, id: number, options: SelectTextOptions) {
		return await super.selectText(pid, this.ownId(pid, id), options);
	}
	override async elementFrame(pid: number, id: number): Promise<Rect | undefined> {
		return await super.elementFrame(pid, this.ownId(pid, id));
	}
	override async refreshElementFrame(pid: number, id: number): Promise<Rect | undefined> {
		return await super.refreshElementFrame(pid, this.ownId(pid, id));
	}
	override async scrollElementIntoView(pid: number, id: number): Promise<Rect | undefined> {
		return await super.scrollElementIntoView(pid, this.ownId(pid, id));
	}

	/** The fake's own id of the element observed under `id`, as the native computer finds it in its latest walk. */
	private ownId(pid: number, id: number): number {
		const own = this.walked[this.ids === undefined ? id : this.ids.walkId(pid, id)];
		if (own === undefined) throw new Error(`element ${id} not found in snapshot`);
		return own;
	}
}

function subtreeInWalkOrder(elements: readonly AXTreeElement[], rootId: number): AXTreeElement[] {
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const inside = new Set<number>();
	const pending = [rootId];
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		const element = byId.get(id);
		if (element === undefined || inside.has(id)) continue;
		inside.add(id);
		pending.push(...element.children);
	}
	return elements.filter((element) => inside.has(element.id));
}
