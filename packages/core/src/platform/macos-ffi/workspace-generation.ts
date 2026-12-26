import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";
import type { KoffiFunc } from "koffi";
import { koffi } from "./koffi.js";

type Generation = KoffiFunc<() => number>;
let generation: Generation | null | undefined;

export function workspaceGeneration(): number | undefined {
	if (process.platform !== "darwin" || !isMainThread) return undefined;
	if (generation === undefined) {
		try {
			const path = fileURLToPath(new URL("../../../native/libsckit.dylib", import.meta.url));
			generation = koffi.load(path).func("uint64_t oc_workspace_generation(void)") as Generation;
		} catch {
			generation = null;
		}
	}
	const version = generation?.();
	return version && Number.isSafeInteger(version) ? version : undefined;
}
