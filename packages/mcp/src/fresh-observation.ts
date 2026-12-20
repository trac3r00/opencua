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
	"pinch",
	"type_text",
	"press_keys",
	"invoke_menu",
]);

const OBSERVED_AGAIN =
	"Observed again for you: observation is the app now and observation_token is live. Go on from them; no get_app_state is needed first.";

/** The sentences of a refusal message that tell the caller to observe again, which a fresh observation answers. */
const OBSERVE_AGAIN_SENTENCES = [
	/\s*Nothing was dispatched; observe the app again before retrying\./g,
	/;?\s*observe the app again for a fresh token\.?/g,
	/,?\s*then observe again\.?/g,
];

function withoutObserveAgain(message: string): string {
	const trimmed = OBSERVE_AGAIN_SENTENCES.reduce((text, sentence) => text.replace(sentence, ""), message).trim();
	return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Observes `app` again: `windowId` when given, else the window its reads are bound to (see GuardedSession). */
export type ObserveAgain = (app: string, windowId: number | undefined) => Promise<CallToolResult>;

function isRecord(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function answerOf(
	result: CallToolResult,
	parse: (text: string) => unknown = JSON.parse,
): { readonly index: number; readonly payload: Payload } | undefined {
	for (let index = result.content.length - 1; index >= 0; index -= 1) {
		const item = result.content[index];
		if (item?.type !== "text") continue;
		try {
			const payload = parse(item.text);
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
	if (payload["control_handoff"] === true || payload["reason"] === "control-handoff") {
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
	parse?: (text: string) => unknown,
): Promise<CallToolResult> {
	const answer = APP_TOOLS.has(call.name) ? answerOf(result, parse) : undefined;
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
	const message = kept["message"];
	const merged = {
		...kept,
		// The answer now carries the observation its message asked for: telling the caller to observe again would
		// contradict the suggestion below and cost it a turn.
		...(typeof message === "string" ? { message: withoutObserveAgain(message) } : {}),
		...(result.isError === true ? { suggestion: OBSERVED_AGAIN } : {}),
		observation_token,
		observation: state,
	};
	const content = [...result.content];
	content[answer.index] = { ...content[answer.index], type: "text", text: JSON.stringify(merged) };
	return { ...result, content };
}
