/* Adapted from minpeter/agent-iphone v0.2.0 agent-iphone-mcp/src/schemas.rs & server.rs (MIT License). */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	type PhoneActionRequest,
	PhoneClient,
	type PhoneClientOptions,
	PhoneGuardError,
	PhonePolicyError,
	PhoneSelectorError,
	type ToolFailureFields,
} from "@opencua/core/light";
import { z } from "zod";
import { failurePayload } from "./tool-errors.js";

const PHONE_TOOL_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true } as const;

function toPhoneActionRequest(raw: Record<string, unknown>): PhoneActionRequest {
	const action = typeof raw["action"] === "string" ? raw["action"] : "";
	const coordSpace = raw["coord_space"] ?? raw["coordSpace"];
	const direction = raw["direction"];
	const button = raw["button"];
	const target = raw["target"];
	const fromX = raw["from_x"] ?? raw["fromX"];
	const fromY = raw["from_y"] ?? raw["fromY"];
	const toX = raw["to_x"] ?? raw["toX"];
	const toY = raw["to_y"] ?? raw["toY"];
	const durationMs = raw["duration_ms"] ?? raw["durationMs"];
	const bundleId = raw["bundle_id"] ?? raw["bundleId"];
	const expectedObservationId = raw["expected_observation_id"] ?? raw["expectedObservationId"];
	const confirmRisky = raw["confirm_risky"] ?? raw["confirmRisky"];
	const observeAfter = raw["observe_after"] ?? raw["observeAfter"];
	const sessionKey = raw["session_key"] ?? raw["sessionKey"];
	const [expectText] = [raw["expect_text"], raw["expectText"]].flatMap((value) => {
		if (value === undefined) return [];
		if (typeof value === "string") return [value];
		throw new PhoneSelectorError("INVALID_ARGUMENT", "expect_text must be a string");
	});
	const [expectTimeoutMs] = [raw["expect_timeout_ms"], raw["expectTimeoutMs"]].flatMap((value) => {
		if (value === undefined) return [];
		if (typeof value === "number") return [value];
		throw new PhoneSelectorError("INVALID_ARGUMENT", "expect_timeout_ms must be a number");
	});

	return {
		action,
		...(expectText === undefined ? {} : { expectText }),
		...(expectTimeoutMs === undefined ? {} : { expectTimeoutMs }),
		...(typeof target === "string" || (typeof target === "object" && target !== null)
			? { target: target as string | Record<string, unknown> }
			: {}),
		...(typeof raw["x"] === "number" ? { x: raw["x"] } : {}),
		...(typeof raw["y"] === "number" ? { y: raw["y"] } : {}),
		...(typeof fromX === "number" ? { fromX } : {}),
		...(typeof fromY === "number" ? { fromY } : {}),
		...(typeof toX === "number" ? { toX } : {}),
		...(typeof toY === "number" ? { toY } : {}),
		...(coordSpace === "pixel" || coordSpace === "point" || coordSpace === "normalized" || coordSpace === "hid"
			? { coordSpace }
			: {}),
		...(typeof direction === "string"
			? { direction: direction as NonNullable<PhoneActionRequest["direction"]> }
			: {}),
		...(typeof raw["distance"] === "number" ? { distance: raw["distance"] } : {}),
		...(typeof durationMs === "number" ? { durationMs } : {}),
		...(typeof raw["scale"] === "number" ? { scale: raw["scale"] } : {}),
		...(typeof raw["text"] === "string" ? { text: raw["text"] } : {}),
		...(typeof raw["key"] === "string" ? { key: raw["key"] } : {}),
		...(typeof button === "string" ? { button: button as NonNullable<PhoneActionRequest["button"]> } : {}),
		...(typeof raw["clear"] === "boolean" ? { clear: raw["clear"] } : {}),
		...(typeof raw["submit"] === "boolean" ? { submit: raw["submit"] } : {}),
		...(typeof bundleId === "string" ? { bundleId } : {}),
		...(typeof raw["url"] === "string" ? { url: raw["url"] } : {}),
		...(typeof expectedObservationId === "string" ? { expectedObservationId } : {}),
		...(typeof confirmRisky === "boolean" ? { confirmRisky } : {}),
		...(typeof observeAfter === "boolean" ? { observeAfter } : {}),
		...(typeof sessionKey === "string" ? { sessionKey } : {}),
	};
}

function jsonReply(
	payload: unknown,
	image?: { readonly base64: string; readonly mimeType: "image/png" | "image/jpeg" },
) {
	return {
		content: [
			{ type: "text" as const, text: JSON.stringify(payload) },
			...(image === undefined ? [] : [{ type: "image" as const, data: image.base64, mimeType: image.mimeType }]),
		],
	};
}

type CompletedStep = Awaited<ReturnType<PhoneClient["act"]>>;

/** The client throws a ToolFailure once it asked the backend to act; any other error came before that. */
function phoneFailure(error: unknown, message: string): ToolFailureFields {
	const { failure } = failurePayload(error);
	if (failure !== undefined) return failure;
	if (error instanceof PhonePolicyError || error instanceof PhoneGuardError || error instanceof PhoneSelectorError) {
		const retry =
			error.code === "STALE_OBSERVATION" || error.code === "RATE_LIMITED" || error.code === "PUSH_BANNER_BLOCKING"
				? "safe"
				: "never";
		const evidence = "details" in error && error.details !== undefined ? error.details : undefined;
		return {
			code: error.code,
			delivery: "not_sent",
			retry,
			hint: message,
			...(evidence === undefined ? {} : { evidence }),
		};
	}
	return { code: "PHONE_ERROR", delivery: "not_sent", retry: "never", hint: message };
}

function errorReply(error: unknown, completed: readonly CompletedStep[]) {
	const sent = completed.some((step) => !step.dryRun);
	const message = error instanceof Error ? error.message : String(error);
	const failure = phoneFailure(error, message);
	const delivery = sent && failure.delivery === "not_sent" ? "sent" : failure.delivery;
	return {
		isError: true as const,
		content: [
			{
				type: "text" as const,
				text: JSON.stringify({
					ok: false,
					error: message,
					...(sent ? { results: completed } : {}),
					failure: { ...failure, delivery, retry: sent ? "never" : failure.retry },
				}),
			},
		],
	};
}

export function createDefaultPhoneClient(options: PhoneClientOptions = {}): PhoneClient {
	const mockEnv = ["1", "true", "yes"].includes((process.env["OPENCUA_PHONE_MOCK"] ?? "").trim().toLowerCase());
	const deviceClassEnv = process.env["OPENCUA_PHONE_DEVICE_CLASS"]?.trim().toLowerCase();
	const transport = process.env["OPENCUA_PHONE_TRANSPORT"]?.trim().toLowerCase();
	return new PhoneClient({
		...(transport === "usb" || transport === "wifi" || transport === "tunneld" ? { transport } : {}),
		...(mockEnv ? { mock: true } : {}),
		...(deviceClassEnv === "ipad" || deviceClassEnv === "iphone" ? { deviceClass: deviceClassEnv } : {}),
		...options,
	});
}

export function registerPhoneTools(server: McpServer, client: PhoneClient = createDefaultPhoneClient()): void {
	server.registerTool(
		"phone",
		{
			description:
				"iPhone/iPad control (agent-iphone). op: devices|status|observe|find|act|batch|lock|pause|doctor; pass op params in args.",
			inputSchema: {
				op: z.enum(["devices", "status", "observe", "find", "act", "batch", "lock", "pause", "doctor"]),
				args: z.record(z.string(), z.unknown()).optional(),
			},
			annotations: PHONE_TOOL_ANNOTATIONS,
		},
		async (input) => {
			const args = input.args ?? {};
			const udid = typeof args["udid"] === "string" ? args["udid"] : undefined;
			const completed: CompletedStep[] = [];
			try {
				switch (input.op) {
					case "devices": {
						const devices = await client.devices();
						return jsonReply({ ok: true, count: devices.length, devices });
					}
					case "status":
						return jsonReply(await client.status(udid));
					case "observe": {
						const includeScreenshot =
							typeof args["include_screenshot"] === "boolean"
								? args["include_screenshot"]
								: typeof args["includeScreenshot"] === "boolean"
									? args["includeScreenshot"]
									: undefined;
						const obs = await client.observe({
							...(udid === undefined ? {} : { udid }),
							...(includeScreenshot === undefined ? {} : { includeScreenshot }),
						});
						const { screenshotBase64, screenshotMimeType, ...rest } = obs;
						return jsonReply(
							rest,
							screenshotBase64 !== undefined && screenshotMimeType !== undefined
								? { base64: screenshotBase64, mimeType: screenshotMimeType }
								: undefined,
						);
					}
					case "find": {
						const selector = args["selector"];
						if (typeof selector !== "string" && (typeof selector !== "object" || selector === null)) {
							throw new PhoneSelectorError("INVALID_ARGUMENT", "args.selector is required for op='find'");
						}
						const matches = await client.find(selector as string | Record<string, unknown>, udid);
						return jsonReply({ ok: true, count: matches.length, matches });
					}
					case "act": {
						const rawAction =
							typeof args["action"] === "object" && args["action"] !== null
								? (args["action"] as Record<string, unknown>)
								: typeof args["action"] === "string"
									? args
									: undefined;
						if (rawAction === undefined) {
							throw new Error("args.action is required for op='act'");
						}
						return jsonReply(await client.act(toPhoneActionRequest(rawAction), udid));
					}
					case "batch": {
						const rawSteps = args["steps"];
						if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
							throw new Error("args.steps array is required for op='batch'");
						}
						const observeAfter =
							typeof args["observe_after"] === "boolean"
								? args["observe_after"]
								: typeof args["observeAfter"] === "boolean"
									? args["observeAfter"]
									: undefined;
						return jsonReply(
							await client.batch(
								rawSteps.map((step) => toPhoneActionRequest((step ?? {}) as Record<string, unknown>)),
								{
									...(udid === undefined ? {} : { udid }),
									...(observeAfter === undefined ? {} : { observeAfter }),
								},
								(result) => completed.push(result),
							),
						);
					}
					case "lock": {
						const lockOp = args["lock_op"] ?? args["op"];
						const normalizedLockOp =
							lockOp === "acquire" || lockOp === "renew" || lockOp === "release" ? lockOp : "status";
						const sessionKey =
							typeof args["session_key"] === "string"
								? args["session_key"]
								: typeof args["sessionKey"] === "string"
									? args["sessionKey"]
									: undefined;
						const owner = typeof args["owner"] === "string" ? args["owner"] : undefined;
						const reason = typeof args["reason"] === "string" ? args["reason"] : undefined;
						const ttlSeconds =
							typeof args["ttl_seconds"] === "number"
								? args["ttl_seconds"]
								: typeof args["ttlSeconds"] === "number"
									? args["ttlSeconds"]
									: undefined;
						return jsonReply(
							client.controlLock({
								op: normalizedLockOp,
								...(sessionKey === undefined ? {} : { sessionKey }),
								...(owner === undefined ? {} : { owner }),
								...(reason === undefined ? {} : { reason }),
								...(ttlSeconds === undefined ? {} : { ttlSeconds }),
								...(args["force"] === true ? { force: true } : {}),
							}),
						);
					}
					case "pause": {
						const reason = typeof args["reason"] === "string" ? args["reason"] : undefined;
						return jsonReply(args["resume"] === true ? client.resume() : client.pause(reason));
					}
					case "doctor":
						return jsonReply(await client.doctor());
				}
			} catch (error) {
				return errorReply(error, completed);
			}
		},
	);
}
