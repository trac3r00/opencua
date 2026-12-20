import { AppApprovalStore, MacOSHostComputer, listTopLevelWindows } from "@opencua/core";
import type { GuardedComputerInterface, InputDelivery, WindowClaims, WindowProbe } from "@opencua/core";
import { WindowsHostComputer } from "@opencua/core/windows";
import { windowLeasesFromEnvironment, withWindowLeases } from "./lease-gate.js";
import { runtimeGuardFlagsFromEnvironment, withRuntimeGuards } from "./runtime-guards.js";
import { windowClaimsFromEnvironment, withWindowClaims } from "./window-claim-gate.js";

export function allowedBundleIdsFromEnvironment(value: string | undefined): readonly string[] | undefined {
	return value
		?.split(",")
		.map((bundleId) => bundleId.trim())
		.filter((bundleId) => bundleId.length > 0);
}

/**
 * Background (the default) reaches the target app per process and never takes focus, posts global HID input or
 * moves the physical pointer. "attended" is the opt-in direct mode: the target app is activated and raised, and
 * input goes through the global HID tap under the real pointer.
 */
function deliveryFromEnvironment(value: string | undefined): InputDelivery {
	return value?.trim().toLowerCase() === "attended" ? "attended" : "background";
}

/** Optional exact restriction: unset permits named apps; explicitly empty permits none. */
export function allowedBundleIdsFromProcessEnvironment(): readonly string[] | undefined {
	return allowedBundleIdsFromEnvironment(process.env["OPENCUA_ALLOWED_BUNDLE_IDS"]);
}

/** OPENCUA_DELIVERY, read when the server starts: background unless it says attended. */
export function deliveryFromProcessEnvironment(): InputDelivery {
	return deliveryFromEnvironment(process.env["OPENCUA_DELIVERY"]);
}

/**
 * The host computer behind window claims, which keep one window to one session across every opencua process (off with
 * OPENCUA_WINDOW_CLAIMS=off), and behind window leases when OPENCUA_LEASE_HOLDER turns them on for this server. The
 * opt-in runtime guards (OPENCUA_TASK_GOVERNANCE and the others in RuntimeGuardFlags) sit closest to the host.
 */
export function createNativeComputer(platform: NodeJS.Platform = process.platform): GuardedComputerInterface {
	const claims = windowClaimsFromEnvironment();
	const { computer } = withRuntimeGuards(hostComputer(platform, claims), {
		flags: runtimeGuardFlagsFromEnvironment(),
	});
	return withWindowClaims(withWindowLeases(computer, windowLeasesFromEnvironment()), claims);
}

function hostComputer(platform: NodeJS.Platform, windowClaims: WindowClaims | undefined): GuardedComputerInterface {
	const delivery = process.env["OPENCUA_DELIVERY"] === undefined ? "background" : deliveryFromProcessEnvironment();
	if (platform === "win32") {
		return new WindowsHostComputer({ delivery });
	}
	if (platform !== "darwin") throw new Error(`Not implemented: OpenCUA has no host computer for ${platform}`);
	const appApproval = new AppApprovalStore(allowedBundleIdsFromProcessEnvironment());
	// The macOS host drives any app the allowlist permits, in the background unless attended delivery is chosen.
	return new MacOSHostComputer({
		appApproval,
		delivery,
		// A server holds a session: an element keeps its id across reads, and a diff lists what changed and nothing else.
		stableElementIds: true,
		...(windowClaims === undefined ? {} : { windowClaims }),
	});
}

export function createNativeWindowProbe(): WindowProbe | undefined {
	if (process.platform !== "darwin") return undefined;
	return (options) => {
		return listTopLevelWindows({
			...options,
			includeOffscreen: options?.includeOffscreen ?? deliveryFromProcessEnvironment() === "background",
		});
	};
}
