import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { KoffiFunc } from "koffi";
import { cfRelease, toCFString } from "./corefoundation.js";
import { koffi } from "./koffi.js";

const TEXT_TYPE = "public.utf8-plain-text";
const LEGACY_TEXT_TYPE = "NSStringPboardType";
const FILE_URL_TYPE = "public.file-url";
const IMAGE_TYPES = ["public.png", "public.jpeg", "public.tiff"] as const;
/** Finder copies files as file-reference URLs (file:///.file/id=<volume>.<file>), which name no path. */
const FILE_REFERENCE_PREFIX = "file:///.file/";

const appKit = koffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
const objc = koffi.load("/usr/lib/libobjc.A.dylib");
void appKit;

const objcGetClass = objc.func("objc_getClass", "void *", ["str"]) as KoffiFunc<(name: string) => object | null>;
const selRegisterName = objc.func("sel_registerName", "void *", ["str"]) as KoffiFunc<(name: string) => object | null>;
const msgPointer = objc.func("objc_msgSend", "void *", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => object | null
>;
const msgPointerObject = objc.func("objc_msgSend", "void *", ["void *", "void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object, value: object) => object | null
>;
const msgPointerInteger = objc.func("objc_msgSend", "void *", ["void *", "void *", "uint64_t"]) as KoffiFunc<
	(receiver: object, selector: object, value: number) => object | null
>;
const msgBoolObject = objc.func("objc_msgSend", "bool", ["void *", "void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object, value: object) => boolean
>;
const msgBoolObjectObject = objc.func("objc_msgSend", "bool", ["void *", "void *", "void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object, first: object, second: object) => boolean
>;
const msgInteger = objc.func("objc_msgSend", "uint64_t", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => number
>;
const msgCString = objc.func("objc_msgSend", "str", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => string | null
>;

export interface ClipboardImage {
	readonly pasteboardType: string;
	readonly mimeType: "image/png" | "image/jpeg" | "image/tiff";
	readonly dataBase64: string;
}

export interface ClipboardReadResult {
	readonly types: readonly string[];
	readonly text?: string;
	/** The image's bytes, read only when asked for: a file copied in Finder carries its icon as megabytes of TIFF. */
	readonly image?: ClipboardImage;
	/** The pasteboard type of an image left unread (not asked for); ask again with the image to get its bytes. */
	readonly imageType?: string;
	/** File URLs by path: a file-reference URL is resolved to its file's path URL, kept as it is when it names no file. */
	readonly fileUrls: readonly string[];
	/** The paths of the files those URLs name, in order; a reference that names no file is left out. */
	readonly paths: readonly string[];
}

export type ClipboardWriteInput =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly path: string }
	| { readonly type: "file-url"; readonly paths: readonly string[] };

export interface ClipboardWriteResult {
	readonly overwritten: true;
	readonly writtenType: ClipboardWriteInput["type"];
	readonly types: readonly string[];
}

export interface PasteboardAccess {
	types(): string[];
	/** The first item's string for `type`: a copy of several files holds one item per file. */
	stringForType(type: string): string | null;
	/** Every item's string for `type`, in item order. */
	itemStringsForType(type: string): string[];
	dataForType(type: string): Buffer | null;
	/** The path a file-reference URL names now; null when it names no file (deleted, or on an unmounted volume). */
	resolveFileReference(url: string): string | null;
	clear(): void;
	/**
	 * Build what a write will put on the pasteboard without touching it; undefined when it cannot be built (the file
	 * is not an image). The returned function writes it and answers whether the pasteboard took it.
	 */
	prepare(input: ClipboardWriteInput): (() => boolean) | undefined;
}

export function readClipboard(
	access: PasteboardAccess = nativePasteboard,
	options: { readonly includeImage?: boolean } = {},
): ClipboardReadResult {
	const types = access.types();
	const textType = types.includes(TEXT_TYPE)
		? TEXT_TYPE
		: types.includes(LEGACY_TEXT_TYPE)
			? LEGACY_TEXT_TYPE
			: undefined;
	const text = textType === undefined ? null : access.stringForType(textType);
	const imageType = IMAGE_TYPES.find((candidate) => types.includes(candidate));
	const imageData = imageType === undefined || options.includeImage !== true ? null : access.dataForType(imageType);
	const fileUrls = (types.includes(FILE_URL_TYPE) ? access.itemStringsForType(FILE_URL_TYPE) : []).map((url) =>
		resolvedFileUrl(url, access),
	);
	let image: ClipboardImage | undefined;
	if (imageType !== undefined && imageData !== null) {
		image = {
			pasteboardType: imageType,
			mimeType: mimeTypeForPasteboardType(imageType),
			dataBase64: imageData.toString("base64"),
		};
	}
	return {
		types,
		...(text === null ? {} : { text }),
		...(image === undefined ? {} : { image }),
		...(imageType === undefined || options.includeImage === true ? {} : { imageType }),
		fileUrls,
		paths: fileUrls.flatMap((url) => {
			if (url.startsWith(FILE_REFERENCE_PREFIX)) return [];
			try {
				return [fileURLToPath(url)];
			} catch {
				return [];
			}
		}),
	};
}

/** A file-reference URL as the path URL of the file it names now; any other URL, or a dangling reference, as given. */
function resolvedFileUrl(url: string, access: PasteboardAccess): string {
	if (!url.startsWith(FILE_REFERENCE_PREFIX)) return url;
	const path = access.resolveFileReference(url);
	return path === null ? url : pathToFileURL(path).href;
}

export function writeClipboard(
	input: ClipboardWriteInput,
	access: PasteboardAccess = nativePasteboard,
): ClipboardWriteResult {
	const prepared = prepareClipboardInput(input);
	// Built before the pasteboard is cleared: content that cannot be written leaves what the person copied in place.
	const write = access.prepare(prepared);
	if (write === undefined) {
		throw new Error(`clipboard_write: the ${prepared.type} content could not be read; the clipboard is unchanged`);
	}
	access.clear();
	if (!write()) {
		throw new Error(`clipboard_write: NSPasteboard refused ${prepared.type} content`);
	}
	return { overwritten: true, writtenType: prepared.type, types: access.types() };
}

function prepareClipboardInput(input: ClipboardWriteInput): ClipboardWriteInput {
	if (input.type === "image") {
		return { type: "image", path: absoluteExistingFile(input.path) };
	}
	if (input.type === "file-url") {
		if (input.paths.length === 0) {
			throw new Error("clipboard_write: file-url paths must not be empty");
		}
		return { type: "file-url", paths: input.paths.map(absoluteExistingFile) };
	}
	return input;
}

function absoluteExistingFile(path: string): string {
	if (!isAbsolute(path)) {
		throw new Error("clipboard_write: file paths must be absolute");
	}
	const normalized = resolve(path);
	let isFile = false;
	try {
		isFile = statSync(normalized).isFile();
	} catch {
		isFile = false;
	}
	if (!isFile) {
		throw new Error(`clipboard_write: path must identify an existing file: ${path}`);
	}
	return normalized;
}

function generalPasteboard(): object {
	const pasteboardClass = requireClass("NSPasteboard");
	const pasteboard = msgPointer(pasteboardClass, requireSelector("generalPasteboard"));
	if (pasteboard === null) {
		throw new Error("NSPasteboard.generalPasteboard returned null");
	}
	return pasteboard;
}

/** NSPasteboard.generalPasteboard.changeCount: every write, by any process, raises it. Read-only. */
export function pasteboardChangeCount(): number {
	return msgInteger(generalPasteboard(), requireSelector("changeCount"));
}

/** The change count of the pasteboard AppKit fills when an app begins a drag and drop. Read-only. */
export function dragPasteboardChangeCount(): number {
	const name = toCFString("Apple CFPasteboard drag");
	try {
		const pasteboard = msgPointerObject(requireClass("NSPasteboard"), requireSelector("pasteboardWithName:"), name);
		if (pasteboard === null) {
			throw new Error("the drag pasteboard is unavailable");
		}
		return msgInteger(pasteboard, requireSelector("changeCount"));
	} finally {
		cfRelease(name);
	}
}

function nativeTypes(): string[] {
	const array = msgPointer(generalPasteboard(), requireSelector("types"));
	if (array === null) {
		return [];
	}
	const count = msgInteger(array, requireSelector("count"));
	const types: string[] = [];
	for (let index = 0; index < count; index += 1) {
		const value = msgPointerInteger(array, requireSelector("objectAtIndex:"), index);
		if (value !== null) {
			const text = msgCString(value, requireSelector("UTF8String"));
			if (text !== null) {
				types.push(text);
			}
		}
	}
	return types;
}

function nativeStringForType(type: string): string | null {
	const typeReference = toCFString(type);
	try {
		const value = msgPointerObject(generalPasteboard(), requireSelector("stringForType:"), typeReference);
		return value === null ? null : msgCString(value, requireSelector("UTF8String"));
	} finally {
		cfRelease(typeReference);
	}
}

function nativeItemStringsForType(type: string): string[] {
	const items = msgPointer(generalPasteboard(), requireSelector("pasteboardItems"));
	if (items === null) {
		return [];
	}
	const typeReference = toCFString(type);
	try {
		const strings: string[] = [];
		const count = msgInteger(items, requireSelector("count"));
		for (let index = 0; index < count; index += 1) {
			const item = msgPointerInteger(items, requireSelector("objectAtIndex:"), index);
			const value = item === null ? null : msgPointerObject(item, requireSelector("stringForType:"), typeReference);
			const text = value === null ? null : msgCString(value, requireSelector("UTF8String"));
			if (text !== null) {
				strings.push(text);
			}
		}
		return strings;
	} finally {
		cfRelease(typeReference);
	}
}

function nativeDataForType(type: string): Buffer | null {
	const typeReference = toCFString(type);
	try {
		const data = msgPointerObject(generalPasteboard(), requireSelector("dataForType:"), typeReference);
		if (data === null) {
			return null;
		}
		const length = msgInteger(data, requireSelector("length"));
		const bytes = msgPointer(data, requireSelector("bytes"));
		if (bytes === null || length === 0) {
			return Buffer.alloc(0);
		}
		const decoded: ArrayLike<number> = koffi.decode(bytes, "uint8_t", length);
		return Buffer.from(decoded);
	} finally {
		cfRelease(typeReference);
	}
}

function nativeResolveFileReference(url: string): string | null {
	const urlReference = toCFString(url);
	try {
		const reference = msgPointerObject(requireClass("NSURL"), requireSelector("URLWithString:"), urlReference);
		// filePathURL resolves a reference to the file's current path; nil when the reference names no file now.
		const byPath = reference === null ? null : msgPointer(reference, requireSelector("filePathURL"));
		const path = byPath === null ? null : msgPointer(byPath, requireSelector("path"));
		return path === null ? null : msgCString(path, requireSelector("UTF8String"));
	} finally {
		cfRelease(urlReference);
	}
}

function nativeSetString(type: string, value: string): boolean {
	const typeReference = toCFString(type);
	const valueReference = toCFString(value);
	try {
		return msgBoolObjectObject(
			generalPasteboard(),
			requireSelector("setString:forType:"),
			valueReference,
			typeReference,
		);
	} finally {
		cfRelease(valueReference);
		cfRelease(typeReference);
	}
}

function nativePrepare(input: ClipboardWriteInput): (() => boolean) | undefined {
	switch (input.type) {
		case "text":
			return () => nativeSetString(TEXT_TYPE, input.text);
		case "image":
			return nativePrepareImage(input.path);
		case "file-url":
			return nativePrepareFileUrls(input.paths);
	}
}

function nativePrepareImage(path: string): (() => boolean) | undefined {
	const imageClass = requireClass("NSImage");
	const allocated = msgPointer(imageClass, requireSelector("alloc"));
	if (allocated === null) {
		return undefined;
	}
	const pathReference = toCFString(path);
	let image: object | null;
	try {
		// A failed init has already released the allocation, so nothing is left to release when this is null.
		image = msgPointerObject(allocated, requireSelector("initWithContentsOfFile:"), pathReference);
	} finally {
		cfRelease(pathReference);
	}
	if (image === null) {
		return undefined;
	}
	const loaded = image;
	return () => {
		try {
			return nativeWriteObjects([loaded]);
		} finally {
			msgPointer(loaded, requireSelector("release"));
		}
	};
}

function nativePrepareFileUrls(paths: readonly string[]): (() => boolean) | undefined {
	const urlClass = requireClass("NSURL");
	const urls: object[] = [];
	for (const path of paths) {
		const pathReference = toCFString(path);
		try {
			const url = msgPointerObject(urlClass, requireSelector("fileURLWithPath:"), pathReference);
			if (url === null) {
				return undefined;
			}
			urls.push(url);
		} finally {
			cfRelease(pathReference);
		}
	}
	return () => nativeWriteObjects(urls);
}

function nativeWriteObjects(objects: readonly object[]): boolean {
	if (objects.length === 0) {
		return false;
	}
	const mutableArrayClass = requireClass("NSMutableArray");
	const array = msgPointer(mutableArrayClass, requireSelector("array"));
	if (array === null) {
		return false;
	}
	for (const object of objects) {
		msgPointerObject(array, requireSelector("addObject:"), object);
	}
	return msgBoolObject(generalPasteboard(), requireSelector("writeObjects:"), array);
}

function mimeTypeForPasteboardType(type: (typeof IMAGE_TYPES)[number]): ClipboardImage["mimeType"] {
	if (type === "public.png") {
		return "image/png";
	}
	return type === "public.jpeg" ? "image/jpeg" : "image/tiff";
}

function requireClass(name: string): object {
	const value = objcGetClass(name);
	if (value === null) {
		throw new Error(`Objective-C class not found: ${name}`);
	}
	return value;
}

function requireSelector(name: string): object {
	const value = selRegisterName(name);
	if (value === null) {
		throw new Error(`Objective-C selector not found: ${name}`);
	}
	return value;
}

const nativePasteboard: PasteboardAccess = {
	types: nativeTypes,
	stringForType: nativeStringForType,
	itemStringsForType: nativeItemStringsForType,
	dataForType: nativeDataForType,
	resolveFileReference: nativeResolveFileReference,
	clear: () => {
		msgInteger(generalPasteboard(), requireSelector("clearContents"));
	},
	prepare: nativePrepare,
};
