import { setTimeout as sleep } from "node:timers/promises";
import type { AppState, ElementQuery } from "@opencua/core";
import {
	describeQuery,
	hasElementMatch,
	incompleteWindowTree,
	matchElements,
	resolveAppPid,
	withoutSecret,
} from "@opencua/core/light";
import { AX_PERMISSION_EXIT_CODE, type CommandResult, type ReadCommandHost, output } from "./read-commands.js";

export type AppsQueryOptions = ElementQuery & {
	windowId?: number;
	timeoutMs?: number;
	gone?: boolean;
};

function unreadableWindow(state: AppState, pid: number, windowId?: number): string | undefined {
	if (state.pid !== pid) return `Expected pid ${pid}, but observed ${state.pid}.`;
	if (state.axUnavailable === "accessibility-permission") {
		return "Missing macOS Accessibility permission. Run `opencua doctor`.";
	}
	if (windowId === undefined && state.windowCandidates && state.windowCandidates.length > 1) {
		const choices = state.windowCandidates.map(({ id, title }) => `#${id} ${title}`).join(", ");
		return `Multiple windows. Choose one with --window-id: ${choices}`;
	}
	if (state.windowless || state.appOnly || state.unboundWindow || !state.windowId) {
		return "No app window was observed. Check `opencua windows list`.";
	}
	if (windowId !== undefined && state.windowId !== windowId) {
		return `Expected window #${windowId}, but observed #${state.windowId}.`;
	}
	if (!state.axAvailable || state.axUnavailable || state.windowContentUnavailable) {
		return "Window content is inaccessible to macOS Accessibility.";
	}
	if (state.treeOmitted || state.treeSkipped || state.elements.length === 0) {
		return "The window did not return a readable accessibility tree.";
	}
	return undefined;
}

function queryResult(
	host: ReadCommandHost,
	state: AppState,
	query: ElementQuery,
	options: AppsQueryOptions,
): CommandResult | undefined {
	const { app, bundleId, pid, windowId, windowTitle } = state;
	const waitingForGone = options.timeoutMs !== undefined && options.gone === true;
	if (waitingForGone && hasElementMatch(state.elements, query)) return undefined;
	const matches = (waitingForGone ? [] : matchElements(state.elements, query)).map(({ element }) => ({
		id: element.id,
		role: element.role,
		label: withoutSecret(element).label,
		value: element.secure ? null : withoutSecret(element).value,
		frame: element.frame,
	}));
	const partial = incompleteWindowTree(state) !== undefined;
	// A partial walk can prove presence, never absence.
	if (partial && matches.length === 0) {
		return failure(host, app, "unknown", "Accessibility read was truncated; cannot determine absence.");
	}
	const found = matches.length > 0;
	if (options.timeoutMs !== undefined && found === Boolean(options.gone)) return undefined;
	const status = found ? "found" : options.gone ? "gone" : "not-found";
	const ok = status !== "not-found";
	const header = `${app} pid=${pid} window=${windowId} ${describeQuery(query)}`;
	const lines = matches.map(({ id, role, label, value }) => `#${id}\t${role}\t${label ?? ""}\t${value ?? ""}`);
	if (!found) lines.push(options.gone ? "Gone" : "No matches");
	if (status === "not-found") {
		lines.push(`Inspect roles and labels with \`opencua apps state ${pid} --window-id ${windowId}\`.`);
	}
	if (partial) lines.push("Partial results: accessibility read was truncated.");
	const payload = { ok, status, app, bundleId, pid, windowId, windowTitle, query, partial, matches };
	return { ...output(host, payload, [header, ...lines].join("\n")), exitCode: ok ? 0 : 1 };
}

function failure(host: ReadCommandHost, app: string, status: string, error: string, exitCode = 1): CommandResult {
	const stdout = host.json() ? `${JSON.stringify({ ok: false, app, status, error })}\n` : "";
	return { stdout, stderr: `opencua: ${app}: ${error}\n`, exitCode };
}

export async function appsQueryCommand(
	host: ReadCommandHost,
	app: string,
	options: AppsQueryOptions,
): Promise<CommandResult> {
	const { windowId, timeoutMs, gone, ...query } = options;
	if (!app.trim()) throw new Error("Specify an app name, bundle id or pid.");
	const filters = Object.values(query);
	if (!filters.length || filters.some((value) => !value.trim())) {
		throw new Error("Supply non-empty filters: --role, --label, --label-contains, --value-contains or --text.");
	}
	if (host.signal?.aborted) return failure(host, app, "cancelled", "Query cancelled.", 130);
	const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : performance.now() + timeoutMs;
	const controller = new AbortController();
	const { signal } = controller;
	const cancel = () => controller.abort("cancelled");
	const expire = () => controller.abort("timeout");
	const remaining = () => {
		const ms = deadline - performance.now();
		// A synchronous AX walk can finish after the deadline before the timer gets a turn.
		if (ms <= 0) expire();
		signal.throwIfAborted();
		return Math.ceil(ms);
	};

	const observe = () =>
		host.withComputer(async (computer) => {
			remaining();
			const pid = await resolveAppPid(computer, app);
			let target = windowId;
			for (;;) {
				const ms = remaining();
				const state = await computer.getAppState(pid, {
					includeScreenshot: false,
					allowOcrFallback: false,
					probe: true,
					// In attended mode requireWindow could activate a hidden app. Reject missing windows ourselves.
					requireWindow: computer.delivery !== "attended",
					...(target === undefined ? {} : { windowId: target }),
					...(timeoutMs === undefined ? {} : { settleMs: 0, timeoutMs: ms }),
				});
				remaining();
				const reason = unreadableWindow(state, pid, target);
				if (reason) {
					const code = state.axUnavailable === "accessibility-permission" ? AX_PERMISSION_EXIT_CODE : 1;
					return failure(host, app, "unknown", reason, code);
				}
				const result = queryResult(host, state, query, options);
				if (result) return result;
				// A focus change must not satisfy --gone by switching to another document.
				target = state.windowId;
				await sleep(Math.min(100, remaining()), undefined, { signal });
			}
		});

	// App lookup and a native read need not be abortable. Stop waiting immediately, but let
	// withComputer finish its own cleanup; a late read cannot emit a result or start another poll.
	const stopped = new Promise<never>((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	const timer = timeoutMs === undefined ? undefined : setTimeout(expire, timeoutMs);
	host.signal?.addEventListener("abort", cancel, { once: true });
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const result = await Promise.race([stopped, observe()]);
		remaining();
		return result;
	} catch (error) {
		if (!signal.aborted) throw error;
		if (signal.reason === "cancelled") return failure(host, app, "cancelled", "Query cancelled.", 130);
		const condition = gone ? "disappearance of" : "a match for";
		return failure(
			host,
			app,
			"timeout",
			`Timed out after ${timeoutMs} ms waiting for ${condition} ${describeQuery(query)}.`,
		);
	} finally {
		clearTimeout(timer);
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		host.signal?.removeEventListener("abort", cancel);
	}
}
