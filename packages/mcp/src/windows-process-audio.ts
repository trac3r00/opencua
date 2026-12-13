import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { WindowInfo } from "@opencua/core";
import { PROCESS_LOOPBACK } from "./windows-loopback.js";

export type StartWindowsAudio = (
	window: WindowInfo,
	path: string,
	seconds: number,
	authorize: () => Promise<void>,
) => { ready: Promise<void>; done: Promise<void>; stop: () => void };

/** One MTA per recording. EOF stops capture even when the parent exits unexpectedly. */
export const startWindowsAudio: StartWindowsAudio = (window, path, seconds, authorize) => {
	if (process.platform !== "win32") throw new Error("Process audio requires Windows");
	const script = Buffer.from(PROCESS_LOOPBACK, "utf16le").toString("base64");
	const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-MTA", "-EncodedCommand", script], {
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
		env: {
			...process.env,
			OC_AUDIO_PID: String(window.processId),
			OC_AUDIO_HWND: String(window.id),
			OC_AUDIO_FILE: path,
			OC_AUDIO_SECONDS: String(seconds),
		},
	});
	const lines = createInterface({ input: child.stdout });
	let requested = false;
	let authorized = false;
	let started = false;
	let completed = false;
	let fault: Error | undefined;
	let timer: NodeJS.Timeout;
	function fail(error: Error) {
		fault ??= error;
		child.kill();
	}
	const ready = new Promise<void>((resolve, reject) => {
		timer = setTimeout(() => fail(new Error("Windows audio startup timed out")), 12_000);
		child.once("error", fail);
		child.stdin.once("error", fail);
		lines.once("error", fail);
		lines.on("line", (line) => {
			if (line === "AUDIO_PREPARED" && !requested && !authorized) {
				void authorize().then(() => {
					if (requested || fault || child.exitCode !== null) return;
					authorized = true;
					child.stdin.write("begin\n");
				}, fail);
			} else if (line === "AUDIO_READY" && authorized && !started && !requested) {
				started = true;
				clearTimeout(timer);
				resolve();
			} else if (line === "AUDIO_DONE") completed = true;
			else if (line.startsWith("AUDIO_ERROR ")) fault = new Error(`Windows audio: ${line.slice(12)}`);
		});
		child.once("close", () => {
			clearTimeout(timer);
			lines.close();
			if (!started) reject(fault ?? new Error("Windows audio failed to start"));
		});
	});
	const done = new Promise<void>((resolve, reject) => {
		child.once("close", (code) => {
			if (fault || code !== 0 || !requested || !completed || !started)
				reject(fault ?? new Error("Windows audio ended unexpectedly"));
			else resolve();
		});
	});
	return {
		ready,
		done,
		stop() {
			if (requested || child.exitCode !== null || child.signalCode !== null) return;
			requested = true;
			clearTimeout(timer);
			timer = setTimeout(() => fail(new Error("Windows audio shutdown timed out")), 2000);
			if (started) child.stdin.end();
			else child.kill();
		},
	};
};
