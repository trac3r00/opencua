import {
	type GuardedComputerInterface,
	LEASE_HOLDER_ENV,
	type ToolFailure,
	type WindowClaimTarget,
	WindowClaims,
	isOwnedSurfacePid,
	processStartTime,
	resolveStateDir,
	windowClaimIdleMilliseconds,
	windowLeased,
} from "@opencua/core";
import { gateInput } from "./input-gate.js";

/** Set to off (or 0, false) to share windows between sessions as before window claims. */
export const WINDOW_CLAIMS_ENV = "OPENCUA_WINDOW_CLAIMS";

/**
 * The window claims of this server process, shared through the state directory with every other opencua process on
 * the Mac; none when OPENCUA_WINDOW_CLAIMS turns them off. The process is named for other sessions' refusals by its
 * lease holder, else its cursor id, until its client connects (see WindowClaims.nameSession).
 */
export function windowClaimsFromEnvironment(env: NodeJS.ProcessEnv = process.env): WindowClaims | undefined {
	const value = env[WINDOW_CLAIMS_ENV]?.trim().toLowerCase();
	if (value === "off" || value === "0" || value === "false") return undefined;
	return new WindowClaims({
		stateDir: () => resolveStateDir(env),
		idleMs: windowClaimIdleMilliseconds(env["OPENCUA_WINDOW_CLAIM_IDLE_MS"]),
		identify: processStartTime,
		session: () => env[LEASE_HOLDER_ENV]?.trim() || env["OPENCUA_CURSOR_ID"]?.trim() || undefined,
		// An owned surface is one window several cursors draw on at once: it is everyone's.
		exempt: isOwnedSurfacePid,
	});
}

/**
 * `computer` as it is without claims; with them, input to a window goes out only while this session holds the window,
 * which sending it input takes when no other session does. A window another session holds is refused (WINDOW_LEASED)
 * before anything is sent, at the preflight of an action and again at every input method, so no route around the
 * preflight reaches it either. The gated computer answers `windowClaims` with the claims it checks.
 */
export function withWindowClaims<T extends GuardedComputerInterface>(computer: T, claims: WindowClaims | undefined): T {
	if (claims === undefined) return computer;
	/** The refusal for input to `target`, or undefined once the window is this session's. */
	const refused = (target: WindowClaimTarget, app: string | undefined): ToolFailure | undefined => {
		const holder = claims.claim(target, "acted");
		return holder === undefined ? undefined : windowLeased({ ...target, app }, holder, "input");
	};
	return gateInput(computer, {
		preflight(expected) {
			const failure = refused({ appPid: expected.pid, windowId: expected.windowId }, expected.bundleId);
			return failure === undefined
				? { ok: true }
				: {
						ok: false,
						reason: "window-leased",
						detail: failure.message,
						failure: {
							code: failure.code,
							delivery: failure.delivery,
							retry: failure.retry,
							hint: failure.hint,
							...(failure.evidence === undefined ? {} : { evidence: failure.evidence }),
						},
					};
		},
		async send(_method, target, send) {
			// Input that names no window (a menu command on an app-level observation) is the app's, not a window's.
			if (target?.windowId !== undefined) {
				const failure = refused(
					{ appPid: target.pid, windowId: target.windowId },
					computer.getInputObservation(target.pid)?.bundleId,
				);
				if (failure !== undefined) throw failure;
			}
			return await send();
		},
		properties: { windowClaims: claims },
	});
}
