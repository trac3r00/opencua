import type { WindowInfo } from "@opencua/core";
import { runAppleScriptSchema } from "./tool-schemas.js";
import { UNTRUSTED_CONTENT_NOTE, detectUntrustedContent } from "./untrusted-content.js";
import type { WindowsSession } from "./windows-session.js";
import type { WindowsTool } from "./windows-tools.js";

interface WindowQuery {
	readonly app: string;
	readonly field: "count" | "name" | "bounds" | "id";
	readonly index?: number;
}

// Recognize a complete literal query, not a safe-looking substring of a program.
// Neither the source nor the app name is ever sent to a script interpreter.
export function windowQuery(source: unknown, language: unknown): WindowQuery | undefined {
	if (typeof source !== "string" || source.length > 20_000) return;
	const line = source.trim();
	if (/[\r\n\u2028\u2029]/u.test(line)) return;
	if (language === "javascript") {
		const match = /^Application\("([^"\\]+)"\)\.windows(?:\.length|(?:\[(\d+)\])?\.(name|id)\(\));?$/.exec(line);
		if (!match?.[1]) return;
		const app = match[1];
		const field = match[3];
		if (field === undefined) return { app, field: "count" };
		if (field !== "name" && field !== "id") return;
		return match[2] === undefined ? { app, field } : { app, field, index: Number(match[2]) };
	}
	if (language !== undefined && language !== "applescript") return;
	const tell = /^tell (?:application|app) "([^"\\]+)" to (?:get )?(.+)$/i.exec(line);
	if (!tell?.[1] || !tell[2]) return;
	const app = tell[1];
	const expression = tell[2].toLowerCase();
	if (/^count (?:of )?(?:windows|every window)$/.test(expression)) return { app, field: "count" };
	const property = /^(name|bounds|id) of (every window|windows|front window|window ([1-9]\d*))$/.exec(expression);
	const field = property?.[1];
	if (!property || (field !== "name" && field !== "bounds" && field !== "id")) return;
	if (property[2] === "front window") return { app, field, index: 0 };
	return property[3] === undefined ? { app, field } : { app, field, index: Number(property[3]) - 1 };
}

function answer(query: WindowQuery, inventory: readonly WindowInfo[], session: WindowsSession): string {
	const name = query.app.toLowerCase().replace(/\.exe$/, "");
	const windows = inventory.filter((w) =>
		/^\d+$/.test(query.app) ? String(w.processId) === query.app : name && w.bundleId?.toLowerCase() === name,
	);
	if (!windows.length) throw new Error("No matching visible Windows application");
	if (new Set(windows.map((w) => w.processId)).size !== 1) throw new Error("Ambiguous application; specify a PID");
	// Index the original stacking order. Filtering first could silently change the requested HWND.
	const selected = query.index === undefined ? windows : windows.slice(query.index, query.index + 1);
	if (!selected.length) throw new Error("No window at that index");
	for (const window of selected) {
		session.assertReadable(window);
		session.assertAvailable(window.id);
	}
	if (query.field === "count") return String(selected.length);
	return selected
		.map((w) => {
			if (query.field === "name") return w.title;
			if (query.field === "id") return String(w.id);
			const { x, y, width, height } = w.bounds;
			return `${x}, ${y}, ${x + width}, ${y + height}`;
		})
		.join(", ");
}

export function registerWindowQuery(tool: WindowsTool, session: WindowsSession) {
	tool(
		"run_applescript",
		'Windows read-only translations only: tell application "Editor" to count windows / get name, id or bounds of every window, front window or window N. JXA: Application("Editor").windows.length, .name(), [0].id(). No AppleScript runtime. Use run_script for actions.',
		runAppleScriptSchema.strict(),
		async ({ source, language, timeout_ms }, signal) => {
			const query = windowQuery(source, language);
			if (!query)
				throw new Error("Only literal window queries are supported on Windows; use run_script for actions");
			session.check(signal);
			const start = performance.now();
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout_ms ?? 30_000)]);
			const inventory = await new Promise<WindowInfo[]>((resolve, reject) => {
				const abort = () => reject(deadline.reason);
				deadline.addEventListener("abort", abort, { once: true });
				session.driver
					.listWindows()
					.then(resolve, reject)
					.finally(() => deadline.removeEventListener("abort", abort));
			});
			session.check(deadline);
			const output = answer(query, inventory, session);
			const warnings = detectUntrustedContent([output]);
			return {
				ok: true,
				result: output.slice(0, 20_000),
				...(output.length > 20_000 ? { truncated: true, fullLength: output.length } : {}),
				...(warnings.length ? { untrusted_content: warnings, note: UNTRUSTED_CONTENT_NOTE } : {}),
				elapsedMs: Math.round(performance.now() - start),
			};
		},
	);
}
