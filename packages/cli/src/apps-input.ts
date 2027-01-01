import type {
	ComputerInterface,
	InputDelivery,
	InvokeMenuResult,
	MacOSHostComputer,
	PinchOptions,
} from "@opencua/core";
import type { StopStatusSource } from "@opencua/core/light";
import type { Command } from "commander";
import { type GlobalOptions, type ReadCommandHost, parseInteger, parsePositiveInteger } from "./read-commands.js";
import { stopRefusalFor } from "./stop-gate.js";

type AppsInputHost = Pick<ReadCommandHost, "withComputer"> & {
	stopSwitch: StopStatusSource;
	writeOutput(jsonValue: unknown, humanValue: string): void;
};

type InputComputer = ComputerInterface &
	Partial<Pick<MacOSHostComputer, "getInputObservation" | "preflightInput" | "invokeMenu">>;

type AppInput = { command: "menu"; path: string[] } | { command: "pinch"; options: PinchOptions };

/** Run before helper relaunch and before withComputer can resolve a second, global target. */
export function assertAppsInputMode(
	commandPath: string,
	options: GlobalOptions,
	platform: NodeJS.Platform,
	delivery: InputDelivery,
): void {
	if (commandPath !== "apps menu" && commandPath !== "apps pinch") return;
	if (options.targetPid !== undefined || options.targetBundleId !== undefined) {
		throw new Error(`${commandPath} takes an app; do not pass --target-pid or --target-bundle-id`);
	}
	if (platform !== "darwin" || delivery !== "background") {
		throw new Error(`${commandPath} requires macOS background delivery`);
	}
}

export function registerAppsInputCommands(apps: Command, host: AppsInputHost): void {
	apps
		.command("menu <app> <path...>")
		.description("Invoke a macOS menu command by exact titles, one argument per level (e.g. Finder View 'as List')")
		.option("--window-id <id>", "Target a specific document; required for multiple windows", parsePositiveInteger)
		.action(async (app: string, path: string[], { windowId }: { windowId?: number }) => {
			if (path.length < 1 || path.length > 16 || path.some((title) => title.trim() === "")) {
				throw new Error("menu requires 1 to 16 non-empty menu titles");
			}
			await sendAppInput(host, app, { command: "menu", path }, windowId);
		});

	apps
		.command("pinch <app> <scale>")
		.description(
			"Pinch a macOS window at its center or at --x and --y in global screen points (not screenshot pixels)",
		)
		.option("--x <x>", "horizontal screen point, paired with --y")
		.option("--y <y>", "vertical screen point, paired with --x")
		.option("--window-id <id>", "Target a specific document; required for multiple windows", parsePositiveInteger)
		.allowExcessArguments(false)
		.action(async (app: string, raw: string, { x, y, windowId }: { x?: string; y?: string; windowId?: number }) => {
			const scale = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) ? Number(raw) : Number.NaN;
			if (!(scale > 0 && scale <= 10)) {
				throw new Error("pinch scale must be a decimal greater than 0 and at most 10");
			}
			if ((x === undefined) !== (y === undefined)) throw new Error("Pass both --x and --y, or neither");
			const options: PinchOptions = { scale };
			if (x !== undefined && y !== undefined) {
				options.position = { x: parseInteger(x, "x"), y: parseInteger(y, "y") };
			}
			await sendAppInput(host, app, { command: "pinch", options }, windowId);
		});
}

function targetedAction(
	computer: InputComputer,
	input: AppInput,
): (pid: number) => Promise<InvokeMenuResult | PinchOptions> {
	if (input.command === "menu") {
		const invoke = computer.invokeMenu?.bind(computer);
		if (!computer.capabilities.supportsAccessibility || !invoke) {
			throw new Error("Targeted menu input is unavailable");
		}
		return (pid) => invoke(pid, input.path);
	}
	const pinch = computer.pinch?.bind(computer);
	if (!pinch) throw new Error("Targeted pinch input is unavailable");
	return async () => {
		await pinch(input.options);
		return input.options;
	};
}

async function sendAppInput(host: AppsInputHost, app: string, input: AppInput, windowId?: number): Promise<void> {
	const name = app.trim().toLowerCase();
	if (!name) throw new Error("Expected a running app name, bundle id, or pid");
	await host.withComputer(async (computer: InputComputer) => {
		if (
			computer.delivery !== "background" ||
			!computer.capabilities.supportsInput ||
			typeof computer.getInputObservation !== "function" ||
			typeof computer.preflightInput !== "function"
		) {
			throw new Error("Guarded background app input is unavailable");
		}
		const menu = input.command === "menu";
		const send = targetedAction(computer, input);

		// Reads can use the first partial match; a write must name exactly one running process.
		const apps = await (computer.listAppIdentities?.() ?? computer.listApps());
		const matches = apps.filter(
			(candidate) =>
				candidate.isRunning &&
				(candidate.name.toLowerCase() === name ||
					candidate.bundleId.toLowerCase() === name ||
					String(candidate.pid) === name),
		);
		const target = matches[0];
		if (!target || !Number.isSafeInteger(target.pid) || target.pid <= 0) {
			throw new Error(`No running app matched "${app}" exactly`);
		}
		if (matches.length !== 1) throw new Error(`Ambiguous app "${app}"; use a unique bundle id or pid`);
		const { pid, bundleId } = target;
		const state = await computer.getAppState(pid, {
			requireWindow: true,
			includeScreenshot: false,
			allowOcrFallback: false,
			...(windowId === undefined ? {} : { windowId }),
			includeMenuBar: menu,
			maxElements: 1,
		});
		if (state.axUnavailable === "accessibility-permission" || (menu && !state.axAvailable)) {
			throw new Error(`Accessibility unavailable for "${app}": ${state.axUnavailable ?? "no tree"}`);
		}
		const observation = computer.getInputObservation(pid);
		if (!observation || observation.pid !== pid || observation.bundleId !== bundleId) {
			throw new Error(`No current input observation for "${app}"`);
		}
		if (windowId === undefined && (state.windowCandidates?.length ?? 0) > 1) {
			throw new Error("Multiple windows: specify --window-id from `opencua windows list`");
		}
		if (
			state.pid !== pid ||
			state.bundleId !== bundleId ||
			state.unboundWindow ||
			(state.windowId !== undefined && state.windowId !== observation.windowId) ||
			(windowId !== undefined && (state.windowId !== windowId || observation.windowId !== windowId))
		) {
			throw new Error("The requested app window was not observed; nothing was sent");
		}
		if (
			!menu &&
			(observation.windowless || !Number.isSafeInteger(observation.windowId) || observation.windowId <= 0)
		) {
			throw new Error("Pinch requires an observed app window");
		}
		if (input.command === "pinch" && input.options.position !== undefined) {
			const { x, y } = input.options.position;
			const bounds = observation.windowBounds;
			if (!(x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height)) {
				throw new Error("Pinch point is outside the observed window");
			}
		}
		const checked = await computer.preflightInput(observation, { appLevel: menu, requireSameBounds: !menu });
		if (!checked.ok) throw new Error(`${checked.reason}: ${checked.detail ?? "input refused"}`);

		const { runInInputScope } = await import("@opencua/core");
		const interruption = () => stopRefusalFor(`apps ${input.command}`, host.stopSwitch);
		const scope = { target: { pid, windowId: observation.windowId }, interruption };
		const result = await runInInputScope(scope, async () => {
			const refusal = interruption();
			if (refusal !== undefined) throw new Error(refusal);
			return await send(pid);
		});
		host.writeOutput({ ok: true, app, pid, ...result }, "ok");
	});
}
