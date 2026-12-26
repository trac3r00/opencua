import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PasswordFiller, StopStatusSource } from "@opencua/core";
import { describeUserStop } from "@opencua/core";
import { z } from "zod/v4";
import { textResult } from "./text-result.js";
import { refusalResult } from "./tool-result.js";

const PASSWORD_HOST = "com.apple.securityagent";

const NEXT_STEP: Readonly<Record<string, string>> = {
	"no-saved-password": "No password is saved. The person enters it, or saves it once with: opencua password set",
	"touch-id-unavailable":
		"Touch ID cannot be used now (a closed lid, or no sensor). Ask the person to enter the password.",
	"not-approved": "The person did not approve it. Do not ask again unless they say so.",
	"accessibility-permission-required": "Accessibility is unavailable. Leave the prompt for the person.",
	"not-a-password-window": "Observe the system prompts again. Do not enter text.",
	"window-changed": "The approved prompt changed. Do not retry without a fresh observation and approval.",
	"window-refused-input": "Check the prompt with the person. Do not retry automatically.",
	"saved-password-unreadable": "The saved item is unavailable. Leave entry to the person.",
	"helper-app-required": "Use the signed helper or leave entry to the person.",
	"helper-failed": "The result is unknown. Check the prompt without repeating the action.",
	cancelled: "The request expired or was stopped. Do not retry.",
	"password-not-accepted": "The window is still open: the saved password may be out of date. Do not try again.",
};

export interface PasswordToolOptions {
	readonly fill: PasswordFiller;
	readonly allowedBundleIds: readonly string[] | undefined;
	readonly stopSwitch?: StopStatusSource;
}

export function registerPasswordTools(server: McpServer, options: PasswordToolOptions): void {
	server.registerTool(
		"enter_saved_password",
		{
			description:
				"Enter the saved Mac password, unseen by you, in a SecurityAgent window (systemPrompts window_id) once the person approves with Touch ID.",
			inputSchema: z.object({ window_id: z.number().int().positive() }),
			annotations: { readOnlyHint: false, destructiveHint: true },
		},
		async ({ window_id }, { signal }) => {
			const stop = options.stopSwitch?.status();
			if (stop?.stopped === true) return refusalResult("user-stopped", describeUserStop(stop));
			const allowed = options.allowedBundleIds;
			if (allowed !== undefined && !allowed.some((id) => id.trim().toLowerCase() === PASSWORD_HOST)) {
				return refusalResult("app-not-approved", "The host restricts apps; password windows are not among them.");
			}
			const stopController = new AbortController();
			const watch = options.stopSwitch
				? setInterval(() => {
						if (options.stopSwitch?.status().stopped) stopController.abort();
					}, 50)
				: undefined;
			try {
				const result = await options.fill(window_id, AbortSignal.any([signal, stopController.signal]));
				if (result.filled) return textResult(JSON.stringify({ filled: true }));
				const reason = stopController.signal.aborted ? "user-stopped" : result.reason;
				const next = reason === undefined ? undefined : NEXT_STEP[reason];
				return textResult(JSON.stringify({ filled: false, reason, next }));
			} finally {
				clearInterval(watch);
			}
		},
	);
}
