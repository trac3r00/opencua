import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import { isSecureElement, markSecretContents } from "./privacy.js";

const SECRET_NAMES = ["Password", "API key", "PIN", "비밀번호", "Your PIN", "Access token"];
const PLAIN_NAMES = ["User", "City", "Team", "Email", "이름", "Phone"];
const NAMES = [...SECRET_NAMES, ...PLAIN_NAMES];
const LABEL_WIDTH = 110;

const formGen = gen.record({
	side: gen.pick(["left", "above", "right", "below"] as const),
	heading: gen.bool(),
	columns: gen.int(1, 3),
	rows: gen.int(1, 5),
	width: gen.pick([60, 100, 150, 200, 260]),
	height: gen.pick([20, 24, 32]),
	line: gen.pick([14, 16, 18]),
	near: gen.int(1, 10),
	extra: gen.int(4, 30),
	columnGap: gen.int(10, 40),
	picks: gen.tuple(...Array.from({ length: 15 }, () => gen.int(0, NAMES.length - 1))),
	labelled: gen.tuple(...Array.from({ length: 15 }, () => gen.bool(0.3))),
	turn: gen.int(0, 40),
});

describe("the names of the fields of a form", () => {
	it("#given names on one side of every field, clearly nearer to it than to the next, some also its label #when the form is read in any order #then exactly the fields with a secret name are hidden", () => {
		const run = forAll(
			formGen,
			({
				side,
				heading,
				columns,
				rows: drawn,
				width,
				height,
				line,
				near,
				extra,
				columnGap,
				picks,
				labelled,
				turn,
			}) => {
				const beside = side === "left" || side === "right";
				const rows = side === "below" && drawn === 2 ? 3 : drawn;
				const far = near + extra;
				const columnStep = beside ? LABEL_WIDTH * 2 + width + columnGap + near : width + columnGap;
				const rowStep = beside ? height + 4 + extra : height + near + line + far;
				const texts: {
					readonly name: string;
					readonly x: number;
					readonly y: number;
					readonly width: number;
					readonly height?: number;
				}[] = [];
				const secret: number[] = [];
				const used = picks.slice(0, columns * rows).map((pick) => NAMES[pick]);
				const elements = Array.from({ length: columns * rows }, (_, index) => {
					const name = NAMES[picks[index] ?? 0] ?? "";
					const nameWidth = Math.min(name.length * 8 + 4, beside ? LABEL_WIDTH : width);
					const x = 20 + (index % columns) * columnStep + (side === "left" ? LABEL_WIDTH + near : 0);
					const y = 100 + Math.floor(index / columns) * rowStep;
					const middle = y + (height - line) / 2;
					const at = {
						left: { x: x - near - nameWidth, y: middle },
						right: { x: x + width + near, y: middle },
						above: { x, y: y - near - line },
						below: { x, y: y + height + near },
					}[side];
					texts.push({ name, ...at, width: nameWidth });
					if (SECRET_NAMES.includes(name)) secret.push(index);
					return {
						id: index,
						role: "AXTextField",
						label: labelled[index] && used.indexOf(name) === used.lastIndexOf(name) ? name : null,
						value: "value",
						frame: { x, y, width, height },
						children: [],
					};
				});
				if (heading) {
					texts.push({
						name: "Sign in",
						x: 20,
						y: 100 - (side === "above" ? near + line : 0) - far - 24,
						width: 80,
						height: line + 6,
					});
				}
				const captions = texts.map(({ name, ...place }, index) => ({
					id: 100 + index,
					role: "AXStaticText",
					label: null,
					value: name,
					frame: { height: line, ...place },
					children: [],
				}));
				const listed = [...elements, ...captions];
				const start = turn % listed.length;
				for (const order of [listed, [...listed.slice(start), ...listed.slice(0, start)].reverse()]) {
					const hidden = markSecretContents(order).filter(isSecureElement);
					expect(hidden.map(({ id }) => id).sort((one, other) => one - other)).toEqual(secret);
				}
			},
		);
		expect(run).toBeDefined();
	});
});
