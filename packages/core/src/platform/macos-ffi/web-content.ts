import { listProcessIds, processExecutablePath, responsibleProcess } from "./process-info.js";

/** WebKit draws each page in a process of its own, which macOS counts to the app that shows the page. */
const PAGE_PROCESS = "com.apple.WebKit.WebContent";

export function hostsWebPages(pid: number): boolean {
	const owner = responsibleProcess(pid) ?? pid;
	return listProcessIds().some(
		(id) => processExecutablePath(id)?.includes(PAGE_PROCESS) === true && responsibleProcess(id) === owner,
	);
}
