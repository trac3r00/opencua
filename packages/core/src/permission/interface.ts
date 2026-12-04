export type PermissionKind = "screen" | "accessibility" | "input-monitoring" | "apple-events";

/** `unknown`: macOS gave no answer, as for Apple Events to an app that is not running. */
export type PermissionStatus = "not-determined" | "denied" | "authorized" | "restricted" | "unknown";

export interface PermissionInterface {
	/** For apple-events, `bundleId` names the app to be controlled. */
	check(kind: PermissionKind, bundleId?: string): Promise<PermissionStatus>;

	/**
	 * Request a macOS privacy permission prompt.
	 *
	 * Apple Events requires a target bundle identifier, supplied as the optional
	 * second argument; the app must be running for macOS to ask.
	 */
	request(kind: PermissionKind, bundleId?: string): Promise<void>;
}
