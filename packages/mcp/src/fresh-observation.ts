import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { systemUiTargetOf } from "@opencua/core";

type Payload = Record<string, unknown>;

/**
 * The tools that name one app and act on it with a token: after one of them, the caller's next call needs a live
 * token for that app. Script, worker and parallel tools keep their own tokens and are left alone.
 */
const APP_TOOLS: ReadonlySet<string> = new Set([
	"open_app",
	"get_app_state",
	"find_elements",
	"verify_state",
	"click",
	"click_target",
	"perform_secondary_action",
	"set_value",
	"set_fields",
	"run_steps",
	"select_text",
	"drag",
	"scroll",
	"type_text",
	"press_keys",
	"invoke_menu",
]);

const OBSERVED_AGAIN =
	"Observed again for you: observation is the app now and observation_token is live. Go on from them; no get_app_state is needed first.";

/** Observes `app` again: `windowId` when given, else the window its reads are bound to (see GuardedSession). */
export type ObserveAgain = (app: string, windowId: number | undefined) => Promise<CallToolResult>;

function isRecord(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function answerOf(result: CallToolResult): { readonly index: number; readonly payload: Payload } | undefined {
	for (let index = result.content.length - 1; index >= 0; index -= 1) {
		const item = result.content[index];
		if (item?.type !== "text") continue;
		try {
			const payload: unknown = JSON.parse(item.text);
			if (isRecord(payload)) return { index, payload };
		} catch {
			// Plain text (the SDK's own wording of a refused argument) is no answer to add to.
		}
	}
	return undefined;
}

/**
 * Whether a reply leaves its caller needing an observation before it can act on the app again, and may have one. A
 * failure the caller must not retry (the person stopped it, the Mac is locked, the app is not approved, the
 * arguments were wrong) is the person's or the caller's to resolve first, so it gets none: a token there would
 * invite the retry the refusal forbids.
 */
function wantsObservation(name: string, failed: boolean, payload: Payload): boolean {
	if (typeof payload["observation_token"] === "string") {
		return false;
	}
	if (name === "open_app") {
		return !failed && payload["opened"] === true;
	}
	if (failed) {
		return (payload["retry"] === "safe" || payload["retry"] === "unsafe") && payload["refused"] === undefined;
	}
	return payload["needsExplicitObservation"] === true;
}

/**
 * The call `result` answers, with a fresh observation of its app added when it would otherwise end with no live
 * token: the same read the caller would ask for next, taken through the same guarded path, so it costs the caller no
 * turn. The answer keeps every field it had and gains `observation_token` and `observation`. When that read fails
 * too, the answer stands as it was.
 */
export async function withFreshObservation(
	call: { readonly name: string; readonly args: Readonly<Payload> },
	result: CallToolResult,
	observeAgain: ObserveAgain,
): Promise<CallToolResult> {
	const answer = APP_TOOLS.has(call.name) ? answerOf(result) : undefined;
	if (answer === undefined || !wantsObservation(call.name, result.isError === true, answer.payload)) {
		return result;
	}
	const opened = call.name === "open_app";
	const app = opened ? (answer.payload["name"] ?? call.args["name"]) : call.args["app"];
	if (typeof app !== "string" || systemUiTargetOf(app) !== undefined) {
		return result;
	}
	const window = opened ? answer.payload["window"] : undefined;
	const windowId = isRecord(window) ? window["window_id"] : call.args["window_id"];
	let observed: CallToolResult;
	try {
		observed = await observeAgain(app, typeof windowId === "number" ? windowId : undefined);
	} catch {
		// The app cannot be observed either (it quit, its lane is another worker's): the answer already says what failed.
		return result;
	}
	const observation = observed.isError === true ? undefined : answerOf(observed)?.payload;
	if (observation === undefined || typeof observation["observation_token"] !== "string") {
		return result;
	}
	const { observation_token, timing_ms: _timing, element_ref_format: _refs, ...state } = observation;
	const { needsExplicitObservation: _needs, paused: _paused, ...kept } = answer.payload;
	const merged = {
		...kept,
		...(result.isError === true ? { suggestion: OBSERVED_AGAIN } : {}),
		observation_token,
		observation: state,
	};
	const content = [...result.content];
	content[answer.index] = { type: "text", text: JSON.stringify(merged) };
	return { ...result, content };
}

/** Every tools/call answer of `server` passes through {@link withFreshObservation}. */
export function installFreshObservation(server: McpServer, observeAgain: ObserveAgain): void {
	const original = server.server.setRequestHandler.bind(server.server);
	server.server.setRequestHandler = (schema, handler) =>
		original(schema, async (request, extra) => {
			const result = await handler(request, extra);
			if (request.method !== "tools/call") return result;
			const parsed = CallToolResultSchema.safeParse(result);
			if (!parsed.success) return result;
			const args = request.params["arguments"];
			const call = { name: String(request.params["name"]), args: isRecord(args) ? args : {} };
			return { ...result, ...(await withFreshObservation(call, parsed.data, observeAgain)) };
		});
}
