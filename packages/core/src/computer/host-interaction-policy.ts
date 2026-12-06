export type HostInteraction =
	| "physical-pointer"
	| "global-input"
	| "host-focus"
	| "host-clipboard"
	| "host-spaces"
	| "host-window"
	| "host-overlay";

export class HostInteractionDenied extends Error {
	readonly code = "HOST_INTERACTION_FORBIDDEN";

	constructor(readonly operation: HostInteraction) {
		super(
			`${operation} cannot operate on the human desktop: opencua drives host apps only in the background, per process, and never takes focus, posts global HID input or moves the physical pointer; use background delivery.`,
		);
		this.name = "HostInteractionDenied";
	}
}

export function denyHostInteraction(operation: HostInteraction): never {
	throw new HostInteractionDenied(operation);
}

let attendedHostDelivery = false;

/**
 * Attended (direct) delivery is the person's opt-in, made once per process (OPENCUA_DELIVERY=attended) when the host
 * computer is built with it. Only then may input use the global HID tap, move the real pointer, or activate and raise
 * an app. Background delivery never sets it, so those primitives stay refused there.
 */
export function setAttendedHostDelivery(enabled: boolean): void {
	attendedHostDelivery = enabled;
}

let awayAllowances = 0;

/**
 * Runs `action` with the global HID tap and the real pointer open to it although delivery is background. Its caller has
 * read, right before, that the person is away from the Mac (see user-presence.ts), and what it does is something only
 * the real screen can: a pointer click on system UI, or the raise that takes a display to a window's Space.
 * Synchronous on purpose, so that nothing awaited in between runs inside it.
 */
export function whileUserAway<T>(action: () => T): T {
	awayAllowances += 1;
	try {
		return action();
	} finally {
		awayAllowances -= 1;
	}
}

/** Refuses `operation` unless this process opted into attended delivery, or runs it inside whileUserAway. */
export function requireAttendedHostDelivery(operation: HostInteraction): void {
	if (!attendedHostDelivery && awayAllowances === 0) denyHostInteraction(operation);
}
