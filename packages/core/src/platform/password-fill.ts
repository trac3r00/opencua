import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The native helper that holds the saved password; built by native/build.sh. */
export const PASSWORD_FILL_BINARY = fileURLToPath(new URL("../../native/password-fill", import.meta.url));

/** Longer than the helper waits for a Touch ID approval. */
const FILL_TIMEOUT_MILLISECONDS = 75_000;

export interface PasswordFillAnswer {
	readonly filled: boolean;
	readonly reason?: string;
}

export type PasswordFiller = (windowId: number) => Promise<PasswordFillAnswer>;

export function parsePasswordFill(output: string): PasswordFillAnswer {
	try {
		const answer: unknown = JSON.parse(output);
		if (typeof answer === "object" && answer !== null && "filled" in answer) {
			if (answer.filled === true) return { filled: true };
			if ("reason" in answer && typeof answer.reason === "string") return { filled: false, reason: answer.reason };
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return { filled: false, reason: "helper-failed" };
}

/** Has the person approve password window `windowId` with Touch ID, then enters their saved password there. */
export const fillSavedPassword: PasswordFiller = (windowId) =>
	new Promise((resolve) => {
		execFile(
			PASSWORD_FILL_BINARY,
			["fill", String(windowId)],
			{ encoding: "utf8", timeout: FILL_TIMEOUT_MILLISECONDS },
			(_error, stdout) => resolve(parsePasswordFill(stdout)),
		);
	});
