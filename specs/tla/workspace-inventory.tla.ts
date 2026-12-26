let alive = true;
let listed = true;
let generation = 1;
let snapshot = 1;
let verified = true;
let stale = false;

export function exitProcess() {
	if (!alive) return;
	alive = false;
}

export function changeFocus() {
	if (generation !== 1) return;
	generation = 2;
}

export function removeApplication() {
	if (alive || !listed) return;
	listed = false;
	generation = 3;
}

export function readInventory() {
	if (snapshot === generation && verified === alive) return;
	if (verified && !alive && listed) return;
	stale = listed && !alive;
	snapshot = generation;
	verified = alive;
}

export const noExitedProcess = () => !stale;
