import { mkdirSync, rmSync, statSync } from "node:fs";

const LOCK_WAIT_MS = 250;
const LOCK_STALE_MS = 2_000;
const lockPause = new Int32Array(new SharedArrayBuffer(4));

function takeLock(lock: string): boolean {
	try {
		mkdirSync(lock);
		return true;
	} catch {
		return false;
	}
}

/**
 * Runs `write` while holding `<path>.lock`, so agent processes starting at once never drop each other's entries from a
 * shared state file. The files it guards are cosmetic (cursor labels and colors), so a lock not taken in time skips
 * the write and returns false rather than holding the input that triggered it.
 */
export function withFileLock(path: string, write: () => void): boolean {
	const lock = `${path}.lock`;
	const started = Date.now();
	while (!takeLock(lock)) {
		try {
			if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
		} catch {
			// The holder released it meanwhile.
		}
		// A holder older than the stale limit is removed above, so waiting past that limit means the lock cannot be
		// taken at all.
		if (Date.now() - started > LOCK_STALE_MS + LOCK_WAIT_MS) return false;
		Atomics.wait(lockPause, 0, 0, 2);
	}
	try {
		write();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
	return true;
}
