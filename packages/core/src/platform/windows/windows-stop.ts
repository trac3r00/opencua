import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { StopSwitch as SharedStopSwitch } from "../stop-switch.js";

/** Keep evidence of a takeover even when the entire stop/resume falls between two requests. */
export class WindowsStopSwitch extends SharedStopSwitch {
	private readonly generationPath = `${this.path}.generation`;

	generation(): string {
		try {
			return readFileSync(this.generationPath, "utf8");
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
			throw error;
		}
	}

	override resume(): boolean {
		if (!this.status().stopped) return false;
		// Publish before lifting the stop: failure must leave input disabled.
		const generation = randomUUID();
		const temporary = `${this.generationPath}.${generation}.tmp`;
		writeFileSync(temporary, generation, { flag: "wx", mode: 0o600 });
		try {
			renameSync(temporary, this.generationPath);
		} finally {
			rmSync(temporary, { force: true });
		}
		return super.resume();
	}
}

// Keep the original constructor and type on non-Windows hosts.
export type StopSwitch = SharedStopSwitch;
export const StopSwitch = process.platform === "win32" ? WindowsStopSwitch : SharedStopSwitch;
