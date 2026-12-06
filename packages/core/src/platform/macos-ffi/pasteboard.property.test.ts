import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { ClipboardWriteInput, PasteboardAccess } from "./pasteboard.js";

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({
			func: () => () => {
				throw new Error("ffi disabled in tests");
			},
		}),
		decode: () => [],
	},
}));
mock.module("./corefoundation.js", () => ({
	cfRelease: () => {},
	toCFString: (value: string) => ({ value }),
}));

const { readClipboard, writeClipboard } = await import("./pasteboard.js");

const KNOWN_TYPES = [
	"public.utf8-plain-text",
	"NSStringPboardType",
	"public.png",
	"public.jpeg",
	"public.tiff",
	"public.file-url",
] as const;

let dir = "";
let files: string[] = [];

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pasteboard-prop-"));
	files = ["a.txt", "b c.txt", "é한.txt", "d.png"].map((name) => {
		const full = join(dir, name);
		writeFileSync(full, "x");
		return full;
	});
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

interface Model {
	readonly access: PasteboardAccess;
	readonly snapshot: () => { types: string[]; strings: [string, string][] };
	readonly writes: string[][];
}

function modelPasteboard(initial: readonly [string, string][], buildable: boolean): Model {
	let entries: [string, string][] = [...initial];
	let urls: string[] = [];
	const writes: string[][] = [];
	const types = (): string[] => [...entries.map(([type]) => type), ...(urls.length > 0 ? ["public.file-url"] : [])];
	return {
		writes,
		snapshot: () => ({ types: types(), strings: [...entries] }),
		access: {
			types,
			stringForType: (type) => {
				if (type === "public.file-url") return urls[0] ?? null;
				return entries.find(([t]) => t === type)?.[1] ?? null;
			},
			itemStringsForType: (type) =>
				type === "public.file-url" ? [...urls] : entries.filter(([t]) => t === type).map(([, value]) => value),
			dataForType: () => null,
			resolveFileReference: () => null,
			clear: () => {
				entries = [];
				urls = [];
			},
			prepare: (input) => {
				if (!buildable) return undefined;
				return () => {
					if (input.type === "text") {
						entries = [["public.utf8-plain-text", input.text]];
					} else if (input.type === "image") {
						writes.push([input.path]);
						entries = [["public.tiff", "img"]];
					} else {
						writes.push([...input.paths]);
						urls = input.paths.map((p) => `file://${encodeURI(p)}`);
					}
					return true;
				};
			},
		},
	};
}

function pickFiles(): ReturnType<typeof gen.array<string>> {
	return gen.array(
		gen.map(gen.int(0, 3), (i) => files[i] ?? ""),
		{ min: 1, max: 5 },
	);
}

describe("pasteboard properties", () => {
	it("#given prior clipboard contents #when the content of a validated write cannot be built #then the previous contents stay intact (invariant inv-711)", () => {
		const inputGen = gen.tuple<[number, string, string[]]>(gen.int(0, 2), gen.string(), pickFiles());
		const run = forAll(
			inputGen,
			([kind, text, paths]) => {
				const model = modelPasteboard([["public.utf8-plain-text", "previous"]], false);
				const before = model.snapshot();
				const input: ClipboardWriteInput =
					kind === 0
						? { type: "text", text }
						: kind === 1
							? { type: "image", path: paths[0] ?? "" }
							: { type: "file-url", paths };
				expect(() => writeClipboard(input, model.access)).toThrow();
				expect(model.snapshot()).toEqual(before);
			},
			{ cases: 50 },
		);
		expect(run.cases).toBe(50);
	});

	it("#given N existing files written as file urls #when reading the clipboard back #then fileUrls has N entries (invariant inv-712)", () => {
		const run = forAll(
			pickFiles(),
			(paths) => {
				const model = modelPasteboard([], true);
				writeClipboard({ type: "file-url", paths }, model.access);
				expect(readClipboard(model.access).fileUrls.length).toBe(paths.length);
			},
			{ cases: 50 },
		);
		expect(run.cases).toBe(50);
	});

	it("#given absolute existing file paths with dot segments and duplicates #when writing file urls #then the native write gets normalized existing files in the same order (invariant inv-715)", () => {
		const variant = gen.tuple<[number, number]>(gen.int(0, 3), gen.int(0, 3));
		const run = forAll(
			gen.array(variant, { min: 1, max: 6 }),
			(choices) => {
				const paths = choices.map(([fileIndex, style]) => {
					const file = files[fileIndex] ?? "";
					const name = file.slice(dir.length + 1);
					if (style === 1) return `${dir}/./${name}`;
					if (style === 2) return `${dir}/sub/../${name}`;
					if (style === 3) return `${dir}//${name}`;
					return file;
				});
				const model = modelPasteboard([], true);
				writeClipboard({ type: "file-url", paths }, model.access);
				const written = model.writes[0] ?? [];
				expect(model.writes.length).toBe(1);
				expect(written.length).toBe(paths.length);
				written.forEach((p, i) => {
					expect(isAbsolute(p)).toBe(true);
					expect(resolve(p)).toBe(p);
					expect(p).toBe(resolve(paths[i] ?? ""));
					expect(statSync(p).isFile()).toBe(true);
				});
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});

	it("#given any subset of known types and null or present accessor values #when reading the clipboard #then optional keys follow listing and priority rules (invariant inv-716)", () => {
		const masks = Array.from({ length: 64 }, (_, i) => i);
		const run = exhaustive<[number, boolean, boolean, boolean]>(
			[masks, [true, false], [true, false], [true, false]],
			(mask, strNull, dataNull, includeImage) => {
				const types = KNOWN_TYPES.filter((_, i) => (mask & (1 << i)) !== 0);
				const access: PasteboardAccess = {
					types: () => [...types],
					stringForType: () => (strNull ? null : "s"),
					itemStringsForType: () => (strNull ? [] : ["s"]),
					dataForType: () => (dataNull ? null : Buffer.from([7])),
					resolveFileReference: () => null,
					clear: () => {},
					prepare: () => () => true,
				};
				const result = readClipboard(access, { includeImage });
				const hasText = types.some((t) => t === "public.utf8-plain-text" || t === "NSStringPboardType");
				expect("text" in result).toBe(hasText && !strNull);
				const order = ["public.png", "public.jpeg", "public.tiff"] as const;
				const mimes = {
					"public.png": "image/png",
					"public.jpeg": "image/jpeg",
					"public.tiff": "image/tiff",
				} as const;
				const first = order.find((t) => types.some((x) => x === t));
				// An image's bytes are read only when asked for; otherwise only its type is named.
				expect("image" in result).toBe(includeImage && first !== undefined && !dataNull);
				expect(result.imageType).toBe(includeImage ? undefined : first);
				if (includeImage && first !== undefined && !dataNull) {
					expect(result.image?.pasteboardType).toBe(first);
					expect(result.image?.mimeType).toBe(mimes[first]);
				}
			},
		);
		expect(run.cases).toBe(512);
	});
});
