import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * The login services `opencua history start` installed while OpenCUA still had cua-history. This version has no
 * recorder for them to run, so uninstall stops and removes one that belongs to its installation.
 */
export const RETIRED_HISTORY_LABELS = ["com.opencua.cua_history", "com.apple_cua.cua_history"] as const;

export function retiredHistoryAgentPath(homeDirectory: string): string {
	return join(homeDirectory, "Library", "LaunchAgents", `${RETIRED_HISTORY_LABELS[0]}.plist`);
}

type LaunchctlResult = { readonly code: number; readonly stderr: string };

export interface RetiredHistoryOptions {
	readonly homeDirectory: string;
	readonly uid?: number;
	readonly launchctl?: (arguments_: readonly string[]) => Promise<LaunchctlResult>;
}

/** `launchctl print` exits 113 for a service that is not loaded. */
const NOT_LOADED = 113;

async function runLaunchctl(arguments_: readonly string[]): Promise<LaunchctlResult> {
	try {
		const result = await execFileAsync("/bin/launchctl", [...arguments_], { encoding: "utf8" });
		return { code: 0, stderr: result.stderr };
	} catch (error: unknown) {
		if (error instanceof Error && "code" in error && typeof error.code === "number") {
			const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : error.message;
			return { code: error.code, stderr };
		}
		throw error;
	}
}

/** Stops the retired cua-history login service and removes its LaunchAgent; what it recorded is left alone. */
export async function removeRetiredHistoryService(options: RetiredHistoryOptions): Promise<void> {
	const launchctl = options.launchctl ?? runLaunchctl;
	const domain = `gui/${options.uid ?? userInfo().uid}`;
	for (const label of RETIRED_HISTORY_LABELS) {
		const target = `${domain}/${label}`;
		const status = await launchctl(["print", target]);
		if (status.code === 0) {
			const unloaded = await launchctl(["bootout", target]);
			if (unloaded.code !== 0) {
				throw new Error(`Could not stop the cua-history login service: ${unloaded.stderr}`);
			}
		} else if (status.code !== NOT_LOADED) {
			throw new Error(`Could not inspect the cua-history login service: ${status.stderr}`);
		}
		await rm(join(options.homeDirectory, "Library", "LaunchAgents", `${label}.plist`), { force: true });
	}
}
