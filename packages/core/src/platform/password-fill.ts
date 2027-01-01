import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StopSwitch } from "./stop-switch.js";

/** The native helper that holds the saved password; built by native/build.sh. */
export const PASSWORD_FILL_BINARY = fileURLToPath(new URL("../../native/password-fill", import.meta.url));

/** Longer than the helper waits for a Touch ID approval. */
const FILL_TIMEOUT_MILLISECONDS = 75_000;

export interface PasswordFillAnswer {
	readonly filled: boolean;
	readonly reason?: string;
}

export type PasswordFiller = (windowId: number, signal?: AbortSignal) => Promise<PasswordFillAnswer>;

export function parsePasswordFill(output: string): PasswordFillAnswer {
	try {
		const answer: unknown = JSON.parse(output);
		if (typeof answer === "object" && answer !== null && "filled" in answer) {
			if (answer.filled === true) return { filled: true };
			if ("reason" in answer && typeof answer.reason === "string") return { filled: false, reason: answer.reason };
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return { filled: false, reason: "helper-failed" };
}

/** Runs the binary named after it and passes its answer on; the helper app's launcher evaluates it. */
const HOST_SCRIPT = [
	"const { spawnSync } = require('node:child_process');",
	"const [binary, ...args] = process.argv.slice(1);",
	"process.exitCode = spawnSync(binary, args, { stdio: 'inherit' }).status ?? 1;",
].join(" ");

/** The signed helper app this process runs in, if it does. */
export function helperAppOf(executable: string): string | undefined {
	return /^(.*\/opencua-mcp\.app)\/Contents\//.exec(executable)?.[1];
}

/**
 * How the helper is started. Opened as an app it runs in the person's login session, whatever session this process
 * belongs to: macOS keeps the login keychain and Touch ID from one that came in over SSH, as a terminal server's does.
 * The helper app also holds the Accessibility grant that filling a window needs.
 */
export function passwordHelperCommand(
	args: readonly string[],
	helperApp: string,
	outputPath: string,
): { readonly command: string; readonly args: readonly string[] } {
	return {
		command: "/usr/bin/open",
		args: [
			...["-n", "-g", "-W", "--stdout", outputPath, "-a", helperApp],
			...["--args", "-e", HOST_SCRIPT, PASSWORD_FILL_BINARY, ...args],
		],
	};
}

/** What the helper printed for one command (`status`, `set`, `remove`, `fill <window>`); empty when it did not run. */
export async function runPasswordHelper(
	args: readonly string[],
	helperApp: string,
	timeout?: number,
	signal?: AbortSignal,
): Promise<string> {
	if (signal?.aborted) return JSON.stringify({ filled: false, reason: "cancelled" });
	const directory = await mkdtemp(join(tmpdir(), "opencua-password-"));
	const stopHelper = (): void => {
		void rm(directory, { recursive: true, force: true }).catch(() => undefined);
	};
	const onAbort = (): void => {
		stopHelper();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	if (signal?.aborted) stopHelper();
	const stopAfter = timeout ?? (args[0] === "fill" ? FILL_TIMEOUT_MILLISECONDS : undefined);
	const timer = stopAfter === undefined ? undefined : setTimeout(stopHelper, stopAfter);
	try {
		const outputPath = join(directory, "answer");
		const request =
			args[0] === "fill"
				? [...args, directory, new StopSwitch().path, String(Date.now() + (timeout ?? FILL_TIMEOUT_MILLISECONDS))]
				: args;
		const run = passwordHelperCommand(request, helperApp, outputPath);
		await new Promise<void>((resolve) => {
			execFile(run.command, run.args, { timeout, signal }, () => resolve());
		});
		return await readFile(outputPath, "utf8").catch(() => "");
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		await rm(directory, { recursive: true, force: true });
	}
}

/** Has the person approve password window `windowId` with Touch ID, then enters their saved password there. */
export const fillSavedPassword: PasswordFiller = async (windowId, signal) => {
	if (signal?.aborted) return { filled: false, reason: "cancelled" };
	const helperApp = helperAppOf(process.execPath);
	if (helperApp === undefined) return { filled: false, reason: "helper-app-required" };
	return parsePasswordFill(
		await runPasswordHelper(["fill", String(windowId)], helperApp, FILL_TIMEOUT_MILLISECONDS, signal),
	);
};
