/**
 * Told right before each input event and window-server record this process posts (see coregraphics.ts and
 * skylight.ts), so that the person's presence can leave OpenCUA's own input out of the HID system's idle time (see
 * user-presence.ts and own-input-ledger.ts).
 */
let listener: (() => void) | undefined;

/** Be told before every input event this process posts (one listener; undefined removes it). */
export function onOwnInput(next: (() => void) | undefined): void {
	listener = next;
}

export function postOwnInput<T>(post: () => T): T {
	listener?.();
	return post();
}
