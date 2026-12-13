import { ToolFailure, type TopLevelWindow, type WindowProbe } from "@opencua/core";

/** An app filter can hide a listed cover's row. Only the full inventory used for stacking knows it is unlisted. */
export function unlistedOccluders(windows: readonly TopLevelWindow[]) {
	const ids = new Set<number>();
	for (const window of windows) {
		for (const cover of window.stacking?.occludedBy ?? []) {
			if (cover.unlistedOwnerPid !== undefined) ids.add(cover.id);
		}
	}
	return ids.size === 0
		? {}
		: {
				unlisted_occluders: [...ids],
				occlusion_note: "IDs in unlisted_occluders cannot be observed. Do not use them as window_id.",
			};
}

/** Diagnose only a failed read, never infer modality or redirect input from overlap alone. */
export async function explainBlockedRead(
	error: unknown,
	target: { readonly pid: number; readonly windowId: number },
	probe: WindowProbe,
): Promise<unknown> {
	const { pid, windowId } = target;
	if (!(error instanceof Error)) return error;
	const failure = error instanceof ToolFailure ? error : undefined;
	if (failure !== undefined) {
		if (failure.code !== "WINDOW_NOT_ACCESSIBLE" || failure.evidence?.["reason"] !== "not-in-ax") return error;
	} else if (error.message !== `No visible target window available for pid ${pid}`) {
		return error;
	}

	// Recheck after the failure: the panel may have closed since list_windows, or the caller may never have listed it.
	const windows = await probe({ ownerPid: pid, includeOffscreen: true, withStacking: true }).catch(() => []);
	for (const window of windows) {
		if (window.ownerPid !== pid) continue;
		const panel = window.stacking?.occludedBy.find(
			(cover) => cover.unlistedOwnerPid === pid && (window.id === windowId || cover.id === windowId),
		);
		if (panel === undefined) continue;
		return new ToolFailure(
			`${error.message} An unlisted window of ${window.ownerName} covers window ${window.id}. It may be a blocking modal panel and cannot be observed by ID.`,
			{
				code: failure?.code ?? "TOOL_ERROR",
				delivery: "not_sent",
				retry: "never",
				hint: `Ask the person to resolve the blocking panel in ${window.ownerName}, then observe the app again.`,
				evidence: { ...failure?.evidence, window_id: windowId, unlisted_occluder: panel.id },
			},
		);
	}
	return error;
}
