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
		async ({ window_id }) => {
			const stop = options.stopSwitch?.status();
			if (stop?.stopped === true) return refusalResult("user-stopped", describeUserStop(stop));
			const allowed = options.allowedBundleIds;
			if (allowed !== undefined && !allowed.some((id) => id.trim().toLowerCase() === PASSWORD_HOST)) {
				return refusalResult("app-not-approved", "The host restricts apps; password windows are not among them.");
			}
			const { filled, reason } = await options.fill(window_id);
			const next = reason === undefined ? undefined : NEXT_STEP[reason];
			return textResult(
				JSON.stringify({
					filled,
					...(reason === undefined ? {} : { reason }),
					...(next === undefined ? {} : { next }),
				}),
			);
		},
	);
}
