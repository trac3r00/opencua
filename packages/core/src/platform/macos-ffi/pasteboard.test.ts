import { describe, expect, it } from "bun:test";
import { type PasteboardAccess, readClipboard, writeClipboard } from "./pasteboard.js";

describe("readClipboard #given mixed pasteboard content #when reading #then all native types and supported values are returned", () => {
	it("enumerates types and reads text, image (when asked for), and file URL content", () => {
		const fake = fakePasteboard(["com.example.custom", "public.utf8-plain-text", "public.png", "public.file-url"]);
		fake.strings.set("public.utf8-plain-text", "hello");
		fake.strings.set("public.file-url", "file:///tmp/document.txt");
		fake.data.set("public.png", Buffer.from([1, 2, 3]));

		const result = readClipboard(fake.access, { includeImage: true });

		expect(result.types).toEqual(["com.example.custom", "public.utf8-plain-text", "public.png", "public.file-url"]);
		expect(result.text).toBe("hello");
		expect(result.image).toEqual({
			pasteboardType: "public.png",
			mimeType: "image/png",
			dataBase64: "AQID",
		});
		expect(result.fileUrls).toEqual(["file:///tmp/document.txt"]);
	});
});

describe("readClipboard #given a Finder file copy: the file's URL, its name, and its icon as a large TIFF", () => {
	function finderCopy() {
		const fake = fakePasteboard(["public.file-url", "public.utf8-plain-text", "public.tiff"]);
		fake.strings.set("public.file-url", "file:///Users/me/notes.txt");
		fake.strings.set("public.utf8-plain-text", "notes.txt");
		fake.data.set("public.tiff", Buffer.alloc(16, 7));
		const dataReads: string[] = [];
		const access: PasteboardAccess = {
			...fake.access,
			dataForType: (type) => {
				dataReads.push(type);
				return fake.access.dataForType(type);
			},
		};
		return { access, dataReads };
	}

	it("#when read without asking for the image #then the file URL and text come back, the image is only named, and its bytes are never read", () => {
		const { access, dataReads } = finderCopy();

		const result = readClipboard(access);

		expect(result).toEqual({
			types: ["public.file-url", "public.utf8-plain-text", "public.tiff"],
			text: "notes.txt",
			fileUrls: ["file:///Users/me/notes.txt"],
			paths: ["/Users/me/notes.txt"],
			imageType: "public.tiff",
		});
		expect(dataReads).toEqual([]);
	});

	it("#when the image is asked for #then its bytes come back as well", () => {
		const { access } = finderCopy();

		const result = readClipboard(access, { includeImage: true });

		expect(result.image).toMatchObject({ pasteboardType: "public.tiff", mimeType: "image/tiff" });
		expect(result.fileUrls).toEqual(["file:///Users/me/notes.txt"]);
	});

	it("#when two files were copied together (one pasteboard item each) #then both file URLs are listed, in order", () => {
		const fake = fakePasteboard(["public.file-url", "public.utf8-plain-text"]);
		fake.items.set("public.file-url", ["file:///Users/me/a.txt", "file:///Users/me/b.txt"]);
		fake.strings.set("public.utf8-plain-text", "a.txt");

		expect(readClipboard(fake.access).fileUrls).toEqual(["file:///Users/me/a.txt", "file:///Users/me/b.txt"]);
	});
});

describe("readClipboard #given a Finder copy whose file URLs are file references (file:///.file/id=...)", () => {
	it("#when read #then each reference is resolved to the file's real path, and one that names no file is kept as it was", () => {
		const fake = fakePasteboard(["public.file-url"]);
		fake.items.set("public.file-url", [
			"file:///.file/id=6571367.12345",
			"file:///Users/me/plain.txt",
			"file:///.file/id=6571367.99999",
		]);
		fake.references.set("file:///.file/id=6571367.12345", "/Users/me/My Notes.txt");

		const result = readClipboard(fake.access);

		expect(result.fileUrls).toEqual([
			"file:///Users/me/My%20Notes.txt",
			"file:///Users/me/plain.txt",
			"file:///.file/id=6571367.99999",
		]);
		expect(result.paths).toEqual(["/Users/me/My Notes.txt", "/Users/me/plain.txt"]);
	});
});

describe("writeClipboard #given plain text #when writing #then the old pasteboard is replaced", () => {
	it("clears first and reports the post-write type enumeration", () => {
		const fake = fakePasteboard([]);

		const result = writeClipboard({ type: "text", text: "replacement" }, fake.access);

		expect(fake.effects).toEqual(["clear", "text:public.utf8-plain-text:replacement"]);
		expect(result).toEqual({ overwritten: true, writtenType: "text", types: ["public.utf8-plain-text"] });
	});
});

describe("writeClipboard #given an invalid local path #when writing file content #then validation precedes clearing", () => {
	it("rejects relative paths without touching the pasteboard", () => {
		const fake = fakePasteboard(["public.utf8-plain-text"]);

		expect(() => writeClipboard({ type: "file-url", paths: ["relative.txt"] }, fake.access)).toThrow(
			"clipboard_write: file paths must be absolute",
		);
		expect(fake.effects).toEqual([]);
	});
});

function fakePasteboard(initialTypes: readonly string[]): {
	readonly access: PasteboardAccess;
	/** One pasteboard item's string per type. */
	readonly strings: Map<string, string>;
	/** Several items' strings for a type, as a copy of several files holds. */
	readonly items: Map<string, string[]>;
	readonly data: Map<string, Buffer>;
	/** What each file-reference URL resolves to; a reference missing here names no file. */
	readonly references: Map<string, string>;
	readonly effects: string[];
} {
	let types = [...initialTypes];
	const strings = new Map<string, string>();
	const items = new Map<string, string[]>();
	const data = new Map<string, Buffer>();
	const references = new Map<string, string>();
	const effects: string[] = [];
	const itemStrings = (type: string): string[] => {
		const single = strings.get(type);
		return items.get(type) ?? (single === undefined ? [] : [single]);
	};
	return {
		strings,
		items,
		data,
		references,
		effects,
		access: {
			resolveFileReference: (url) => references.get(url) ?? null,
			types: () => [...types],
			stringForType: (type) => itemStrings(type)[0] ?? null,
			itemStringsForType: itemStrings,
			dataForType: (type) => data.get(type) ?? null,
			clear: () => {
				effects.push("clear");
				types = [];
			},
			prepare: (input) => () => {
				if (input.type === "text") {
					effects.push(`text:public.utf8-plain-text:${input.text}`);
					types = ["public.utf8-plain-text"];
				} else if (input.type === "image") {
					effects.push(`image:${input.path}`);
					types = ["public.tiff"];
				} else {
					effects.push(`files:${input.paths.join(",")}`);
					types = ["public.file-url"];
				}
				return true;
			},
		},
	};
}
