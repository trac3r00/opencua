import type { KoffiFunc } from "koffi";
import { requireAttendedHostDelivery } from "../../computer/host-interaction-policy.js";
import { isDiscoverableApplication } from "../macos-call-helpers.js";
import { OWNED_SURFACE_BUNDLE_ID, isOwnedSurfacePid } from "../owned-surfaces.js";
import { koffi } from "./koffi.js";
import { processStartTime } from "./process-info.js";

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
const msgPointerCString = objc.func("objc_msgSend", "void *", ["void *", "void *", "str"]) as KoffiFunc<
	(receiver: object, selector: object, value: string) => object | null
>;
const msgPointerInteger = objc.func("objc_msgSend", "void *", ["void *", "void *", "uint64_t"]) as KoffiFunc<
	(receiver: object, selector: object, value: number) => object | null
>;
const msgPointerProcessIdentifier = objc.func("objc_msgSend", "void *", ["void *", "void *", "int32_t"]) as KoffiFunc<
	(receiver: object, selector: object, value: number) => object | null
>;
const msgUnsignedInteger = objc.func("objc_msgSend", "uint64_t", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => number
>;
const msgInteger = objc.func("objc_msgSend", "int64_t", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => number
>;
const msgProcessIdentifier = objc.func("objc_msgSend", "int32_t", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => number
>;
const msgBool = objc.func("objc_msgSend", "bool", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => boolean
>;
const msgCString = objc.func("objc_msgSend", "str", ["void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object) => string | null
>;
const msgBoolUnsignedInteger = objc.func("objc_msgSend", "bool", ["void *", "void *", "uint64_t"]) as KoffiFunc<
	(receiver: object, selector: object, value: number) => boolean
>;
const msgBoolObject = objc.func("objc_msgSend", "bool", ["void *", "void *", "void *"]) as KoffiFunc<
	(receiver: object, selector: object, value: object) => boolean
>;

/** NSApplicationActivateIgnoringOtherApps. */
const ACTIVATE_IGNORING_OTHER_APPS = 1 << 1;

const autoreleasePoolClass = requireClass("NSAutoreleasePool");
const bundleClass = requireClass("NSBundle");
const runningApplicationClass = requireClass("NSRunningApplication");
const workspaceClass = requireClass("NSWorkspace");

const activationPolicySelector = requireSelector("activationPolicy");
const activateWithOptionsSelector = requireSelector("activateWithOptions:");
const isHiddenSelector = requireSelector("isHidden");
const terminateSelector = requireSelector("terminate");
const allocSelector = requireSelector("alloc");
const bundleIdentifierSelector = requireSelector("bundleIdentifier");
const bundleUrlSelector = requireSelector("bundleURL");
const bundleWithPathSelector = requireSelector("bundleWithPath:");
const countSelector = requireSelector("count");
const fullPathForApplicationSelector = requireSelector("fullPathForApplication:");
const initSelector = requireSelector("init");
const isActiveSelector = requireSelector("isActive");
const localizedNameSelector = requireSelector("localizedName");
const objectForInfoDictionaryKeySelector = requireSelector("objectForInfoDictionaryKey:");
const isKindOfClassSelector = requireSelector("isKindOfClass:");
const objectAtIndexSelector = requireSelector("objectAtIndex:");
const pathSelector = requireSelector("path");
const processIdentifierSelector = requireSelector("processIdentifier");
const releaseSelector = requireSelector("release");
const runningApplicationWithProcessIdentifierSelector = requireSelector("runningApplicationWithProcessIdentifier:");
const runningApplicationsSelector = requireSelector("runningApplications");
const runningApplicationsWithBundleIdentifierSelector = requireSelector("runningApplicationsWithBundleIdentifier:");
const sharedWorkspaceSelector = requireSelector("sharedWorkspace");
const stringWithUtf8StringSelector = requireSelector("stringWithUTF8String:");
const utf8StringSelector = requireSelector("UTF8String");
const stringClass = requireClass("NSString");

export interface WorkspaceRunningApplication {
	readonly name: string;
	readonly bundleId: string;
	readonly pid: number;
	readonly isActive: boolean;
	readonly path: string;
}

export type RunningApplicationIdentifier = string | number;

/**
 * Bring a running application forward (the Command-Tab effect, without the window-level raise a
 * specific window may need afterwards). Attended delivery only. Returns false when the process is
 * not running or refuses to activate (a full-screen menu-bar app can take focus back within a second).
 */
export function activateApplication(pid: number): boolean {
	requireAttendedHostDelivery("host-focus");
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return false;
	}
	return withAutoreleasePool(() => {
		const application = msgPointerProcessIdentifier(
			runningApplicationClass,
			runningApplicationWithProcessIdentifierSelector,
			pid,
		);
		if (application === null) {
			return false;
		}
		return msgBoolUnsignedInteger(application, activateWithOptionsSelector, ACTIVATE_IGNORING_OTHER_APPS);
	});
}

/**
 * Whether the person hid the app (Hide in its app menu, Cmd-H): none of its windows is drawn on any display, though
 * each keeps its Space. False when the app is not running.
 */
export function applicationIsHidden(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return false;
	}
	return withAutoreleasePool(() => {
		const application = msgPointerProcessIdentifier(
			runningApplicationClass,
			runningApplicationWithProcessIdentifierSelector,
			pid,
		);
		return application === null ? false : msgBool(application, isHiddenSelector);
	});
}

/**
 * Whether an app with bundle id `bundleId` is running, by AppKit's own index alone: no enumeration of every app, so it
 * costs about what the per-app reads above cost. The index can answer empty on a loaded machine (see
 * resolveBundleIdentifier), so false means "not seen", not proof that the app is not running.
 */
export function applicationRunning(bundleId: string): boolean {
	deliverWorkspaceUpdates();
	return withAutoreleasePool(() => {
		const matches = runningApplicationsWithBundleIdentifier(bundleId);
		return matches !== null && msgUnsignedInteger(matches, countSelector) > 0;
	});
}

/**
 * The process running under bundle id `bundleId`, whether or not it counts as an app: the Dock, the menu bar's host and
 * the system's panels draw the system UI, yet none is an app an agent can name (see isDiscoverableApplication).
 * Undefined when none runs, and when AppKit's index answers empty (see applicationRunning).
 */
export function systemProcess(bundleId: string): { readonly pid: number; readonly name: string } | undefined {
	deliverWorkspaceUpdates();
	return withAutoreleasePool(() => {
		const matches = runningApplicationsWithBundleIdentifier(bundleId);
		if (matches === null || msgUnsignedInteger(matches, countSelector) === 0) {
			return undefined;
		}
		const application = msgPointerInteger(matches, objectAtIndexSelector, 0);
		if (application === null) {
			return undefined;
		}
		const pid = msgProcessIdentifier(application, processIdentifierSelector);
		if (!Number.isSafeInteger(pid) || pid <= 0) {
			return undefined;
		}
		return { pid, name: readStringProperty(application, localizedNameSelector) };
	});
}

/**
 * Ask an app to quit the way Quit in its menu does: it saves or asks about unsaved work itself, so nothing is lost,
 * and it may decline. False when the app is not running or refused the request.
 */
export function terminateApplication(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return false;
	}
	return withAutoreleasePool(() => {
		const application = msgPointerProcessIdentifier(
			runningApplicationClass,
			runningApplicationWithProcessIdentifierSelector,
			pid,
		);
		return application === null ? false : msgBool(application, terminateSelector);
	});
}

/**
 * The version of the app running as `pid`, as its bundle states it: the marketing version and the build
 * ("14.2+2731"), either alone when only one is there. Undefined for a process with no bundle or no version in it.
 * What OpenCUA learned about an app is tied to this, so an update is noticed by either number changing.
 */
export function runningApplicationVersion(pid: number): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return undefined;
	}
	return withAutoreleasePool(() => {
		const application = msgPointerProcessIdentifier(
			runningApplicationClass,
			runningApplicationWithProcessIdentifierSelector,
			pid,
		);
		const bundleUrl = application === null ? null : msgPointer(application, bundleUrlSelector);
		const path = bundleUrl === null ? "" : readStringProperty(bundleUrl, pathSelector);
		const bundle = path.length === 0 ? null : msgPointerObject(bundleClass, bundleWithPathSelector, nsString(path));
		if (bundle === null) {
			return undefined;
		}
		const versions = ["CFBundleShortVersionString", "CFBundleVersion"].flatMap((key) => {
			const value = msgPointerObject(bundle, objectForInfoDictionaryKeySelector, nsString(key));
			// A plist may hold a number here; only a string answers UTF8String.
			const text =
				value !== null && msgBoolObject(value, isKindOfClassSelector, stringClass)
					? (msgCString(value, utf8StringSelector) ?? "")
					: "";
			return text.length === 0 ? [] : [text];
		});
		return versions.length === 0 ? undefined : versions.join("+");
	});
}

const coreFoundation = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
const CFRunLoopRunInMode = coreFoundation.func(
	"int32_t CFRunLoopRunInMode(void *mode, double seconds, bool once)",
) as KoffiFunc<(mode: object, seconds: number, returnAfterSourceHandled: boolean) => number>;

/**
 * NSWorkspace keeps its running-application list current from notifications delivered on this
 * thread's run loop, which a Node process never turns. Without this the list froze at the first
 * read: an app that quit and relaunched was still reported under its dead pid. Turning the loop
 * once, without waiting, lets the pending updates land before the list is read.
 */
function deliverWorkspaceUpdates(): void {
	// An autoreleased NSString is a CFString (toll-free bridged); run loop modes compare by value.
	withAutoreleasePool(() => {
		CFRunLoopRunInMode(nsString("kCFRunLoopDefaultMode"), 0, false);
	});
}

export function getRunningApplications(): WorkspaceRunningApplication[] {
	deliverWorkspaceUpdates();
	return readCurrentApplications();
}

/** Read within the run-loop turn started by getRunningApplications or workspaceGeneration. */
export function readCurrentApplications(): WorkspaceRunningApplication[] {
	return withAutoreleasePool(() => {
		const applications = msgPointer(sharedWorkspace(), runningApplicationsSelector);
		if (applications === null) {
			return [];
		}
		const seenPids = new Set<number>();
		const listed = readApplicationArray(applications, seenPids);
		for (const pid of processIdentities.keys()) {
			if (!seenPids.has(pid)) {
				processIdentities.delete(pid);
			}
		}
		return listed;
	});
}

export function findRunningApplication(
	identifier: RunningApplicationIdentifier,
): WorkspaceRunningApplication | undefined {
	deliverWorkspaceUpdates();
	return withAutoreleasePool(() => {
		if (typeof identifier === "number") {
			if (!Number.isSafeInteger(identifier) || identifier <= 0) {
				return undefined;
			}
			const application = msgPointerProcessIdentifier(
				runningApplicationClass,
				runningApplicationWithProcessIdentifierSelector,
				identifier,
			);
			return application === null ? undefined : readApplication(application);
		}

		const bundleId = resolveBundleIdentifier(identifier);
		if (bundleId === undefined) {
			return undefined;
		}
		const bundleIdReference = nsString(bundleId);
		const indexed = msgPointerObject(
			runningApplicationClass,
			runningApplicationsWithBundleIdentifierSelector,
			bundleIdReference,
		);
		if (indexed !== null) {
			const match = readApplicationArray(indexed).find((application) => application.bundleId === bundleId);
			if (match !== undefined) {
				return match;
			}
		}
		// AppKit's indexed lookup answers with an empty set now and then on a loaded machine, which
		// would report a running app as missing and disable a whole turn; the enumeration is the
		// second, independent source for the same question. It stays off the fast path on purpose.
		return getRunningApplications().find((application) => application.bundleId === bundleId);
	});
}

function readApplicationArray(array: object, seenPids?: Set<number>): WorkspaceRunningApplication[] {
	const count = msgUnsignedInteger(array, countSelector);
	const applications: WorkspaceRunningApplication[] = [];
	for (let index = 0; index < count; index += 1) {
		const reference = msgPointerInteger(array, objectAtIndexSelector, index);
		if (reference === null) {
			continue;
		}
		const application = readApplication(reference, seenPids);
		if (application !== undefined) {
			applications.push(application);
		}
	}
	return applications;
}

function readApplication(reference: object, seenPids?: Set<number>): WorkspaceRunningApplication | undefined {
	const name = readStringProperty(reference, localizedNameSelector);
	const pid = msgProcessIdentifier(reference, processIdentifierSelector);
	seenPids?.add(pid);
	// An owned surface is a bare accessory process with no bundle; it is listed so agents can observe and drive it.
	const owned = Number.isSafeInteger(pid) && pid > 0 && isOwnedSurfacePid(pid);
	const identity = readProcessIdentity(reference, pid);
	const bundleId = identity.bundleId || (owned ? OWNED_SURFACE_BUNDLE_ID : "");
	if (name.length === 0 || bundleId.length === 0 || !Number.isSafeInteger(pid) || pid <= 0) {
		return undefined;
	}
	const path = identity.path;
	if (!owned && !isDiscoverableApplication(msgInteger(reference, activationPolicySelector), bundleId, path)) {
		return undefined;
	}
	return {
		name,
		bundleId,
		pid,
		isActive: msgBool(reference, isActiveSelector),
		path,
	};
}

interface ProcessIdentity {
	readonly startTime: string;
	readonly bundleId: string;
	readonly path: string;
}

/** Bundle identity of each listed process, keyed by pid and checked against the process's start time. */
const processIdentities = new Map<number, ProcessIdentity>();

/**
 * A process's bundle identifier and bundle path. Both are fixed for the life of the process, yet NSWorkspace
 * hands out fresh NSRunningApplication objects after every run-loop turn and each re-reads them from
 * LaunchServices, which made every enumeration cost tens of milliseconds. They are reused while the same
 * process (same pid and start time) is running; an incomplete identity, as an app still launching can
 * report, is read again next time.
 */
function readProcessIdentity(reference: object, pid: number): { readonly bundleId: string; readonly path: string } {
	const startTime = Number.isSafeInteger(pid) && pid > 0 ? processStartTime(pid) : undefined;
	const cached = processIdentities.get(pid);
	if (startTime !== undefined && cached?.startTime === startTime) {
		return cached;
	}
	const bundleId = readStringProperty(reference, bundleIdentifierSelector);
	const bundleUrl = msgPointer(reference, bundleUrlSelector);
	const path = bundleUrl === null ? "" : readStringProperty(bundleUrl, pathSelector);
	if (startTime !== undefined && bundleId.length > 0 && path.length > 0) {
		processIdentities.set(pid, { startTime, bundleId, path });
	} else {
		processIdentities.delete(pid);
	}
	return { bundleId, path };
}

/** The bundle id of process `pid`, from memory for as long as that same process runs. */
export function runningBundleId(pid: number): string | undefined {
	const known = processIdentities.get(pid);
	if (known !== undefined && known.startTime === processStartTime(pid)) return known.bundleId;
	return findRunningApplication(pid)?.bundleId;
}

function resolveBundleIdentifier(bundleIdOrName: string): string | undefined {
	if (bundleIdOrName.length === 0) {
		return undefined;
	}
	const directMatches = runningApplicationsWithBundleIdentifier(bundleIdOrName);
	if (directMatches !== null && msgUnsignedInteger(directMatches, countSelector) > 0) {
		return bundleIdOrName;
	}
	const applicationPath = msgPointerObject(
		sharedWorkspace(),
		fullPathForApplicationSelector,
		nsString(bundleIdOrName),
	);
	if (applicationPath !== null) {
		const bundle = msgPointerObject(bundleClass, bundleWithPathSelector, applicationPath);
		const resolved = bundle === null ? undefined : nonEmptyStringProperty(bundle, bundleIdentifierSelector);
		if (resolved !== undefined) {
			return resolved;
		}
	}
	// AppKit's indexed query answers with an empty set now and then on a loaded machine, and a
	// bundle identifier has no path to fall back on, so a running app would be reported as missing.
	// The enumeration knows the same ids; it runs only when everything else came up empty.
	return getRunningApplications().some((application) => application.bundleId === bundleIdOrName)
		? bundleIdOrName
		: undefined;
}

function runningApplicationsWithBundleIdentifier(bundleId: string): object | null {
	return msgPointerObject(
		runningApplicationClass,
		runningApplicationsWithBundleIdentifierSelector,
		nsString(bundleId),
	);
}

function sharedWorkspace(): object {
	const workspace = msgPointer(workspaceClass, sharedWorkspaceSelector);
	if (workspace === null) {
		throw new Error("NSWorkspace.sharedWorkspace returned null");
	}
	return workspace;
}

function nsString(value: string): object {
	const reference = msgPointerCString(stringClass, stringWithUtf8StringSelector, value);
	if (reference === null) {
		throw new Error("NSString.stringWithUTF8String returned null");
	}
	return reference;
}

function nonEmptyStringProperty(receiver: object, selector: object): string | undefined {
	const value = readStringProperty(receiver, selector);
	return value.length === 0 ? undefined : value;
}

function readStringProperty(receiver: object, selector: object): string {
	const value = msgPointer(receiver, selector);
	return value === null ? "" : (msgCString(value, utf8StringSelector) ?? "");
}

function withAutoreleasePool<T>(operation: () => T): T {
	const allocated = msgPointer(autoreleasePoolClass, allocSelector);
	if (allocated === null) {
		throw new Error("NSAutoreleasePool.alloc returned null");
	}
	const pool = msgPointer(allocated, initSelector);
	if (pool === null) {
		msgPointer(allocated, releaseSelector);
		throw new Error("NSAutoreleasePool.init returned null");
	}
	try {
		return operation();
	} finally {
		msgPointer(pool, releaseSelector);
	}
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
