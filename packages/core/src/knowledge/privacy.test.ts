import { describe, expect, it } from "bun:test";
import {
	HIDDEN_SECRET,
	Taint,
	chromeLabel,
	chromeTitle,
	isContentContainerRole,
	isControlRole,
	isSecureElement,
	markSecretContents,
	safeMenuPath,
	scopedLabel,
	unreadTexts,
	withoutSecret,
} from "./privacy.js";

const scope = (titles: readonly string[], taint = new Taint(), appName = "Notes") => ({ appName, titles, taint });

describe("chromeLabel #given a label that names a control #when filtered #then it is kept as written", () => {
	it.each(["Save…", "Save As...", "Don't Save", "New Folder", "저장", "Zoom In", "Heading 1", "Page 3", "Wi-Fi"])(
		"keeps %s",
		(label) => {
			expect(chromeLabel(label)).toBe(label);
		},
	);

	it("collapses whitespace around and inside a label", () => {
		expect(chromeLabel("  New   Folder ")).toBe("New Folder");
	});
});

describe("chromeLabel #given content shaped as a label #when filtered #then it is refused", () => {
	it.each([
		["an absolute path", "/Users/kim/Secret plan.txt"],
		["a home path", "~/Documents"],
		["a Windows path", "C:\\Users\\kim"],
		["a relative path", "Documents/taxes"],
		["a URL", "https://bank.example/login?u=1"],
		["a host", "www.example.com"],
		["a subdomain", "mail.example.co.kr"],
		["an e-mail address", "kim@example.com"],
		["a file name", "report-final.docx"],
		["a dotted file name", "budget.v2.xlsx"],
		["a card number", "4111 1111 1111 1111"],
		["a phone number", "010-1234-5678"],
		["a date", "2026-12-05"],
		["a time", "12:30 PM"],
		["a date picker's month", "2027-01"],
		["a date picker's time", "09:00"],
		["a date picker's time to the second", "09:00:30"],
		["a date picker's date and time", "2027-01-15 09:00"],
		["an alert naming a document", "Save changes to “Q4 plan”?"],
		["a quoted name", 'Delete "draft"'],
		["a sentence", "Remember to call the dentist before Friday noon"],
		["an over-long label", "A".repeat(49)],
		["two lines", "Buy milk\nCall mom"],
		["an empty label", ""],
		["blank space", "   "],
	])("refuses %s", (_what, label) => {
		expect(chromeLabel(label)).toBeUndefined();
	});

	it("refuses a missing label", () => {
		expect(chromeLabel(null)).toBeUndefined();
		expect(chromeLabel(undefined)).toBeUndefined();
	});
});

describe("chromeTitle #given a dialog title #when filtered #then only a short title of the app's own is kept", () => {
	it("keeps a sheet's own title and refuses one that reads as a sentence or a file", () => {
		expect(chromeTitle("Save")).toBe("Save");
		expect(chromeTitle("Go to Folder")).toBe("Go to Folder");
		expect(chromeTitle("Do you want to keep this")).toBeUndefined();
		expect(chromeTitle("Q4 plan.numbers")).toBeUndefined();
	});
});

describe("scopedLabel #given the window titles on screen #when a label repeats one #then it is refused", () => {
	it("refuses a label that is, holds or is part of a document title", () => {
		const titles = ["Wedding speech — Edited"];
		expect(scopedLabel("Wedding speech — Edited", scope(titles))).toBeUndefined();
		expect(scopedLabel("Close Wedding speech — Edited", scope(titles))).toBeUndefined();
		expect(scopedLabel("Wedding speech", scope(titles))).toBeUndefined();
		expect(scopedLabel("Share", scope(titles))).toBe("Share");
	});

	it("keeps a label equal to a window title that is only the app's name", () => {
		expect(scopedLabel("Reminders", scope(["Reminders"], new Taint(), "Reminders"))).toBe("Reminders");
	});

	it("refuses a label that only repeats the element's own value", () => {
		expect(scopedLabel("Helvetica Neue", scope([]), "Helvetica Neue")).toBeUndefined();
		expect(scopedLabel("Font", scope([]), "Helvetica Neue")).toBe("Font");
	});
});

describe("Taint #given text the agent typed or a file it named #when a label carries it #then the label is refused", () => {
	it("covers the literal, a label holding it and a cut-off piece of it", () => {
		const taint = new Taint();
		taint.add("Operation Bluebird");

		expect(taint.covers("Operation Bluebird")).toBe(true);
		expect(taint.covers("Open Operation Bluebird")).toBe(true);
		expect(taint.covers("operation  bluebird")).toBe(true);
		expect(taint.covers("Operation Blu…")).toBe(true);
		expect(taint.covers("Share")).toBe(false);
	});

	it("covers a file's name with and without its extension, and the folders on its path", () => {
		const taint = new Taint();
		taint.addPath("/Users/kim/Clients/Wedding speech.pages");

		expect(taint.covers("Wedding speech")).toBe(true);
		expect(taint.covers("Wedding speech.pages")).toBe(true);
		expect(taint.covers("Clients")).toBe(true);
		expect(taint.covers("Share")).toBe(false);
	});

	it("does not let a one- or two-letter literal refuse every label that holds those letters", () => {
		const taint = new Taint();
		taint.add("ok");

		expect(taint.covers("Look Up")).toBe(false);
		expect(taint.covers("OK")).toBe(true);
	});

	it("makes scopedLabel refuse a tainted label", () => {
		const taint = new Taint();
		taint.add("Operation Bluebird");

		expect(scopedLabel("Operation Bluebird", scope([], taint))).toBeUndefined();
	});
});

describe("withoutSecret #given a web field that repeats its value inside #when shown #then neither copy is", () => {
	const node = (id: number, role: string, label: string | null, value: string | null, children: number[] = []) => ({
		id,
		role,
		label,
		value,
		children,
	});

	it("hides the text of the field and of everything inside it, and nothing beside it", () => {
		const tree = [
			node(0, "AXGroup", null, null, [1, 4]),
			node(1, "AXTextField", "Access token", "abc123", [2]),
			node(2, "AXGroup", null, null, [3]),
			node(3, "AXStaticText", "abc123", "abc123"),
			node(4, "AXTextField", "City", "Seoul"),
		];
		const shown = markSecretContents(tree).map(withoutSecret);
		expect(JSON.stringify(shown)).not.toContain("abc123");
		expect(shown[1]).toMatchObject({ label: "Access token", value: HIDDEN_SECRET });
		expect(shown[4]).toEqual(node(4, "AXTextField", "City", "Seoul"));
	});

	it("hides a part of such a field that is read on its own, and still names a button in it", () => {
		const part = [node(0, "AXGroup", null, null, [1, 2]), node(1, "AXStaticText", "abc123", "abc123")];
		const show = node(2, "AXButton", "Show", null);
		const shown = markSecretContents([...part, show], {
			before: [node(7, "AXTextField", "Access token", "abc123")],
			chosen: 7,
			sameIds: true,
		}).map(withoutSecret);
		expect(JSON.stringify(shown)).not.toContain("abc123");
		expect(shown[2]).toMatchObject({ ...show, secure: true });
	});

	it("still shows an empty field as empty", () => {
		expect(withoutSecret(node(1, "AXTextField", "Password", "")).value).toBe("");
		expect(withoutSecret(node(1, "AXTextField", "Password", null)).value).toBeNull();
	});
});

describe("markSecretContents #given fields without a label beside loose captions #when marked #then only the field its own caption names a secret is hidden", () => {
	type Box = readonly [x: number, y: number, width: number, height: number];
	const at = (id: number, role: string, label: string | null, value: string | null, [x, y, width, height]: Box) => ({
		id,
		role,
		label,
		value,
		frame: { x, y, width, height },
		children: [] as number[],
	});
	const text = (id: number, value: string, box: Box) => at(id, "AXStaticText", null, value, box);
	const field = (id: number, value: string, box: Box, label: string | null = null) =>
		at(id, "AXTextField", label, value, box);
	const hidden = (elements: ReturnType<typeof at>[]) =>
		markSecretContents(elements)
			.map(withoutSecret)
			.filter((element) => element.value === HIDDEN_SECRET)
			.map((element) => element.id);

	it("matches the full reach of captions across negative and positive rows regardless of walk order", () => {
		const rows = Array.from({ length: 140 }, (_, i) => {
			const y = (i - 70) * 101;
			const name = i % 3 === 0 ? "Password" : "City";
			return [text(i * 2, name, [10, y - 40, 90, 16]), field(i * 2 + 1, "value", [10, y, 120, 24])];
		}).flat();
		const ids = Array.from({ length: 47 }, (_, i) => i * 6 + 1);
		expect(hidden(rows)).toEqual(ids);
		expect(hidden([...rows].reverse())).toEqual([...ids].reverse());
	});

	it("keeps a very tall shared label and ignores distant rows on a large form", () => {
		const distant = Array.from({ length: 100 }, (_, i) => {
			const y = 4000 + i * 80;
			return [text(10 + i * 2, "City", [0, y, 60, 18]), field(11 + i * 2, "a", [80, y, 140, 24])];
		}).flat();
		const group = [
			text(1, "Password", [0, -600, 280, 240]),
			field(2, "x", [0, 0, 100, 24]),
			field(3, "y", [180, 0, 100, 24]),
		];
		expect(hidden([...distant, ...group])).toEqual([2, 3]);
		expect(hidden([...group, ...distant, field(4, "other", [0, Number.NaN, 100, -1])])).toEqual([2, 3]);
	});

	it("reads captions to the left, row by row, at any scale", () => {
		for (const scale of [1, 2]) {
			const box = (x: number, y: number, width: number, height: number): Box => [
				x * scale,
				y * scale,
				width * scale,
				height * scale,
			];
			expect(
				hidden([
					text(0, "Account", box(20, 22, 60, 16)),
					field(1, "ana", box(160, 18, 200, 24)),
					text(2, "API Key:", box(20, 54, 60, 16)),
					field(3, "abc123", box(160, 50, 200, 24)),
					text(4, "City", box(20, 86, 60, 16)),
					field(5, "Seoul", box(160, 82, 200, 24)),
				]),
			).toEqual([3]);
		}
	});

	it("reads captions right above, in one column and in two", () => {
		expect(
			hidden([
				text(0, "사용자", [20, 10, 60, 16]),
				field(1, "ana", [20, 30, 200, 24]),
				text(2, "비밀번호", [20, 64, 60, 16]),
				field(3, "abc123", [20, 84, 200, 24]),
				text(4, "Token", [240, 10, 60, 16]),
				field(5, "t-1", [240, 30, 200, 24]),
				field(6, "note", [240, 84, 200, 24]),
			]),
		).toEqual([3, 5]);
	});

	it("takes the caption on the field's line over a heading above it, and a sign without a letter for none", () => {
		const heading = text(0, "Password settings", [20, 0, 200, 16]);
		expect(hidden([heading, text(1, "User", [20, 24, 40, 16]), field(2, "ana", [70, 20, 200, 24])])).toEqual([]);
		expect(hidden([heading, text(1, "*", [20, 24, 8, 16]), field(2, "abc123", [32, 20, 200, 24])])).toEqual([2]);
	});

	it("never takes the caption of the next column's field, however the rows line up", () => {
		for (let drift = -14; drift <= 14; drift += 1) {
			expect([
				drift,
				hidden([
					text(0, "City", [20, 110 + drift, 110, 17]),
					field(1, "Seoul", [140, 106 + drift, 170, 24]),
					text(2, "비밀번호", [340, 73, 110, 17]),
					field(3, "abc123", [340, 94, 170, 24]),
				]),
			]).toEqual([drift, [3]]);
			expect([
				drift,
				hidden([
					text(0, "Password", [20, 110 + drift, 110, 17]),
					field(1, "abc123", [140, 106 + drift, 170, 24]),
					text(2, "City", [340, 73, 110, 17]),
					field(3, "Seoul", [340, 94, 170, 24]),
					field(4, "lone", [340, 106 + drift + 60, 170, 24]),
				]),
			]).toEqual([drift, [1]]);
		}
		expect(
			hidden([
				text(0, "Password", [20, 24, 60, 16]),
				field(1, "abc123", [90, 20, 170, 24]),
				field(2, "search", [320, 20, 170, 24]),
			]),
		).toEqual([1]);
	});

	it("hides every box of a code, under or beside its caption, whatever the boxes repeat inside", () => {
		for (const [count, width, height, gap] of [
			[4, 32, 24, 8],
			[6, 44, 44, 12],
			[8, 40, 40, 10],
		] as const) {
			const ids = Array.from({ length: count }, (_, index) => index + 1);
			for (const caption of [
				text(0, "Verification code", [20, 40 + height / 2 - 8, 120, 16]),
				text(0, "Verification code", [150, 18, 120, 16]),
			]) {
				const boxes = ids.map((id) => ({
					...field(id, String(id), [150 + (id - 1) * (width + gap), 40, width, height]),
					children: [id + 100],
				}));
				const echoes = ids.map((id) => text(id + 100, `x${id}`, [160 + (id - 1) * (width + gap), 44, 12, 16]));
				expect(hidden([caption, ...boxes, ...echoes])).toEqual([...ids, ...ids.map((id) => id + 100)]);
			}
		}
	});

	it("reads a caption to the right of its field and right below it", () => {
		const secret = field(1, "abc123", [20, 20, 200, 24]);
		for (const box of [
			[232, 24, 60, 16],
			[20, 50, 60, 16],
		] as const) {
			expect(hidden([secret, text(2, "API Key", box)])).toEqual([1]);
			expect(hidden([secret, text(2, "City", box)])).toEqual([]);
		}
		expect(
			hidden([
				field(1, "abc123", [20, 20, 200, 24]),
				text(2, "PIN", [20, 50, 60, 16]),
				field(3, "Seoul", [20, 90, 200, 24]),
				text(4, "City", [20, 120, 60, 16]),
				field(5, "minji", [20, 160, 200, 24]),
				text(6, "User", [20, 190, 60, 16]),
			]),
		).toEqual([1]);
	});

	it("tells a form with its names above the fields from one with its names below", () => {
		for (const [near, far] of [
			[2, 8],
			[4, 12],
			[6, 24],
			[8, 40],
		] as const) {
			const step = 24 + near + 16 + far;
			const rows = [0, 1, 2].map((row) => 100 + row * step);
			const names = ["User", "Password", "City"];
			for (const side of ["above", "below"] as const) {
				const form = rows.flatMap((y, row) => [
					field(row * 2, `value ${row}`, [20, y, 200, 24]),
					text(row * 2 + 1, names[row] ?? "", [20, side === "above" ? y - near - 16 : y + 24 + near, 60, 16]),
				]);
				expect([side, near, far, hidden(form)]).toEqual([side, near, far, [2]]);
			}
		}
	});

	it("settles a long form with its names below the fields", () => {
		const form = Array.from({ length: 200 }, (_, row) => [
			field(row * 2, "value", [20, row * 50, 200, 24]),
			text(row * 2 + 1, row === 150 ? "Password" : `Name ${row}`, [20, row * 50 + 26, 80, 16]),
		]).flat();
		expect(hidden(form)).toEqual([300]);
	});

	it("tells the names of a dense form apart by which field each is nearer to", () => {
		for (const [near, far] of [
			[6, 10],
			[8, 12],
		] as const) {
			const names = ["User", "Password", "City"];
			for (const side of ["above", "below"] as const) {
				const form = names.flatMap((name, row) => {
					const y = 100 + row * (40 + near + far);
					return [
						field(row * 2, `value ${row}`, [20, y, 200, 24]),
						text(row * 2 + 1, name, [20, side === "above" ? y - near - 16 : y + 24 + near, 60, 16]),
					];
				});
				expect([side, near, far, hidden(form)]).toEqual([side, near, far, [2]]);
			}
		}
	});

	it("hides both fields a secret name stands between when neither has another name", () => {
		const search = field(1, "news", [20, 20, 200, 24]);
		const secret = field(3, "abc123", [20, 76, 200, 24]);
		expect(hidden([search, text(2, "Password", [20, 50, 60, 16]), secret])).toEqual([1, 3]);
		const named = text(4, "Search", [20, 0, 60, 16]);
		expect(hidden([named, search, text(2, "Password", [20, 50, 60, 16]), secret])).toEqual([3]);
	});

	it("takes two short fields side by side with a name below each for two fields, not a code", () => {
		const [left, right] = [
			[20, 20, 80, 24],
			[112, 20, 80, 24],
		] as const;
		const under = (id: number, name: string, x: number) => text(id, name, [x, 48, 60, 16]);
		const pair = [field(1, "one", left), field(2, "two", right)];
		expect(hidden([...pair, under(3, "Expiry", 20), under(4, "CVV", 112)])).toEqual([2]);
		expect(hidden([...pair, under(3, "CVV", 20), under(4, "Expiry", 112)])).toEqual([1]);
		expect(hidden([field(1, "12/29", left, "Expiry"), field(2, "876", right), under(4, "CVV", 112)])).toEqual([2]);
	});

	it("hides every box of a code whose one caption stands below the middle of the row", () => {
		const boxes = [1, 2, 3, 4].map((id) => field(id, String(id), [id * 40, 40, 32, 24]));
		expect(hidden([...boxes, text(9, "PIN", [122, 68, 28, 16])])).toEqual([1, 2, 3, 4]);
	});

	it("keeps a field hidden in a read of a part that shows only a hint beside it", () => {
		const group = { ...at(2, "AXGroup", null, null, [20, 20, 300, 24]), children: [3, 4] };
		const secret = field(3, "abc123", [20, 20, 200, 24]);
		const hint = text(4, "Required", [228, 24, 60, 16]);
		const before = markSecretContents([text(1, "API Key", [20, 0, 60, 16]), group, secret, hint]);
		expect(before.filter(isSecureElement).map(({ id }) => id)).toEqual([3]);
		const kept = markSecretContents([group, secret, hint], { before, chosen: 2, sameIds: true });
		expect(kept.filter(isSecureElement).map(({ id }) => id)).toEqual([3]);
		const again = [
			{ ...group, id: 0, children: [1, 2] },
			{ ...secret, id: 1 },
			{ ...hint, id: 2 },
		];
		const rebased = markSecretContents(again, { before, chosen: 2, sameIds: false });
		expect(rebased.filter(isSecureElement).map(({ id }) => id)).toEqual([1]);
	});

	it("reads a caption its app reports as both label and value once, and past a hint beside the field", () => {
		const secret = field(1, "123456", [20, 20, 200, 24]);
		const twice = at(2, "AXStaticText", "One time code", "One time code", [20, 48, 100, 16]);
		expect(hidden([secret, twice])).toEqual([1]);
		expect(hidden([secret, text(3, "Required", [228, 24, 60, 16]), twice])).toEqual([1]);
	});

	it("reads names that hold a word of advice as names", () => {
		for (const name of ["Your API key", "Your PIN", "Password reset token", "Reset code token"]) {
			expect([name, hidden([field(1, "abc123", [20, 20, 200, 24]), text(2, name, [20, 48, 140, 16])])]).toEqual([
				name,
				[1],
			]);
		}
	});

	it("keeps a box hidden in a read of a part when only the name of the box before it is left", () => {
		const group = { ...at(1, "AXGroup", null, null, [20, 20, 172, 24]), children: [2, 3] };
		const pair = [field(2, "12/29", [20, 20, 80, 24], "Expiry"), field(3, "876", [112, 20, 80, 24])];
		const before = markSecretContents([group, ...pair, text(4, "CVV", [112, 48, 60, 16])]);
		expect(before.filter(isSecureElement).map(({ id }) => id)).toEqual([3]);
		const part = markSecretContents([group, ...pair], { before, chosen: 1, sameIds: true });
		expect(part.filter(isSecureElement).map(({ id }) => id)).toEqual([3]);
	});

	it("reads names to the right of fields in two columns", () => {
		const names = [
			["User", "Password"],
			["PIN", "City"],
		];
		const form = names.flatMap((row, line) =>
			row.flatMap((name, column) => [
				field(line * 4 + column * 2, "value", [20 + column * 200, 20 + line * 40, 100, 24]),
				text(line * 4 + column * 2 + 1, name, [126 + column * 200, 24 + line * 40, 60, 16]),
			]),
		);
		expect(hidden(form)).toEqual([2, 4]);
	});

	it("reads the name to the right of a field or below it under the heading of the form", () => {
		const heading = text(9, "Sign in", [20, -8, 80, 22]);
		const secret = field(1, "abc123", [20, 24, 200, 24]);
		const next = [
			field(3, "Seoul", [20, 90, 200, 24]),
			text(4, "City", [20, 118, 60, 16]),
			field(5, "minji", [20, 156, 200, 24]),
			text(6, "User", [20, 184, 60, 16]),
		];
		expect(hidden([heading, secret, text(2, "PIN", [224, 28, 40, 16])])).toEqual([1]);
		expect(hidden([heading, secret, text(2, "PIN", [20, 52, 40, 16]), ...next])).toEqual([1]);
	});

	it("shares the name of a code's first box under a heading over the whole row", () => {
		const heading = text(20, "Two-factor authentication", [20, 10, 260, 16]);
		const boxes = (label: string | null) =>
			[1, 2, 3, 4, 5, 6].map((id) => field(id, String(id), [id * 44 - 24, 32, 36, 40], id === 1 ? label : null));
		expect(hidden([heading, ...boxes("Verification code")])).toEqual([1, 2, 3, 4, 5, 6]);
		const below = text(21, "Verification code", [20, 76, 120, 16]);
		expect(hidden([heading, ...boxes(null), below])).toEqual([1, 2, 3, 4, 5, 6]);
		expect(hidden([heading, ...boxes(null)])).toEqual([]);
		const short = text(22, "Sign in", [20, 10, 70, 16]);
		expect(hidden([short, text(23, "PIN", [-20, 44, 30, 16]), ...boxes(null)])).toEqual([1, 2, 3, 4, 5, 6]);
	});

	it("keeps a field hidden in a part that still shows the heading it was hidden under", () => {
		const group = { ...at(1, "AXGroup", null, null, [20, 0, 300, 60]), children: [2, 3] };
		const heading = text(2, "Sign in", [20, 0, 80, 14]);
		const secret = field(3, "abc123", [20, 24, 200, 24]);
		const before = markSecretContents([group, heading, secret, text(4, "PIN", [20, 52, 40, 16])]);
		expect(before.filter(isSecureElement).map(({ id }) => id)).toEqual([3]);
		const part = markSecretContents([group, heading, secret], { before, chosen: 1, sameIds: true });
		expect(part.filter(isSecureElement).map(({ id }) => id)).toEqual([3]);
		const again = [
			{ ...group, id: 0, children: [1, 2] },
			{ ...heading, id: 1 },
			{ ...secret, id: 2 },
		];
		const rebased = markSecretContents(again, { before, chosen: 1, sameIds: false });
		expect(rebased.filter(isSecureElement).map(({ id }) => id)).toEqual([2]);
	});

	it("gives each of two fields the caption that runs along it, though the longer reaches over both", () => {
		const pair = [field(1, "12/29", [20, 44, 80, 24]), field(2, "876", [112, 44, 80, 24])];
		const names = [text(3, "Expiration date", [20, 24, 100, 16]), text(4, "CVV", [136, 24, 32, 16])];
		expect(hidden([...pair, ...names])).toEqual([2]);
		expect(hidden([...pair, ...names].reverse())).toEqual([2]);
	});

	it("leaves the caption that repeats a field's own label to that field", () => {
		const form = [
			field(1, "ana", [20, 20, 100, 24], "User"),
			text(2, "User", [126, 24, 60, 16]),
			field(3, "1234", [220, 20, 100, 24]),
			text(4, "PIN", [326, 24, 60, 16]),
		];
		expect(hidden(form)).toEqual([3]);
		expect(hidden([...form].reverse())).toEqual([3]);
	});

	it("reads a form with its names above the fields though each stands closer to the field before", () => {
		const names = ["User", "Password", "City", "PIN"];
		const form = names.flatMap((name, row) => [
			text(row * 2, name, [20, 20 + row * 56, 80, 16]),
			field(row * 2 + 1, "value", [20, 46 + row * 56, 200, 24]),
		]);
		expect(hidden(form)).toEqual([3, 7]);
		expect(hidden([...form].reverse())).toEqual([7, 3]);
		const labelled = form.map((element) => (element.id === 5 ? { ...element, label: "City" } : element));
		expect(hidden(labelled)).toEqual([3, 7]);
		for (const hint of ["Optional", "Required", "At least 8 characters", "필수"]) {
			expect([hint, hidden([...form, text(9, hint, [20, 240, 60, 12])])]).toEqual([hint, [3, 7]]);
		}
	});

	it("counts the rows of a form by each distance its names stand at", () => {
		const rows = [
			["User", 20, 1],
			["Password", 75, 2],
			["City", 131, 3],
			["Team", 188, 3],
		] as const;
		const form = rows.flatMap(([name, y, near], row) => [
			field(row * 2 + 1, "value", [20, y, 200, 24]),
			text(row * 2 + 2, name, [20, y + 24 + near, 80, 16]),
		]);
		expect(hidden(form)).toEqual([3]);
		expect(hidden([...form].reverse())).toEqual([3]);
	});

	it("keeps a secret with its name above hidden whatever stands under the last field", () => {
		const helps = ["Minimum 8 characters", "최소 8자", "Too short", "Strong", "Caps Lock is on", "Edit"];
		const gaps = [2, 6, 10];
		for (const first of [...gaps, undefined]) {
			for (const [row, near, under] of gaps.flatMap((a) =>
				gaps.flatMap((b) => gaps.map((c) => [a, b, c] as const)),
			)) {
				const top = 68 + row + 16 + near;
				for (const [index, help] of helps.entries()) {
					const height = index % 2 === 0 ? 14 : 16;
					const form = [
						...(first === undefined ? [] : [text(1, "Email", [20, 44 - first - 16, 80, 16])]),
						field(2, "ana@example.com", [20, 44, 200, 24]),
						text(3, "Password", [20, 68 + row, 88, 16]),
						field(4, "abc123", [20, top, 200, 24]),
						text(5, help, [20, top + 24 + under, 125, height]),
					];
					for (const order of [form, [...form].reverse()]) {
						expect({ first, row, near, under, help, hidden: hidden(order).includes(4) }).toMatchObject({
							hidden: true,
						});
					}
				}
			}
		}
	});

	it("hides the field that confirms a labelled secret, close under it or beside it", () => {
		for (const [name, confirm] of [
			["Password", "Confirm password"],
			["New PIN", "Confirm new PIN"],
		] as const) {
			const first = field(1, "abc123", [20, 20, 200, 24], name);
			const form = [first, text(2, confirm, [20, 50, 170, 16]), field(3, "abc123", [20, 74, 200, 24])];
			expect(hidden(form)).toEqual([1, 3]);
			expect(hidden([...form].reverse())).toEqual([3, 1]);
		}
		const twice = [
			field(1, "abc123", [20, 20, 200, 24], "New password"),
			text(2, "New password", [20, 47, 84, 14]),
			field(3, "abc123", [20, 69, 200, 24]),
		];
		expect(hidden(twice)).toEqual([1, 3]);
		for (const offset of [0, 1, 2, 4]) {
			const wide = text(1, "New password", [20, 20, 420, 16]);
			const pair = [
				field(2, "abc123", [20, 40, 200, 24], "New password"),
				field(3, "abc123", [230, 40 + offset, 200, 24]),
			];
			expect([offset, hidden([wide, ...pair])]).toEqual([offset, [2, 3]]);
		}
	});

	it("takes two short fields for two when one is named by its label and one by the text below", () => {
		const right = field(2, "94107", [112, 20, 80, 24]);
		for (const [label, below, expected] of [
			["CVV", "ZIP", [1]],
			["Expiry", "CVV", [2]],
		] as const) {
			const named = [field(1, "one", [20, 20, 80, 24], label), right, text(3, below, [112, 48, 60, 16])];
			expect(hidden(named)).toEqual([...expected]);
		}
	});

	it("matches names below two fields the same way in whatever order the app lists them", () => {
		const pair = [field(1, "Seoul", [20, 20, 200, 24]), field(2, "abc123", [230, 20, 200, 24])];
		const names = [text(3, "City", [20, 48, 215, 16]), text(4, "Password", [230, 48, 200, 16])];
		expect(hidden([...pair, ...names])).toEqual([2]);
		expect(hidden([...names, ...pair].reverse())).toEqual([2]);
	});

	it("gives a caption below two fields to the one it stands under", () => {
		const pair = [field(1, "minji", [20, 20, 200, 24]), field(2, "abc123", [230, 20, 200, 24])];
		expect(hidden([...pair, text(3, "Password", [210, 48, 220, 16])])).toEqual([2]);
	});

	it("gives a caption to one field only, and to all of those side by side under it", () => {
		const password = text(0, "Password", [20, 24, 60, 16]);
		const beside = field(1, "abc123", [90, 20, 200, 24]);
		expect(hidden([password, beside, field(2, "a note", [20, 50, 400, 24])])).toEqual([1]);
		expect(hidden([password, field(1, "abc123", [20, 44, 200, 24]), field(2, "note", [20, 74, 200, 24])])).toEqual([
			1,
		]);
		expect(
			hidden([
				text(0, "User", [20, 24, 40, 16]),
				field(1, "ana", [90, 20, 100, 24]),
				text(2, "Password", [200, 24, 60, 16]),
				field(3, "abc123", [270, 20, 100, 24]),
			]),
		).toEqual([3]);
		const wide = text(0, "New password", [20, 20, 420, 16]);
		expect(hidden([wide, field(1, "abc123", [20, 40, 200, 24]), field(2, "abc123", [230, 41, 200, 24])])).toEqual([
			1, 2,
		]);
	});

	it("takes no link, hint or sentence beside or under a field for its name", () => {
		const mail = field(1, "ana@example.com", [20, 20, 200, 24]);
		const link = { ...at(2, "AXLink", "Forgot password", null, [20, 50, 120, 16]), children: [3] };
		expect(hidden([mail, link, text(3, "Forgot password", [20, 50, 120, 16])])).toEqual([]);
		for (const hint of [
			"Forgot password?",
			"We never ask for your password by mail",
			"Not your password.",
			"Use your password",
			"At least 8 password characters",
			"忘记密码？",
			"비밀번호를 입력하세요",
		]) {
			expect([hint, hidden([mail, text(2, hint, [20, 50, 260, 16])])]).toEqual([hint, []]);
		}
	});

	it("shares the label of a code's first box, and lets no text after the last box unhide it", () => {
		const boxes = [1, 2, 3, 4].map((id) =>
			field(id, String(id), [110 + id * 40, 40, 32, 24], id === 1 ? "Verification code" : null),
		);
		expect(hidden([...boxes, text(9, "Resend", [310, 44, 50, 16])])).toEqual([1, 2, 3, 4]);
	});

	it("takes no text inside another field for a caption", () => {
		for (const echo of [
			[20, 44, 200, 16],
			[24, 44, 44, 16],
		] as const) {
			expect(
				hidden([
					text(0, "User", [20, 20, 60, 16]),
					{ ...field(1, "alice", [20, 40, 200, 24]), children: [2] },
					text(2, "alice", echo),
					text(3, "API Key", [240, 20, 80, 16]),
					field(4, "abc123", [240, 40, 200, 24]),
				]),
			).toEqual([4]);
		}
	});

	it("hides a part of the window whose earlier read is no longer known", () => {
		const part = { before: [], chosen: 9, sameIds: false };
		const [shown] = markSecretContents([field(1, "abc123", [90, 20, 200, 24])], part).map(withoutSecret);
		expect(shown).toMatchObject({ value: HIDDEN_SECRET });
	});

	it("keeps the mark of an earlier read only while the field's caption is not in this one", () => {
		const before = [
			at(9, "AXGroup", null, null, [90, 20, 200, 24]),
			{ ...field(1, "abc123", [90, 20, 200, 24]), secure: true as const },
		];
		const shown = (elements: (ReturnType<typeof at> & { secure?: true })[]) =>
			markSecretContents(elements, { before, chosen: 9, sameIds: true }).map((element) => element.secure === true);
		const again = { ...field(1, "abc123", [90, 20, 200, 24]), children: [2] };
		expect(shown([again, text(2, "abc123", [94, 24, 60, 16])])).toEqual([true, true]);
		expect(shown([text(0, "City", [20, 24, 60, 16]), field(1, "Seoul", [90, 20, 200, 24])])).toEqual([false, false]);
		expect(shown([field(5, "Seoul", [90, 20, 200, 24])])).toEqual([false]);
	});

	it("leaves a field with a label of its own, a far one and a document that mentions a password", () => {
		expect(
			hidden([
				text(0, "Password", [20, 24, 60, 16]),
				field(1, "Seoul", [90, 20, 200, 24], "City"),
				field(2, "far", [900, 20, 200, 24]),
				field(3, "below", [20, 200, 200, 24]),
				{ ...at(4, "AXTextArea", null, "my password list", [0, 300, 600, 400]), children: [5] },
				text(5, "password", [10, 310, 60, 16]),
			]),
		).toEqual([]);
	});

	it("hides what a captioned field repeats inside it", () => {
		const outer = { ...field(1, "abc123", [90, 20, 200, 24]), children: [2] };
		const tree = [text(0, "Password", [20, 24, 60, 16]), outer, text(2, "abc123", [94, 24, 60, 16])];
		expect(JSON.stringify(markSecretContents(tree).map(withoutSecret))).not.toContain("abc123");
	});
});

describe("isSecureElement #given a field that holds a secret #when classified #then it is secure whatever it is called", () => {
	const field = (role: string, label: string | null, secure?: true) => ({
		role,
		label,
		...(secure === undefined ? {} : { secure }),
	});

	it("takes the walk's own flag, a secure role and a secret-sounding entry field", () => {
		expect(isSecureElement(field("AXTextField", "Name", true))).toBe(true);
		expect(isSecureElement(field("AXSecureTextField", null))).toBe(true);
		expect(isSecureElement(field("AXTextField", "Password"))).toBe(true);
		expect(isSecureElement(field("AXTextField", "비밀번호"))).toBe(true);
		expect(isSecureElement(field("AXTextField", "Verification code"))).toBe(true);
	});

	it("reads a caption however its words are joined, and not a word that only starts alike", () => {
		for (const label of [
			"API-Key",
			"API\u00a0Key",
			"api_key",
			"apiKey",
			"Security-code",
			"One-time login code",
			"One-time authentication code",
			"oneTimeCode",
			"one_time_pin",
			"One-time pass",
			"pin_code",
			"otp_code",
			"cardPinCode",
			"one_time_passwd",
			"passwd",
			"db_pwd",
			"ATMPinCode",
			"SIMPINCode",
			"ATMPIN",
			"SMSOTP",
			"TOTP",
			"userPin",
			"Pass-code",
			"Tokenization key",
			"인증 코드",
			"보안코드",
			"验证码",
			"access_token",
			"비밀 번호",
		]) {
			expect([label, isSecureElement(field("AXTextField", label))]).toEqual([label, true]);
		}
		for (const label of [
			"Tokenizer name",
			"One-time payment",
			"One-time shipping",
			"One-time passenger",
			"Spin code",
			"Shipping address",
			"Country code",
		]) {
			expect([label, isSecureElement(field("AXTextField", label))]).toEqual([label, false]);
		}
	});

	it("leaves an ordinary field and a button that only mentions a password", () => {
		expect(isSecureElement(field("AXTextField", "Search"))).toBe(false);
		expect(isSecureElement(field("AXTextField", "Meeting time"))).toBe(false);
		expect(isSecureElement(field("AXButton", "Show Password"))).toBe(false);
	});

	for (const label of ["One-time code", "One time code", "패스워드", "密码", "パスワード"]) {
		it(`recognizes the credential label ${label} on a plain text field`, () => {
			expect(isSecureElement(field("AXTextField", label))).toBe(true);
		});
	}
});

describe("roles #given an element's role #when classified #then controls and content holders are told apart", () => {
	it("counts what a person operates as a control", () => {
		for (const role of ["AXButton", "AXCheckBox", "AXPopUpButton", "AXTextField", "AXRadioButton", "AXSlider"]) {
			expect(isControlRole(role)).toBe(true);
		}
	});

	it("counts no text, row or menu item as a control", () => {
		for (const role of ["AXStaticText", "AXRow", "AXCell", "AXImage", "AXMenuItem", "AXLink", "AXGroup"]) {
			expect(isControlRole(role)).toBe(false);
		}
	});

	it("names the roles whose descendants are a person's content", () => {
		for (const role of ["AXRow", "AXCell", "AXTable", "AXOutline", "AXList", "AXWebArea", "AXTextArea"]) {
			expect(isContentContainerRole(role)).toBe(true);
		}
		expect(isContentContainerRole("AXToolbar")).toBe(false);
	});
});

describe("safeMenuPath #given a menu path an agent ran #when filtered #then menus that list a person's things are refused", () => {
	it("keeps a command path", () => {
		expect(safeMenuPath(["File", "Export…"])).toEqual(["File", "Export…"]);
		expect(safeMenuPath(["Edit", "Paste"])).toEqual(["Edit", "Paste"]);
	});

	it.each([
		["a recent document", ["File", "Open Recent", "Q4 plan.numbers"]],
		["anything under Open Recent", ["File", "Open Recent", "Clear Menu"]],
		["a visited page", ["History", "Example Bank Sign in"]],
		["a bookmark", ["Bookmarks", "Favorites", "Payroll"]],
		["an open document", ["Window", "Wedding speech"]],
		["a path segment that is a file", ["File", "notes.txt"]],
		["an empty path", []],
	])("refuses %s", (_what, path) => {
		expect(safeMenuPath(path)).toBeUndefined();
	});
});

describe("texts an image shows that the window's elements do not account for", () => {
	const at = (
		role: string,
		label: string | null,
		value: string | null,
		frame: readonly number[],
		children: number[] = [],
	) => ({
		role,
		label,
		value,
		frame: { x: frame[0] ?? 0, y: frame[1] ?? 0, width: frame[2] ?? 0, height: frame[3] ?? 0 },
		children,
	});
	const line = (text: string, x: number, y: number, width: number) => ({ text, box: { x, y, width, height: 16 } });

	it("keeps a line read across a caption and its field, and a title the window lists, not a text that repeats it", () => {
		const elements = [
			at("AXWindow", "Password", null, [0, 0, 600, 400], [1]),
			at("AXStaticText", null, "Password", [260, 8, 80, 18]),
			at("AXGroup", "Form", null, [0, 40, 600, 360], [2]),
			at("AXStaticText", null, "API key", [20, 60, 60, 16]),
			at("AXTextField", null, "abc123", [90, 56, 200, 24]),
		];
		const seen = [line("Password", 265, 9, 66), line("API key abc123", 20, 60, 120), line("Password", 20, 200, 60)];
		expect(unreadTexts(seen, elements)).toEqual([line("Password", 20, 200, 60)]);
	});

	it("takes neither an empty page, a cut-off window nor a button over a corner, however often read, for the text", () => {
		const seen = [line("Password abc123", 20, 60, 200)];
		const button = at("AXButton", "Show", null, [20, 56, 50, 24]);
		for (const elements of [
			[at("AXWebArea", "Sign in", null, [0, 0, 600, 400])],
			[at("AXWindow", "Sign in", null, [0, 0, 600, 400])],
			[at("AXGroup", "Form", null, [0, 40, 600, 360])],
			[button, button, button],
		]) {
			expect(unreadTexts(seen, elements)).toEqual(seen);
		}
	});
});
