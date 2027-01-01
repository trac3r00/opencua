import { windowLeased } from "@opencua/core/windows";
import { z } from "zod/v4";
import type { WindowsSession } from "./windows-session.js";
import type { WindowsTool } from "./windows-tools.js";

const schema = z.strictObject({
	op: z.enum(["open", "close", "listen"]),
	url: z.string().optional(),
	frame: z.tuple([z.int(), z.int(), z.int().min(200).max(7680), z.int().min(150).max(4320)]).optional(),
	pid: z.int().positive().optional(),
	duration_ms: z.int().min(50).max(10_000).optional(),
	pointers: z.enum(["single", "multi"]).optional(),
});

export function registerWindowsSurface(tool: WindowsTool, session: WindowsSession) {
	tool(
		"surface",
		"Owned, nonactivating WebView2 window. Open with url (http(s) or opencua:board) and frame [x,y,w,h]; use the returned app and window_id. Close or check playing state by pid. Requires OpenCuaSurface.exe.",
		schema,
		async (input, signal) => {
			const surfaces = session.driver.surfaces;
			if (!surfaces) throw new Error("This driver does not provide Windows surfaces");
			if (input.op === "close") {
				if (!input.pid) throw new Error("close needs an owned pid");
				await surfaces.close(input.pid);
				return { closed: input.pid, open: surfaces.pids() };
			}
			session.check(signal);
			if (input.op === "listen") {
				if (!input.pid) throw new Error("listen needs an owned pid");
				return surfaces.listen(input.pid, input.duration_ms ?? 1000, signal);
			}
			if (!input.url || !input.frame) throw new Error("open needs url and frame [x,y,width,height]");
			if (session.approvals.decide("OpenCuaSurface") !== "approved") throw new Error("app-not-approved");
			const [x, y, width, height] = input.frame;
			const opened = await surfaces.open(
				{
					url: input.url,
					frame: { x, y, width, height },
					title: input.url === "opencua:board" ? "opencua board" : "opencua",
					...(input.pointers ? { pointers: input.pointers } : {}),
				},
				signal,
				(pid, windowId) => session.retireSurface(pid, windowId),
			);
			try {
				const window = await session.resolve(opened.pid, opened.windowId);
				session.check(signal);
				if (window.bundleId?.toLowerCase() !== "opencuasurface" || surfaces.windowId(opened.pid) !== window.id)
					throw new Error("Surface process mismatch");
				const target = { appPid: opened.pid, windowId: window.id };
				const holder = session.claims?.claim(target, "opened");
				if (holder) throw windowLeased(target, holder, "observation");
				return {
					pid: opened.pid,
					window_id: opened.windowId,
					app: String(opened.pid),
					title: opened.title,
					pointers: opened.pointers,
					window_bounds: window.bounds,
				};
			} catch (error) {
				if (surfaces.windowId(opened.pid) === opened.windowId) await surfaces.close(opened.pid);
				throw error;
			}
		},
	);
}
