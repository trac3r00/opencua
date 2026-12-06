import { describe, expect, it } from "bun:test";

import { type ElementIdAssignment, StableElementIds } from "./stable-element-ids.js";
import type { AXTreeElement } from "./types.js";

interface Spec {
	readonly role: string;
	readonly label?: string | null;
	readonly value?: string | null;
	readonly children?: readonly Spec[];
}

/** The elements a depth-first walk of `roots` lists: each id is the element's position in the walk, as natively. */
function walk(...roots: readonly Spec[]): AXTreeElement[] {
	const elements: AXTreeElement[] = [];
	const visit = (spec: Spec): number => {
		const id = elements.length;
		const element: AXTreeElement = {
			id,
			role: spec.role,
			label: spec.label ?? null,
			value: spec.value ?? null,
			frame: { x: 0, y: id * 10, width: 100, height: 10 },
			actions: [],
			children: [],
		};
		elements.push(element);
		element.children = (spec.children ?? []).map(visit);
		return id;
	};
	for (const root of roots) visit(root);
	return elements;
}

const button = (label: string | null, children: readonly Spec[] = []): Spec => ({ role: "AXButton", label, children });
const text = (value: string): Spec => ({ role: "AXStaticText", value });
const field = (value: string, label: string | null = null): Spec => ({ role: "AXTextField", label, value });
const group = (label: string | null, ...children: readonly Spec[]): Spec => ({ role: "AXGroup", label, children });
const row = (...children: readonly Spec[]): Spec => ({ role: "AXRow", children });
const windowOf = (title: string, ...children: readonly Spec[]): Spec => ({ role: "AXWindow", label: title, children });

/** The stable id of the one element `matches` picks. */
function idOf(assigned: ElementIdAssignment, matches: (element: AXTreeElement) => boolean): number {
	const found = assigned.elements.filter(matches);
	if (found.length !== 1) throw new Error(`expected one element, found ${found.length}`);
	return found[0]?.id ?? -1;
}

const labelled = (label: string) => (element: AXTreeElement) => element.label === label;
const valued = (value: string) => (element: AXTreeElement) => element.value === value;
const whole = { complete: true } as const;

describe("stable element ids #given a window read for the first time #when ids are assigned #then they are the walk's own", () => {
	it("numbers the elements 0..n-1 in walk order and maps each id to itself", () => {
		const ids = new StableElementIds();

		const first = ids.assign(
			walk(windowOf("Doc", button("Save"), group(null, button("Bold"), text("12 pt")))),
			whole,
		);

		expect(first.elements.map((element) => element.id)).toEqual([0, 1, 2, 3, 4]);
		expect(first.elements[0]?.children).toEqual([1, 2]);
		expect(first.elements[2]?.children).toEqual([3, 4]);
		expect([...first.walkIds]).toEqual([0, 1, 2, 3, 4].map((id) => [id, id]));
	});
});

describe("stable element ids #given an element appears ahead of others #when the window is read again #then every other element keeps its id", () => {
	it("gives only the new element a new id, above every id issued so far", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Doc", button("Save"), button("Cancel"), field("draft", "Name"))), whole);

		const after = ids.assign(
			walk(windowOf("Doc", button("Replace"), button("Save"), button("Cancel"), field("draft", "Name"))),
			whole,
		);

		for (const label of ["Doc", "Save", "Cancel", "Name"]) {
			expect(idOf(after, labelled(label))).toBe(idOf(before, labelled(label)));
		}
		expect(idOf(after, labelled("Replace"))).toBe(4);
		// The walk moved Save from position 1 to 2: its stable id still names the element at walk position 2.
		expect(after.walkIds.get(idOf(after, labelled("Save")))).toBe(2);
		expect(after.stableIds.get(2)).toBe(idOf(before, labelled("Save")));
		expect(after.elements[0]?.children).toEqual([4, 1, 2, 3]);
	});
});

describe("stable element ids #given an element is removed #when later elements appear #then its id is never given to another element", () => {
	it("keeps the survivors' ids and numbers a newcomer above the removed id", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Doc", button("Save"), button("Cancel"), button("Help"))), whole);
		const removed = idOf(before, labelled("Cancel"));

		const without = ids.assign(walk(windowOf("Doc", button("Save"), button("Help"))), whole);
		const withNew = ids.assign(walk(windowOf("Doc", button("Save"), button("Print"), button("Help"))), whole);

		expect(without.elements.map((element) => element.id)).not.toContain(removed);
		expect(idOf(without, labelled("Help"))).toBe(idOf(before, labelled("Help")));
		expect(idOf(withNew, labelled("Print"))).toBeGreaterThan(
			Math.max(...before.elements.map((element) => element.id)),
		);
		expect(withNew.elements.map((element) => element.id)).not.toContain(removed);
	});
});

describe("stable element ids #given an element changes its role or label #when the window is read again #then its old id is retired", () => {
	it("gives a relabelled control a new id, so an id never names another role or label", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Player", button("Play"), button("Stop"))), whole);

		const after = ids.assign(walk(windowOf("Player", button("Pause"), button("Stop"))), whole);

		expect(after.elements.map((element) => element.id)).not.toContain(idOf(before, labelled("Play")));
		expect(idOf(after, labelled("Pause"))).toBe(3);
		expect(idOf(after, labelled("Stop"))).toBe(idOf(before, labelled("Stop")));
	});

	it("gives a control whose role changed a new id", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Form", { role: "AXStaticText", label: "Name" })), whole);

		const after = ids.assign(walk(windowOf("Form", { role: "AXTextField", label: "Name" })), whole);

		expect(idOf(after, labelled("Name"))).not.toBe(idOf(before, labelled("Name")));
	});

	it("keeps the id of an element whose value changed", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Form", field("draft", "Name"), text("3 items"))), whole);

		const after = ids.assign(walk(windowOf("Form", field("final", "Name"), text("4 items"))), whole);

		expect(after.elements.map((element) => element.id)).toEqual(before.elements.map((element) => element.id));
	});
});

describe("stable element ids #given a container is relabelled in place #when the window is read again #then what it holds keeps its ids", () => {
	it("keeps every id under a window whose title changed", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Untitled", button("Save"), group("Format", button("Bold")))), whole);

		const after = ids.assign(walk(windowOf("report.rtf", button("Save"), group("Format", button("Bold")))), whole);

		expect(idOf(after, labelled("report.rtf"))).not.toBe(idOf(before, labelled("Untitled")));
		for (const label of ["Save", "Format", "Bold"]) {
			expect(idOf(after, labelled(label))).toBe(idOf(before, labelled(label)));
		}
	});

	it("keeps the field of a list cell whose label follows what is typed into it", () => {
		const ids = new StableElementIds();
		const cell = (title: string): Spec => ({
			role: "AXCell",
			label: `Incomplete, ${title}`,
			children: [{ role: "AXCheckBox", label: "Incomplete" }, field(title)],
		});
		const before = ids.assign(walk(windowOf("Reminders", cell("Buy milk"), cell("Call home"))), whole);

		const after = ids.assign(walk(windowOf("Reminders", cell("Buy oat milk"), cell("Call home"))), whole);

		expect(idOf(after, valued("Buy oat milk"))).toBe(idOf(before, valued("Buy milk")));
		expect(idOf(after, labelled("Incomplete, Buy oat milk"))).not.toBe(
			idOf(before, labelled("Incomplete, Buy milk")),
		);
		expect(idOf(after, valued("Call home"))).toBe(idOf(before, valued("Call home")));
	});

	it("gives a relabelled container's children back their ids when its first label returns", () => {
		const ids = new StableElementIds();
		const first = ids.assign(walk(windowOf("Player", group("Paused", button("Seek")))), whole);
		ids.assign(walk(windowOf("Player", group("Playing", button("Seek")))), whole);

		const third = ids.assign(walk(windowOf("Player", group("Paused", button("Seek")))), whole);

		expect(third.elements.map((element) => element.id)).toEqual(first.elements.map((element) => element.id));
	});
});

describe("stable element ids #given a container that takes another's place #when it is not that container under a new label #then it holds its own", () => {
	it("numbers anew what a container of another role holds", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Doc", group("Tools", button("Bold")))), whole);

		const after = ids.assign(
			walk(windowOf("Doc", { role: "AXToolbar", label: "Bar", children: [button("Bold")] })),
			whole,
		);

		expect(idOf(after, labelled("Bold"))).not.toBe(idOf(before, labelled("Bold")));
	});

	it("gives a sheet that comes back as another closes what it held, not what the other held", () => {
		const ids = new StableElementIds();
		const open: Spec = { role: "AXSheet", label: "Open", children: [button("Choose"), button("Cancel")] };
		const save: Spec = { role: "AXSheet", label: "Save", children: [field("Untitled", "Name"), button("Cancel")] };
		const first = ids.assign(walk(windowOf("Doc"), open), whole);
		ids.assign(walk(windowOf("Doc")), whole);
		ids.assign(walk(windowOf("Doc"), save), whole);

		const again = ids.assign(walk(windowOf("Doc"), open), whole);

		expect(again.elements.map((element) => element.id)).toEqual(first.elements.map((element) => element.id));
	});

	it("leaves what an element past a cut holds to that element", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Doc", group("Format", button("Bold")))), whole);

		// A group now comes first, and the read stops before it reaches Format.
		ids.assign(walk(windowOf("Doc", group("Insert", button("Bold")))), { complete: false });
		const after = ids.assign(
			walk(windowOf("Doc", group("Insert", button("Bold")), group("Format", button("Bold")))),
			whole,
		);

		const format = after.elements.find(labelled("Format"));
		expect(format?.id).toBe(idOf(before, labelled("Format")));
		expect(format?.children).toEqual([idOf(before, labelled("Bold"))]);
	});
});

describe("stable element ids #given one container leaves as another arrives elsewhere #when the window is read again #then the newcomer inherits nothing", () => {
	it("numbers a row scrolled into view apart from the row scrolled out of it", () => {
		const ids = new StableElementIds();
		const file = (name: string): Spec => row(field(name), text("Plain Text"));
		const before = ids.assign(
			walk({ role: "AXOutline", label: "files", children: ["a", "b", "c"].map(file) }),
			whole,
		);

		const after = ids.assign(walk({ role: "AXOutline", label: "files", children: ["b", "c", "d"].map(file) }), whole);

		const issued = new Set(before.elements.map((element) => element.id));
		expect(idOf(after, valued("b"))).toBe(idOf(before, valued("b")));
		expect(idOf(after, valued("c"))).toBe(idOf(before, valued("c")));
		expect(issued.has(idOf(after, valued("d")))).toBe(false);
		// The row of "d" holds a "Plain Text" too: it is not the one the row of "a" held.
		const kinds = after.elements.filter(valued("Plain Text")).map((element) => element.id);
		expect(kinds.filter((id) => !issued.has(id))).toHaveLength(1);
	});

	it("numbers every row anew when a list shows other rows", () => {
		const ids = new StableElementIds();
		const file = (name: string): Spec => row(field(name));
		const before = ids.assign(walk({ role: "AXOutline", label: "files", children: ["a", "b"].map(file) }), whole);

		const after = ids.assign(walk({ role: "AXOutline", label: "files", children: ["x", "y"].map(file) }), whole);

		const issued = new Set(before.elements.map((element) => element.id));
		expect(after.elements.filter((element) => element.role !== "AXOutline").some(({ id }) => issued.has(id))).toBe(
			false,
		);
	});
});

describe("stable element ids #given rows and cells without labels #when a row above them goes #then each row is still the row of its text", () => {
	it("keeps the ids of the rows below a removed row, and of everything in them", () => {
		const ids = new StableElementIds();
		const file = (name: string): Spec => row({ role: "AXCell", children: [field(name)] }, text(`${name} modified`));
		const names = ["alpha.txt", "beta.txt", "gamma.txt", "delta.txt"];
		const before = ids.assign(walk({ role: "AXOutline", label: "files", children: names.map(file) }), whole);

		const after = ids.assign(
			walk({ role: "AXOutline", label: "files", children: names.filter((name) => name !== "beta.txt").map(file) }),
			whole,
		);

		const kept = new Map(before.elements.map((element) => [element.id, element] as const));
		for (const element of after.elements) {
			expect(kept.get(element.id)?.role).toBe(element.role);
			expect(kept.get(element.id)?.value).toBe(element.value);
		}
		expect(after.elements).toHaveLength(before.elements.length - 4);
	});

	it("keeps unlabelled siblings of one role apart by their order", () => {
		const ids = new StableElementIds();
		const before = ids.assign(walk(windowOf("Doc", button(null), button(null), button(null), button("Save"))), whole);

		const after = ids.assign(walk(windowOf("Doc", button("Share"), button(null), button(null), button(null))), whole);

		expect(after.elements.filter((element) => element.label === null).map((element) => element.id)).toEqual(
			before.elements.filter((element) => element.label === null).map((element) => element.id),
		);
	});
});

describe("stable element ids #given an element that went away #when it comes back #then it is the same element again", () => {
	it("gives a sheet that closed and opened again the ids it had", () => {
		const ids = new StableElementIds();
		const sheet: Spec = { role: "AXSheet", label: "Save", children: [field("Untitled", "Name"), button("Save")] };
		const open = ids.assign(walk(windowOf("Doc", button("Bold")), sheet), whole);
		ids.assign(walk(windowOf("Doc", button("Bold"))), whole);

		const reopened = ids.assign(walk(windowOf("Doc", button("Bold")), sheet), whole);

		expect(reopened.elements.map((element) => element.id)).toEqual(open.elements.map((element) => element.id));
	});

	it("forgets an element that stayed away for more reads than it remembers, and never reuses its id", () => {
		const ids = new StableElementIds();
		const first = ids.assign(walk(windowOf("Doc", button("Bold"), button("Italic"))), whole);
		const italic = idOf(first, labelled("Italic"));
		for (let read = 0; read < 40; read += 1) ids.assign(walk(windowOf("Doc", button("Bold"))), whole);

		const back = ids.assign(walk(windowOf("Doc", button("Bold"), button("Italic"))), whole);

		expect(idOf(back, labelled("Italic"))).toBeGreaterThan(italic);
	});
});

describe("stable element ids #given a read that stopped early #when the whole window is read after it #then the elements it did not reach kept their ids", () => {
	it("does not count an element past the cut as removed", () => {
		const ids = new StableElementIds();
		const full = walk(windowOf("Doc", button("Save"), button("Cancel"), button("Help")));
		const before = ids.assign(full, whole);

		const cut = ids.assign(walk(windowOf("Doc", button("Save"))), { complete: false });
		const after = ids.assign(walk(windowOf("Doc", button("Help"), button("Save"), button("Cancel"))), whole);

		expect(idOf(cut, labelled("Save"))).toBe(idOf(before, labelled("Save")));
		for (const label of ["Save", "Cancel", "Help"]) {
			expect(idOf(after, labelled(label))).toBe(idOf(before, labelled(label)));
		}
	});
});

describe("stable element ids #given a subtree read #when it is anchored at an observed element #then its elements have the ids the whole read gave them", () => {
	it("numbers the subtree's elements as the window read did, and a new one above them", () => {
		const ids = new StableElementIds();
		const toolbar = group("Format", button("Bold"), button("Italic"));
		const whole_ = ids.assign(walk(windowOf("Doc", button("Save"), toolbar)), whole);
		const anchor = whole_.anchors.get(idOf(whole_, labelled("Format")));

		const subtree = ids.assign(
			walk(group("Format", button("Underline"), button("Bold"), button("Italic"))),
			anchor === undefined ? whole : { complete: true, under: anchor },
		);

		for (const label of ["Format", "Bold", "Italic"]) {
			expect(idOf(subtree, labelled(label))).toBe(idOf(whole_, labelled(label)));
		}
		expect(idOf(subtree, labelled("Underline"))).toBe(5);
		// The subtree's walk starts at 0 again: its ids are still the window's.
		expect(subtree.walkIds.get(idOf(subtree, labelled("Format")))).toBe(0);
	});

	it("numbers a subtree anew when what is at the anchor is no longer that element", () => {
		const ids = new StableElementIds();
		const whole_ = ids.assign(walk(windowOf("Doc", group("Format", button("Bold")))), whole);
		const anchor = whole_.anchors.get(idOf(whole_, labelled("Format")));

		const subtree = ids.assign(
			walk(group("Layout", button("Bold"))),
			anchor === undefined ? whole : { complete: true, under: anchor },
		);

		const issued = new Set(whole_.elements.map((element) => element.id));
		expect(subtree.elements.some((element) => issued.has(element.id))).toBe(false);
	});
});

describe("stable element ids #given seeded random edits of one window #when it is read after each #then no id ever names another role or label", () => {
	it("holds over 300 reads: ids are unique in a read, map back to the walk, and keep their role and label", () => {
		let state = 20261205;
		const next = (count: number): number => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return (state >>> 16) % count;
		};
		const roles = ["AXButton", "AXGroup", "AXRow", "AXCell", "AXStaticText", "AXTextField"];
		const labels = [null, null, "Save", "Open", "Rows", "Name"];
		const make = (depth: number): Spec => ({
			role: roles[next(roles.length)] ?? "AXButton",
			label: labels[next(labels.length)] ?? null,
			value: next(3) === 0 ? `v${next(5)}` : null,
			children: depth >= 3 ? [] : Array.from({ length: next(4) }, () => make(depth + 1)),
		});
		const edit = (spec: Spec): Spec => {
			const children = [...(spec.children ?? [])].map((child) => (next(4) === 0 ? edit(child) : child));
			const choice = next(6);
			if (choice === 0 && children.length > 0) children.splice(next(children.length), 1);
			if (choice === 1) children.splice(next(children.length + 1), 0, make(2));
			if (choice === 2) return { ...spec, label: labels[next(labels.length)] ?? null, children };
			if (choice === 3) return { ...spec, value: `v${next(5)}`, children };
			return { ...spec, children };
		};
		const ids = new StableElementIds();
		const seen = new Map<number, string>();
		let tree: Spec = windowOf("Doc", make(0), make(0), make(0));
		for (let read = 0; read < 300; read += 1) {
			const walked = walk(tree);
			const assigned = ids.assign(walked, { complete: next(5) !== 0 });

			expect(new Set(assigned.elements.map((element) => element.id)).size).toBe(walked.length);
			assigned.elements.forEach((element, index) => {
				const identity = `${element.role}|${element.label ?? ""}`;
				expect(seen.get(element.id) ?? identity).toBe(identity);
				seen.set(element.id, identity);
				expect(assigned.walkIds.get(element.id)).toBe(walked[index]?.id);
				expect(assigned.stableIds.get(walked[index]?.id ?? -1)).toBe(element.id);
				expect(element.children).toEqual(
					(walked[index]?.children ?? []).map((child) => assigned.stableIds.get(child) ?? -1),
				);
			});
			tree = { ...edit(tree), role: "AXWindow" };
		}
	});
});
