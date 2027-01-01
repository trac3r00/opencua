import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { virtualKeyCodeFor } from "./macos-keycodes.js";

const TABLE: readonly (readonly [string, number])[] = [
	["a", 0],
	["s", 1],
	["d", 2],
	["f", 3],
	["h", 4],
	["g", 5],
	["z", 6],
	["x", 7],
	["c", 8],
	["v", 9],
	["b", 11],
	["q", 12],
	["w", 13],
	["e", 14],
	["r", 15],
	["y", 16],
	["t", 17],
	["1", 18],
	["2", 19],
	["3", 20],
	["4", 21],
	["6", 22],
	["5", 23],
	["=", 24],
	["9", 25],
	["7", 26],
	["-", 27],
	["8", 28],
	["0", 29],
	["]", 30],
	["o", 31],
	["u", 32],
	["[", 33],
	["i", 34],
	["p", 35],
	["return", 36],
	["enter", 36],
	["l", 37],
	["j", 38],
	["'", 39],
	["k", 40],
	[";", 41],
	["\\", 42],
	[",", 43],
	["/", 44],
	["n", 45],
	["m", 46],
	[".", 47],
	["tab", 48],
	["space", 49],
	[" ", 49],
	["grave", 50],
	["`", 50],
	["delete", 51],
	["backspace", 51],
	["escape", 53],
	["esc", 53],
	["command", 55],
	["cmd", 55],
	["meta", 55],
	["shift", 56],
	["capslock", 57],
	["option", 58],
	["alt", 58],
	["control", 59],
	["ctrl", 59],
	["rightshift", 60],
	["rightoption", 61],
	["rightalt", 61],
	["rightcontrol", 62],
	["rightctrl", 62],
	["fn", 63],
	["f17", 64],
	["f5", 96],
	["f6", 97],
	["f7", 98],
	["f3", 99],
	["f8", 100],
	["f9", 101],
	["f11", 103],
	["f13", 105],
	["f16", 106],
	["f14", 107],
	["f10", 109],
	["f12", 111],
	["f15", 113],
	["help", 114],
	["home", 115],
	["pageup", 116],
	["forwarddelete", 117],
	["f4", 118],
	["end", 119],
	["f2", 120],
	["pagedown", 121],
	["f1", 122],
	["left", 123],
	["arrowleft", 123],
	["right", 124],
	["arrowright", 124],
	["down", 125],
	["arrowdown", 125],
	["up", 126],
	["arrowup", 126],
];

const TABLE_KEYS: readonly string[] = TABLE.map(([key]) => key);
const MULTI_CHAR_KEYS: readonly string[] = TABLE_KEYS.filter((key) => key.length > 1);

const TRANSFORMS: readonly ((key: string) => string)[] = [
	(key) => key.toUpperCase(),
	(key) => `  ${key}  `,
	(key) => `\t${key}\t`,
	(key) => `\n${key}\n`,
	(key) => `\u00a0${key}\u00a0`,
	(key) => ` \t${key.toUpperCase()}\n `,
];

const SHIFTED: Readonly<Record<string, string>> = {
	"!": "1",
	"@": "2",
	"#": "3",
	$: "4",
	"%": "5",
	"^": "6",
	"&": "7",
	"*": "8",
	"(": "9",
	")": "0",
	_: "-",
	"+": "=",
	"{": "[",
	"}": "]",
	"|": "\\",
	":": ";",
	'"': "'",
	"<": ",",
	">": ".",
	"?": "/",
	"~": "`",
};

const PRINTABLE: readonly string[] = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => String.fromCharCode(0x20 + i));

function codeOrThrow(key: string): number | "threw" {
	try {
		return virtualKeyCodeFor(key);
	} catch {
		return "threw";
	}
}

describe("macos-keycodes properties", () => {
	it("#given every key of the virtual key table #when virtualKeyCodeFor is called with that key #then it returns the mapped code (invariant inv-878)", () => {
		const run = exhaustive([TABLE], (entry) => {
			expect(virtualKeyCodeFor(entry[0])).toBe(entry[1]);
		});
		expect(run.cases).toBe(103);
	});

	it("#given a supported key with case changes or whitespace padding #when virtualKeyCodeFor is called #then it equals the code of the plain key (invariant inv-879)", () => {
		const run = exhaustive([TABLE_KEYS.filter((key) => key !== " "), TRANSFORMS], (key, transform) => {
			expect(virtualKeyCodeFor(transform(key))).toBe(virtualKeyCodeFor(key));
		});
		expect(run.cases).toBe(102 * 6);
		const spaces = exhaustive([TRANSFORMS], (transform) => {
			expect(virtualKeyCodeFor(transform(" "))).toBe(virtualKeyCodeFor(" "));
		});
		expect(spaces.cases).toBe(6);
	});

	it("#given a multi character key with an inner separator #when virtualKeyCodeFor is called #then spaces are ignored and other whitespace is rejected (invariant inv-880)", () => {
		const run = forAll(
			gen.tuple<[string, number, string]>(
				gen.pick(MULTI_CHAR_KEYS),
				gen.int(0, 1000),
				gen.pick([" ", "   ", "\t", "\u00a0", "\n", " \t"]),
			),
			([key, n, sep]) => {
				const position = 1 + (n % (key.length - 1));
				const input = key.slice(0, position) + sep + key.slice(position);
				const result = codeOrThrow(input);
				if (/^ +$/.test(sep)) {
					expect(result).toBe(virtualKeyCodeFor(key));
				} else {
					expect(result).toBe("threw");
				}
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given any printable ASCII character #when virtualKeyCodeFor returns a code #then it is the code of the same physical unshifted key (invariant inv-881)", () => {
		const run = exhaustive([PRINTABLE], (ch) => {
			const result = codeOrThrow(ch);
			if (result === "threw") return;
			const base = SHIFTED[ch] ?? ch.toLowerCase();
			expect(result).toBe(virtualKeyCodeFor(base));
		});
		expect(run.cases).toBe(95);
	});

	it("#given each documented alias pair #when both names are resolved with virtualKeyCodeFor #then they yield identical codes (invariant inv-883)", () => {
		const pairs: readonly (readonly [string, string])[] = [
			["return", "enter"],
			["space", " "],
			["grave", "`"],
			["delete", "backspace"],
			["escape", "esc"],
			["command", "cmd"],
			["command", "meta"],
			["option", "alt"],
			["control", "ctrl"],
			["rightoption", "rightalt"],
			["rightcontrol", "rightctrl"],
			["left", "arrowleft"],
			["right", "arrowright"],
			["up", "arrowup"],
			["down", "arrowdown"],
		];
		const run = exhaustive([pairs], (pair) => {
			expect(virtualKeyCodeFor(pair[0])).toBe(virtualKeyCodeFor(pair[1]));
		});
		expect(run.cases).toBe(15);
	});
});
