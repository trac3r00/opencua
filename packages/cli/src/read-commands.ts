import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ComputerInterface, MacOSHostComputerOptions, ScreenshotOptions } from "@opencua/core";
import type { Command } from "commander";
import type { AppsQueryOptions } from "./apps-query.js";
import { appActions, hostWindows } from "./windows-routing.js";

export type CommandResult = { readonly stdout: string; readonly stderr?: string; readonly exitCode: number };

/** This process lacks macOS Accessibility permission for the requested app read. */
export const AX_PERMISSION_EXIT_CODE = 3;

export type GlobalOptions = {
	json?: boolean;
	targetPid?: number;
	targetBundleId?: string;
	cursor?: boolean;
	background?: boolean;
};

export type HostOptions = Pick<MacOSHostComputerOptions, "display">;

/** Where a read command runs: in the CLI process, or in the daemon on behalf of a client. */
export interface ReadCommandHost {
	/** Directory relative output paths resolve against: the client's cwd. */
	readonly cwd: string;
	readonly signal?: AbortSignal;
	json(): boolean;
	withComputer<T>(action: (computer: ComputerInterface) => Promise<T>, hostOptions?: HostOptions): Promise<T>;
	emit(result: CommandResult): void;
}

type ScreenshotCommandOptions = {
	output: string;
	region?: string;
	display?: number;
	format: "png" | "jpeg";
	quality: number;
};

type AppStateCommandOptions = {
	screenshot?: boolean;
	maxElements?: number;
	windowId?: number;
	menuBar?: boolean;
};

/** The program-level options; the daemon parses each request with these same definitions. */
export function addGlobalOptions(program: Command): Command {
	return program
		.option("--json", "print machine-readable JSON output")
		.option(
			"--target-pid <pid>",
			"deliver input to a target process id using the cached app window session from get_app_state",
			parsePositiveInteger,
		)
		.option("--target-bundle-id <id>", "deliver input to the running app with this bundle identifier")
		.option(
			"--no-cursor",
			"hide the synthetic white+blue cursor overlay (shown by default to mark where input lands)",
		)
		.option(
			"--background",
			"deliver input without changing the frontmost app or moving the cursor (the default; kept for scripts that pass it)",
		);
}

export function registerScreenshotCommand(program: Command, host: ReadCommandHost): void {
	program
		.command("screenshot")
		.description("Take a screenshot")
		.option("-o, --output <path>", "output file path", "./screenshot.png")
		.option("-r, --region <x,y,w,h>", "screenshot region in global screen points")
		.option("--display <id>", "capture this display id", parseDisplayId)
		.option("-f, --format <format>", "image format: png or jpeg", parseScreenshotFormat, "png")
		.option("-q, --quality <n>", "JPEG quality from 1 to 100", parseQuality, 95)
		.action(async (options: ScreenshotCommandOptions) => host.emit(await screenshotCommand(host, options)));
}

export function registerCursorCommand(program: Command, host: ReadCommandHost): void {
	program
		.command("cursor")
		.description("Get cursor position")
		.action(async () => {
			const position = await host.withComputer((computer) => computer.getCursorPosition());
			host.emit(output(host, position, `${position.x},${position.y}`));
		});
}

export function registerScreenCommand(program: Command, host: ReadCommandHost): void {
	const command = program.command("screen").description("Get screen size");
	if (process.platform === "win32") command.option("--display <id>", "inspect a Windows display", parseDisplayId);
	command.action(async ({ display }: { display?: number }) => {
		const size = await host.withComputer(
			(computer) => computer.getScreenSize(),
			display === undefined ? {} : { display },
		);
		host.emit(output(host, size, `${size.width}x${size.height}`));
	});
}

export function registerWindowsListCommand(windows: Command, host: ReadCommandHost): void {
	windows
		.command("list")
		.description("Print all windows")
		.action(async () => {
			const windowList = await (await hostWindows()).list();
			host.emit(output(host, windowList, formatUnknown(windowList)));
		});
}

export function registerAppsListCommand(apps: Command, host: ReadCommandHost): void {
	apps
		.command("list")
		.description("Print running apps (name, bundleId, pid)")
		.action(async () => {
			const list = await host.withComputer((computer) =>
				!host.json() && computer.listAppIdentities !== undefined
					? computer.listAppIdentities()
					: computer.listApps(),
			);
			host.emit(output(host, list, list.map((app) => `${app.pid}\t${app.bundleId}\t${app.name}`).join("\n")));
		});
}

export function registerAppsStateCommand(apps: Command, host: ReadCommandHost): void {
	const query = (command: Command) =>
		command
			.option(
				"--window-id <id>",
				"WindowServer window id (required when several windows are available)",
				parsePositiveInteger,
			)
			.option("--role <role>", "Match an accessibility role, e.g. button or AXButton")
			.option("--label <label>", "Match the full label, ignoring case and whitespace differences")
			.option("--label-contains <text>", "Match part of the label")
			.option("--value-contains <text>", "Match part of the value")
			.option("--text <text>", "Match text in either the label or the value")
			.addHelpText(
				"after",
				"\nSupply at least one filter. All filters must match. Use an app name, bundle id or pid.",
			)
			.action(async (app: string, options: AppsQueryOptions) => {
				const { appsQueryCommand } = await import("./apps-query.js");
				host.emit(await appsQueryCommand(host, app, options));
			});
	query(apps.command("find <app>").description("Find matching accessibility elements and print their ids"));
	query(apps.command("wait-for <app>").description("Wait for a matching accessibility element"))
		.option("--timeout-ms <ms>", "Wait at most 1–60000 milliseconds", parseWaitTimeout, 5000)
		.option("--gone", "Wait until a complete window read shows no matching element");

	apps
		.command("state <app>")
		.description("Print an app's accessibility (AX) element tree")
		.option("--screenshot", "Include the base64 screenshot payload (large; omitted by default)")
		.option("--max-elements <count>", "Cap the accessibility elements walked", parsePositiveInteger)
		.option(
			"--window-id <id>",
			"Observe this WindowServer window id instead of the focused window",
			parsePositiveInteger,
		)
		.option("--menu-bar", "Include the application menu bar")
		.addHelpText(
			"after",
			`\nExits ${AX_PERMISSION_EXIT_CODE} with a warning on stderr when this process lacks Accessibility permission (axUnavailable: "accessibility-permission"); run \`opencua doctor\`.`,
		)
		.action(async (app: string, options: AppStateCommandOptions) =>
			host.emit(await appsStateCommand(host, app, options)),
		);
}

function parseWaitTimeout(value: string): number {
	const ms = parseInteger(value, "--timeout-ms");
	if (ms < 1 || ms > 60_000) throw new Error("--timeout-ms must be between 1 and 60000");
	return ms;
}

export function registerReadCommands(program: Command, host: ReadCommandHost): void {
	registerScreenshotCommand(program, host);
	registerCursorCommand(program, host);
	registerScreenCommand(program, host);
	registerWindowsListCommand(program.command("windows").description("Inspect windows"), host);
	const apps = program.command("apps").description("Inspect running apps and their accessibility state");
	registerAppsListCommand(apps, host);
	registerAppsStateCommand(apps, host);
}

async function screenshotCommand(host: ReadCommandHost, options: ScreenshotCommandOptions): Promise<CommandResult> {
	const region = options.region === undefined ? undefined : parseRegion(options.region);
	const hostOptions = options.display === undefined ? {} : { display: options.display };
	const screenshotOptions: ScreenshotOptions = {
		format: options.format,
		quality: options.quality,
		...(region === undefined ? {} : { region }),
	};
	const result = await host.withComputer((computer) => computer.screenshot(screenshotOptions), hostOptions);
	writeFileSync(resolve(host.cwd, options.output), result.data);
	return output(
		host,
		{
			ok: true,
			action: "screenshot",
			args: {
				output: options.output,
				format: options.format,
				quality: options.quality,
				...(region === undefined ? {} : { region }),
				...(options.display === undefined ? {} : { display: options.display }),
			},
			output: options.output,
			mimeType: result.mimeType,
			width: result.width,
			height: result.height,
		},
		`Screenshot saved to ${options.output} (${result.mimeType}, ${result.width}x${result.height})`,
	);
}

async function appsStateCommand(
	host: ReadCommandHost,
	app: string,
	options: AppStateCommandOptions,
): Promise<CommandResult> {
	const [{ getAppStateForApp }, { withoutSecrets }] = await Promise.all([appActions(), import("@opencua/core/light")]);
	const observed = await host.withComputer((computer) =>
		getAppStateForApp(computer, app, {
			...(options.maxElements === undefined ? {} : { maxElements: options.maxElements }),
			...(options.windowId === undefined ? {} : { windowId: options.windowId }),
			...(options.menuBar === true ? { includeMenuBar: true } : {}),
		}),
	);
	const state = withoutSecrets(observed);
	// The base64 screenshot dwarfs the AX tree and makes the JSON unusable for
	// programmatic consumers, so it is dropped unless explicitly requested.
	// Only the macOS host reports a missing accessibility grant, so only it loads the full core entry for the note.
	const axNote =
		state.axUnavailable === undefined
			? undefined
			: (await import("@opencua/core")).axUnavailableNote(state.axUnavailable, process.execPath);
	const payload = {
		...(options.screenshot === true ? state : { ...state, screenshotBase64: "" }),
		...(axNote === undefined ? {} : { axNote }),
	};
	const result = output(
		host,
		payload,
		[
			`${state.app} (${state.bundleId}) pid=${state.pid} frontmost=${state.frontmost} axAvailable=${state.axAvailable}${state.axUnavailable === undefined ? "" : ` axUnavailable=${state.axUnavailable}`}${state.windowId === undefined ? "" : ` window=${state.windowId}${state.windowTitle === undefined ? "" : ` (${state.windowTitle})`}`}`,
			...(state.windowCandidates ?? []).map(
				(candidate) =>
					`candidate #${candidate.id}\t${candidate.title}\t` +
					`[${candidate.bounds.x},${candidate.bounds.y},${candidate.bounds.width},${candidate.bounds.height}]`,
			),
			...state.elements.map(
				(element) =>
					`#${element.id}\t${element.role}\t${element.label ?? ""}\t` +
					`[${element.frame.x},${element.frame.y},${element.frame.width},${element.frame.height}]`,
			),
		].join("\n"),
	);
	// An empty tree from a missing grant must not read as an app without UI to a script checking the exit status.
	if (state.axUnavailable !== "accessibility-permission") {
		return result;
	}
	return { ...result, stderr: `opencua: warning: ${axNote}\n`, exitCode: AX_PERMISSION_EXIT_CODE };
}

export function output(host: ReadCommandHost, jsonValue: unknown, humanValue: string): CommandResult {
	return { stdout: host.json() ? `${toJson(jsonValue)}\n` : `${humanValue}\n`, exitCode: 0 };
}

/**
 * JSON for any value a window controller can return: a BigInt is written as its digits, a reference back to an object
 * being written as "[Circular]", and a value JSON has no form for (undefined, a function) as null.
 */
function toJson(value: unknown, space?: number): string {
	const ancestors: unknown[] = [];
	return (
		JSON.stringify(
			value,
			function (this: unknown, _key: string, item: unknown): unknown {
				if (typeof item === "bigint") {
					return item.toString();
				}
				if (typeof item !== "object" || item === null) {
					return item;
				}
				while (ancestors.length > 0 && ancestors.at(-1) !== this) {
					ancestors.pop();
				}
				if (ancestors.includes(item)) {
					return "[Circular]";
				}
				ancestors.push(item);
				return item;
			},
			space,
		) ?? "null"
	);
}

export function formatUnknown(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	return toJson(value, 2);
}

/**
 * A whole decimal integer, optionally signed and surrounded by spaces. Anything else ("12abc", "1.9", "1e3", "0x10")
 * is refused rather than truncated, so a mistyped option never silently becomes a different coordinate, pid or size.
 */
export function parseInteger(value: string, name: string): number {
	const text = value.trim();
	const number = /^[+-]?\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!Number.isSafeInteger(number)) {
		throw new Error(`${name} must be an integer`);
	}
	return number;
}

export function parsePositiveInteger(value: string): number {
	const number = parseInteger(value, "value");
	if (number <= 0) {
		throw new Error("value must be positive");
	}
	return number;
}

function parseDisplayId(value: string): number {
	if (process.platform === "win32" && !/^\d+$/.test(value)) throw new Error("--display must be a positive integer");
	return parsePositiveInteger(value);
}

function parseQuality(value: string): number {
	const quality = parsePositiveInteger(value);
	if (quality > 100) {
		throw new Error("quality must be between 1 and 100");
	}
	return quality;
}

function parseRegion(value: string): NonNullable<ScreenshotOptions["region"]> {
	if (process.platform === "win32" && value.split(",").some((part) => !/^-?\d+$/.test(part.trim())))
		throw new Error("region must be x,y,width,height in integer screen pixels");
	const parts = value.split(",").map((part) => {
		try {
			return parseInteger(part, "region value");
		} catch {
			return undefined;
		}
	});
	const [x, y, width, height] = parts;
	if (
		parts.length !== 4 ||
		x === undefined ||
		y === undefined ||
		width === undefined ||
		height === undefined ||
		width <= 0 ||
		height <= 0
	) {
		throw new Error("region must be x,y,width,height");
	}
	return { x, y, width, height };
}

function parseScreenshotFormat(value: string): ScreenshotOptions["format"] {
	if (value === "png" || value === "jpeg") {
		return value;
	}
	throw new Error("format must be png or jpeg");
}
