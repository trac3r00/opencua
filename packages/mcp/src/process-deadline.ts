import { Worker } from "node:worker_threads";

/**
 * Ends this process if it is still running after `milliseconds`, whatever its main thread is doing. A permission
 * read is a synchronous native call, and one that never answers blocks that thread for good (a `--doctor` process
 * whose session had ended was sampled waiting in AEDeterminePermissionToAutomateTarget minutes later): no timer of
 * the thread's own would fire, and a handler for a polite signal would never run. So the deadline is kept on a thread
 * of its own and kills the process outright.
 */
export function armProcessDeadline(milliseconds: number): void {
	const watchdog = new Worker(`setTimeout(() => process.kill(process.pid, "SIGKILL"), ${milliseconds});`, {
		eval: true,
	});
	watchdog.unref();
}
