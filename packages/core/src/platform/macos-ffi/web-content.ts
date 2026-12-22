import { listProcessIds, processExecutablePath, responsibleProcess } from "./process-info.js";

/** WebKit draws each page in a process of its own, which macOS counts to the app that shows the page. */
const PAGE_PROCESS = "com.apple.WebKit.WebContent";

/** Whether the app has a WebKit page open, also when macOS does not say whose a page is. */
export function hostsWebPages(pid: number): boolean {
	const app = responsibleProcess(pid) ?? pid;
	return listProcessIds().some((id) => {
		if (processExecutablePath(id)?.includes(PAGE_PROCESS) !== true) return false;
		const owner = responsibleProcess(id);
		return owner === undefined || owner === app;
	});
}
