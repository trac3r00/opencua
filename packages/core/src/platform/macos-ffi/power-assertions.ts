import type { KoffiFunc } from "koffi";
import type { PowerAssertion } from "../watching.js";
import {
	type CFTypeRef,
	cfArrayLength,
	cfArrayValueAt,
	cfDictionaryValue,
	cfDictionaryValues,
	cfRelease,
	fromCFNumber,
	fromCFString,
	isCFArray,
	isCFDictionary,
	isCFNumber,
	isCFString,
	withCFString,
} from "./corefoundation.js";
import { koffi } from "./koffi.js";

const ioKit = koffi.load("/System/Library/Frameworks/IOKit.framework/IOKit");

let copyAssertionsByProcess: KoffiFunc<(assertionsByPid: (CFTypeRef | null)[]) => number> | undefined;

/**
 * Every power assertion held on this Mac, whoever holds it, in one read-only IOKit call (about 5 ms measured): which
 * process keeps the display awake and why, and for which process coreaudiod keeps an audio device running. Empty
 * when the listing cannot be read: the idle counters alone then say whether the person is there, as before.
 */
export function listPowerAssertions(): readonly PowerAssertion[] {
	try {
		copyAssertionsByProcess ??= ioKit.func(
			"int IOPMCopyAssertionsByProcess(_Out_ void **assertionsByPid)",
		) as KoffiFunc<(assertionsByPid: (CFTypeRef | null)[]) => number>;
		const out: (CFTypeRef | null)[] = [null];
		const byPid = copyAssertionsByProcess(out) === 0 ? out[0] : null;
		if (byPid === null || byPid === undefined) {
			return [];
		}
		try {
			return isCFDictionary(byPid) ? cfDictionaryValues(byPid).flatMap(readProcessAssertions) : [];
		} finally {
			cfRelease(byPid);
		}
	} catch {
		return [];
	}
}

function readProcessAssertions(held: CFTypeRef): PowerAssertion[] {
	if (!isCFArray(held)) {
		return [];
	}
	const assertions: PowerAssertion[] = [];
	for (let index = 0; index < cfArrayLength(held); index += 1) {
		const entry = cfArrayValueAt(held, index);
		if (entry === null || !isCFDictionary(entry)) {
			continue;
		}
		const pid = numberValue(entry, "AssertPID");
		const type = stringValue(entry, "AssertType");
		if (pid === undefined || type === undefined) {
			continue;
		}
		const onBehalfOfPid = numberValue(entry, "AssertionOnBehalfOfPID");
		assertions.push({
			pid,
			type,
			processName: stringValue(entry, "Process Name") ?? "",
			name: stringValue(entry, "AssertName") ?? "",
			level: numberValue(entry, "AssertLevel") ?? 0,
			resources: stringList(entry, "ResourcesUsed"),
			...(onBehalfOfPid === undefined ? {} : { onBehalfOfPid }),
		});
	}
	return assertions;
}

function stringValue(dictionary: CFTypeRef, key: string): string | undefined {
	const value = withCFString(key, (reference) => cfDictionaryValue(dictionary, reference));
	return value !== null && isCFString(value) ? fromCFString(value) : undefined;
}

function numberValue(dictionary: CFTypeRef, key: string): number | undefined {
	const value = withCFString(key, (reference) => cfDictionaryValue(dictionary, reference));
	return value !== null && isCFNumber(value) ? fromCFNumber(value) : undefined;
}

function stringList(dictionary: CFTypeRef, key: string): string[] {
	const value = withCFString(key, (reference) => cfDictionaryValue(dictionary, reference));
	if (value === null || !isCFArray(value)) {
		return [];
	}
	const strings: string[] = [];
	for (let index = 0; index < cfArrayLength(value); index += 1) {
		const item = cfArrayValueAt(value, index);
		if (item !== null && isCFString(item)) strings.push(fromCFString(item));
	}
	return strings;
}
