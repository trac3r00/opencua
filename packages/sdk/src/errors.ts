export type SdkErrorCode =
	| "USER_STOPPED"
	| "INVALID_TARGET"
	| "ELEMENT_NOT_FOUND"
	| "OBSERVATION_REQUIRED"
	| "WAIT_TIMEOUT"
	| "ABORTED"
	| "EXPECTATION_FAILED"
	| "STEP_FAILED"
	| "PLATFORM_UNSUPPORTED"
	| "STREAM_ACTIVE"
	| "MCP_TIMEOUT"
	| "MCP_SERVER_EXITED"
	| "MCP_ERROR";

export interface SdkErrorOptions {
	readonly code: SdkErrorCode;
	readonly detail?: string;
	readonly cause?: unknown;
}

export class SdkError extends Error {
	readonly code: SdkErrorCode;
	readonly detail: string | undefined;

	constructor(message: string, options: SdkErrorOptions) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "SdkError";
		this.code = options.code;
		this.detail = options.detail;
	}
}
