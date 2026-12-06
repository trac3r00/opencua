import { spawn, spawnSync } from "node:child_process";
import { constants, accessSync } from "node:fs";
import { join } from "node:path";
import { type Layout, resolveLayout } from "./layout.js";

/** The native panel (packages/core/native/permission-drag.m) that offers the helper app at a privacy list. */
export const DRAG_PANEL_BINARY = "permission-drag";

/** A shown drag panel; close() takes it away. */
export interface DragPanel {
	readonly close: () => void;
}

/** What the guide knows about the helper when it offers it at a privacy list. */
export interface DragPanelOptions {
	/**
	 * The helper holds Accessibility, so a panel started through it may read where the list is in System Settings and
	 * sits at the bottom of that list. A panel this CLI starts itself reads the list only when the app that runs the
	 * CLI (a terminal) holds Accessibility; otherwise it hangs under the System Settings window.
	 */
	readonly helperReadsLists: boolean;
	/**
	 * The list may hold an entry made for an earlier build of the helper, so the panel stays while the list names the
	 * helper. Without it the panel goes away by itself once the helper is in the list.
	 */
	readonly earlierBuildListed: boolean;
}

/** Offers the helper app for a person to drag into a System Settings privacy list. */
export interface DragPanelLauncher {
	/** Shows the panel at the list in System Settings; undefined when the native binary is missing or not executable. */
	readonly show: (app: string, title: string, options: DragPanelOptions) => DragPanel | undefined;
	/** Shows the app selected in a Finder window, to drag from there when there is no panel. */
	readonly reveal: (app: string) => void;
}

/**
 * What the helper's bundled Node runs to show the panel as one of the helper's own processes: it starts the panel,
 * passes a termination signal on to it, and ends when the panel does. macOS charges what a process reads of another
 * app to its responsible process, which for everything the helper launcher starts is the helper app.
 */
export const PANEL_HOST_SCRIPT = [
	'const { spawn } = require("node:child_process");',
	"const [binary, ...args] = process.argv.slice(1);",
	"let panel;",
	'for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => panel?.kill(signal));',
	'panel = spawn(binary, args, { stdio: "inherit" });',
	'panel.on("error", () => process.exit(1));',
	'panel.on("exit", (code) => process.exit(code ?? 0));',
].join("\n");

/**
 * The command that shows the panel. The panel gets `parent` as --parent, so it also goes away when that process is
 * killed before it could close the panel.
 */
export function dragPanelCommand(
	paths: { readonly binary: string; readonly helperExecutable: string | undefined },
	app: string,
	title: string,
	options: DragPanelOptions,
	parent: number,
): { readonly command: string; readonly args: readonly string[] } {
	const args = [
		"--app",
		app,
		"--title",
		title,
		"--parent",
		String(parent),
		...(options.earlierBuildListed ? ["--earlier-build"] : []),
	];
	return options.helperReadsLists && paths.helperExecutable !== undefined
		? { command: paths.helperExecutable, args: ["-e", PANEL_HOST_SCRIPT, paths.binary, ...args] }
		: { command: paths.binary, args };
}

function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The real launcher, which starts the panel as a child of this process. */
export function nativeDragPanel(
	print: (text: string) => void,
	layout: Pick<Layout, "nativeDir" | "helperExecutable"> = resolveLayout(),
): DragPanelLauncher {
	const binary = join(layout.nativeDir, DRAG_PANEL_BINARY);
	return {
		show: (app, title, options) => {
			if (!isExecutable(binary)) {
				return undefined;
			}
			const helperExecutable = isExecutable(layout.helperExecutable) ? layout.helperExecutable : undefined;
			const { command, args } = dragPanelCommand({ binary, helperExecutable }, app, title, options, process.pid);
			const child = spawn(command, args, { stdio: "ignore" });
			child.once("error", (error) => {
				print(`  The drag panel did not start (${error.message}); add ${app} with the + button under the list.`);
			});
			return {
				close: () => {
					child.kill("SIGTERM");
				},
			};
		},
		reveal: (app) => {
			spawnSync("/usr/bin/open", ["-R", app], { stdio: "ignore" });
		},
	};
}
