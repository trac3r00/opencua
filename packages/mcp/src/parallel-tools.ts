import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type GuardedComputerInterface, resolveAppPid, systemUiTargetOf, withCursorIdentity } from "@opencua/core";
import type { GuardedSession } from "./guarded-session.js";
import { type ScreenSession, screenTargetOf } from "./screen-session.js";
import { createRunStepDriver, expectFromInput } from "./step-actions.js";
import type { ToolContent, ToolResult } from "./tool-result.js";
import { observeAppsSchema, parseRunSteps, runParallelSchema } from "./tool-schemas.js";

interface AppOutcome {
	readonly app: string;
	readonly result?: ToolResult;
	readonly error?: string;
}

async function resolveTargets<T extends { readonly app: string }>(
	computer: GuardedComputerInterface,
	entries: readonly T[],
) {
	// Share even a failed lookup, but never enumerate for numeric PIDs or carry a snapshot into the next call.
	const enumerate = async () => computer.listAppIdentities?.() ?? computer.listApps();
	let snapshot: ReturnType<typeof enumerate> | undefined;
	const identities = {
		listApps() {
			snapshot ??= enumerate();
			return snapshot;
		},
	};
	const targets = await Promise.all(
		entries.map(async (entry) => {
			const { app } = entry;
			const screen = screenTargetOf(app);
			if (screen !== undefined) return { app, screen };
			// Like GuardedSession.resolvePid, reject reserved targets before partial matching (Dock vs Docker).
			if (systemUiTargetOf(app) !== undefined) {
				return {
					app,
					error: `"${app}" is a system UI target, not an app: get_app_state, find_elements, click and perform_secondary_action take it. Nothing was sent.`,
				};
			}
			try {
				return { entry, pid: await resolveAppPid(identities, app) };
			} catch (error: unknown) {
				return { app, error: error instanceof Error ? error.message : String(error) };
			}
		}),
	);
	const pids = targets.flatMap((target) => (target.pid === undefined ? [] : [target.pid]));
	if (new Set(pids).size !== pids.length) {
		throw new Error("each entry must target a different app process; app aliases cannot share a parallel call");
	}
	return targets;
}

async function settle(app: string, run: () => Promise<ToolResult>): Promise<AppOutcome> {
	try {
		return { app, result: await run() };
	} catch (error: unknown) {
		return { app, error: error instanceof Error ? error.message : String(error) };
	}
}

function parsedText(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/**
 * One answer for several apps: each app's own answer, parsed, under its name, with every image
 * kept and indexed so the caller can tell whose window it shows. The call is an error only when
 * every app failed, so one busy app does not hide what the others did.
 */
function combine(key: "apps" | "batches", outcomes: readonly AppOutcome[]): ToolResult {
	const images: ToolContent[] = [];
	const entries = outcomes.map((outcome) => {
		if (outcome.result === undefined) {
			return { app: outcome.app, ok: false, error: outcome.error ?? "failed without a message" };
		}
		const texts: unknown[] = [];
		const imageIndexes: number[] = [];
		for (const item of outcome.result.content) {
			if (item.type === "text") {
				texts.push(parsedText(item.text));
			} else {
				imageIndexes.push(images.length);
				images.push(item);
			}
		}
		return {
			app: outcome.app,
			ok: outcome.result.isError !== true,
			result: texts.length === 1 ? texts[0] : texts,
			...(imageIndexes.length === 0 ? {} : { images: imageIndexes }),
		};
	});
	return {
		content: [{ type: "text", text: JSON.stringify({ [key]: entries }) }, ...images],
		...(entries.every((entry) => !entry.ok) ? { isError: true } : {}),
	};
}

export function registerParallelTools(
	server: McpServer,
	session: GuardedSession,
	computer: GuardedComputerInterface,
	screen?: ScreenSession,
): void {
	// One cursor identity per app process, kept for the most recent processes only.
	const cursors = new Map<number, string>();
	const cursorFor = (pid: number): string => {
		let cursor = cursors.get(pid);
		if (cursor === undefined) {
			cursor = randomUUID();
			cursors.set(pid, cursor);
			if (cursors.size > 64) {
				const oldest = cursors.keys().next().value;
				if (oldest !== undefined) cursors.delete(oldest);
			}
		}
		return cursor;
	};
	async function runTargets<T extends { readonly app: string }>(
		entries: readonly T[],
		run: (entry: T, app: string) => Promise<ToolResult>,
		concurrent = true,
		observeScreen?: ReturnType<ScreenSession["batchObserver"]>,
	): Promise<AppOutcome[]> {
		const targets = await resolveTargets(computer, entries);
		const dispatch = async (target: (typeof targets)[number]): Promise<AppOutcome> => {
			if (target.screen !== undefined) {
				const { app, screen } = target;
				if (!observeScreen) return { app, error: "Use click or scroll with a screen token, not run_parallel." };
				return settle(app, () => observeScreen(screen));
			}
			if (target.pid === undefined) return target;
			const { entry, pid } = target;
			return settle(entry.app, () => withCursorIdentity(cursorFor(pid), () => run(entry, String(pid))));
		};
		if (concurrent) return Promise.all(targets.map(dispatch));
		const outcomes: AppOutcome[] = [];
		for (const target of targets) outcomes.push(await dispatch(target));
		return outcomes;
	}

	server.registerTool(
		"observe_apps",
		{
			description:
				"Observe distinct apps and displays (screen or screen:<id>) together. Each gets its own token. Use screen tokens with click or scroll, app tokens with run_parallel. Text-only unless include_screenshot adds indexed images. diff_only and element_format apply to apps; max_elements applies to both. Failures are per target.",
			inputSchema: observeAppsSchema,
			annotations: { readOnlyHint: true, destructiveHint: false },
		},
		async (input) => {
			return combine(
				"apps",
				await runTargets(
					input.apps.map((app) => ({ app })),
					(_entry, app) =>
						session.observe({
							app,
							diffOnly: input.diff_only === true,
							includeScreenshot: input.include_screenshot === true,
							...(input.max_elements === undefined ? {} : { maxElements: input.max_elements }),
							elementFormat: input.element_format ?? "table",
						}),
					true,
					screen?.batchObserver({
						includeScreenshot: input.include_screenshot === true,
						...(input.max_elements === undefined ? {} : { maxElements: input.max_elements }),
					}),
				),
			);
		},
	);

	server.registerTool(
		"run_parallel",
		{
			description:
				"Run a validated step batch per distinct app. Background runs concurrently; attended serializes. Returns each result and next token; failures do not stop others.",
			inputSchema: runParallelSchema,
			annotations: { readOnlyHint: false, destructiveHint: true },
		},
		async (input, extra) => {
			const batches = input.batches.map((batch, index) => ({
				...batch,
				steps: parseRunSteps(batch.steps, "run_parallel", `batches[${index}].steps`),
			}));
			const driver = createRunStepDriver(computer);
			const options = { fullState: input.full_state === true, includeScreenshot: input.include_screenshot === true };
			return combine(
				"batches",
				await runTargets(
					batches,
					(batch, app) =>
						session.runSteps(
							batch.observation_token,
							app,
							batch.steps,
							expectFromInput(batch.expect),
							driver,
							options,
							{ signal: extra.signal, ...(input.pace === undefined ? {} : { pace: input.pace }) },
						),
					computer.delivery === "background",
				),
			);
		},
	);
}
