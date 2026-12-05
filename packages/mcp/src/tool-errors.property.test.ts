import { describe, expect, it } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { appNotRunning } from "@opencua/core";
import { type Gen, type Random, exhaustive, forAll, gen } from "@opencua/test-support";
import { failurePayload, normalizeToolError } from "./tool-errors.js";

type Item = CallToolResult["content"][number];

const REFUSALS: Readonly<Record<string, string>> = {
	"user-stopped": "USER_STOPPED",
	"screen-locked": "SCREEN_LOCKED",
	"app-not-approved": "APP_NOT_APPROVED",
	"url-blocked": "URL_BLOCKED",
};
const REFUSAL_KEYS = Object.keys(REFUSALS);
const PLAIN_CODES = ["window-missing", "app-not-running", "element-not-found", "timeout"];
const RETRY_VALUES = ["safe", "unsafe", "never"] as const;
const DELIVERY_VALUES = ["not_sent", "sent", "unknown"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return Object.fromEntries(Object.entries(value));
}

function parseText(item: Item | undefined): Record<string, unknown> | undefined {
	if (item?.type !== "text") return undefined;
	try {
		return asRecord(JSON.parse(item.text));
	} catch {
		return undefined;
	}
}

function isEnvelope(item: Item | undefined): boolean {
	const parsed = parseText(item);
	return parsed !== undefined && "disposition" in parsed;
}

function envelopeOf(result: CallToolResult): Record<string, unknown> {
	for (const item of result.content) {
		const parsed = parseText(item);
		if (parsed !== undefined && "disposition" in parsed) return parsed;
	}
	throw new Error("no envelope");
}

function textItem(text: string): Item {
	return { type: "text", text };
}

const imageItem: Item = { type: "image", data: "AAAA", mimeType: "image/png" };

function jsonObjectText(random: Random, size: number, allowErrorStatus: boolean): string {
	const o: Record<string, unknown> = {};
	if (random.bool()) o["reason"] = random.pick(["user-stopped", "window-missing", "stale-observation-token", ""]);
	if (random.bool()) o["actionDispatched"] = random.pick([true, false, "unknown", null]);
	if (random.bool()) o["error"] = gen.string()(random, size);
	if (random.bool()) o["message"] = gen.string()(random, size);
	if (random.bool()) o["observationStatus"] = random.pick(allowErrorStatus ? ["error", "ok"] : ["ok", "done"]);
	if (random.bool(0.2)) o["report"] = { n: random.int(-5, 5) };
	return JSON.stringify(o);
}

function contentGen(allowErrorStatus: boolean, max: number): Gen<Item[]> {
	return (random, size) => {
		const length = random.int(0, max);
		return Array.from({ length }, () => {
			const kind = random.int(0, 4);
			if (kind === 0) return textItem(jsonObjectText(random, size, allowErrorStatus));
			if (kind === 1) return textItem(random.pick(["42", "[1,2]", '"str"', "null", "true"]));
			if (kind === 2) return textItem(gen.string({ chars: "abc xyz:é😀" })(random, size));
			if (kind === 3) return imageItem;
			return textItem(jsonObjectText(random, size, allowErrorStatus));
		});
	};
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const inner of Object.values(value)) deepFreeze(inner);
		Object.freeze(value);
	}
	return value;
}

describe("tool error normalization properties", () => {
	it("#given a payload with a string reason and actionDispatched not false #when normalizing #then refusals keep their code with retry never and other reasons are never safe (fix 20d1be2)", () => {
		const payloadGen: Gen<Record<string, unknown>> = (random, size) => {
			const kind = random.int(0, 2);
			const reason =
				kind === 0
					? random.pick(REFUSAL_KEYS)
					: kind === 1
						? random.pick(PLAIN_CODES)
						: gen.string({ chars: "abcxyz-_é" })(random, size);
			const payload: Record<string, unknown> = { reason };
			const dispatch = random.int(0, 5);
			if (dispatch === 0) payload["actionDispatched"] = true;
			else if (dispatch === 1) payload["actionDispatched"] = "unknown";
			else if (dispatch === 2) payload["actionDispatched"] = null;
			else if (dispatch === 3) payload["actionDispatched"] = random.int(-3, 3);
			else if (dispatch === 4) payload["actionDispatched"] = gen.string()(random, size);
			if (random.bool()) payload["error"] = gen.string()(random, size);
			if (random.bool()) payload["message"] = gen.string()(random, size);
			return payload;
		};
		const run = forAll(payloadGen, (payload) => {
			const out = normalizeToolError({ isError: true, content: [textItem(JSON.stringify(payload))] });
			const env = envelopeOf(out);
			const reason = String(payload["reason"]);
			const refusalCode = REFUSALS[reason];
			if (refusalCode !== undefined) {
				expect(env["code"]).toBe(refusalCode);
				expect(env["retry"]).toBe("never");
			} else {
				expect(env["retry"]).not.toBe("safe");
			}
		});
		expect(run.cases).toBe(200);
	});

	it("#given any error result #when normalizing #then exactly one envelope item exists and other items keep their order (invariant inv-1599)", () => {
		const run = forAll(contentGen(true, 5), (content) => {
			const input: CallToolResult = { isError: true, content };
			const out = normalizeToolError(input);
			expect(out.content.filter((item) => isEnvelope(item)).length).toBe(1);
			if (out.content.length === content.length) {
				const at = out.content.findIndex((item) => isEnvelope(item));
				content.forEach((item, index) => {
					if (index !== at) expect(out.content[index]).toBe(item);
				});
			} else {
				expect(out.content.length).toBe(content.length + 1);
				content.forEach((item, index) => {
					expect(out.content[index]).toBe(item);
				});
				expect(isEnvelope(out.content[content.length])).toBe(true);
			}
		});
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given a payload with legacy ok code retry suggestion disposition keys #when normalizing #then forced fields win and code is a non-empty string (invariant inv-1600)",
		() => {
			const junk = [1, "x", null, true, { a: 1 }, [], "safe", "sent", ""];
			const payloadGen: Gen<{ payload: Record<string, unknown>; readOnly: boolean }> = (random, size) => {
				const payload: Record<string, unknown> = {};
				for (const key of ["ok", "code", "retry", "suggestion", "disposition", "error"]) {
					if (random.bool()) payload[key] = random.pick(junk);
				}
				if (random.bool(0.8))
					payload["reason"] = random.pick(["", "", "user-stopped", "window-missing", gen.string()(random, size)]);
				return { payload, readOnly: random.bool() };
			};
			const run = forAll(payloadGen, ({ payload, readOnly }) => {
				const out = normalizeToolError({ isError: true, content: [textItem(JSON.stringify(payload))] }, readOnly);
				const env = envelopeOf(out);
				const disposition = asRecord(env["disposition"]);
				expect(env["ok"]).toBe(false);
				expect(env["retry"]).toBe(disposition?.["retry"]);
				expect(env["suggestion"]).toBe(disposition?.["hint"]);
				expect(["safe", "unsafe", "never"]).toContain(String(env["retry"]));
				expect(["not_sent", "sent", "unknown"]).toContain(String(disposition?.["delivery"]));
				expect(typeof env["code"]).toBe("string");
				expect(String(env["code"]).length).toBeGreaterThan(0);
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given any ToolFailure #when its failurePayload is normalized #then the envelope carries its code retry delivery hint and evidence (invariant inv-1602)", () => {
		const evidences: readonly (Record<string, unknown> | undefined)[] = [
			undefined,
			{},
			{ a: { b: [1, "x"], c: { d: null } } },
			{ u: undefined, k: 1 },
			{ "é😀": "한" },
		];
		const strings = ["", "X", "APP_NOT_RUNNING", 'é 😀 "q" \\', "line\nbreak"];
		const run = exhaustive(
			[RETRY_VALUES, DELIVERY_VALUES, strings, strings, evidences],
			(retry, delivery, code, hint, evidence) => {
				const failure = appNotRunning("x");
				Object.defineProperties(failure, {
					code: { value: code, configurable: true, writable: true },
					retry: { value: retry, configurable: true, writable: true },
					delivery: { value: delivery, configurable: true, writable: true },
					hint: { value: hint, configurable: true, writable: true },
					evidence: { value: evidence, configurable: true, writable: true },
				});
				const out = normalizeToolError({
					isError: true,
					content: [textItem(JSON.stringify(failurePayload(failure)))],
				});
				const env = envelopeOf(out);
				const disposition = asRecord(env["disposition"]);
				expect(env["code"]).toBe(code);
				expect(env["retry"]).toBe(retry);
				expect(disposition?.["delivery"]).toBe(delivery);
				expect(env["suggestion"]).toBe(hint);
				const expected: unknown = evidence === undefined ? undefined : JSON.parse(JSON.stringify(evidence));
				expect(disposition?.["evidence"]).toEqual(expected);
			},
		);
		expect(run.cases).toBe(3 * 3 * 5 * 5 * 5);
	});

	it("#given a frozen result without error status #when normalizing #then a non-error result is returned as is and nothing is mutated (invariant inv-1603)", () => {
		const inputGen: Gen<CallToolResult> = (random, size) => {
			const content = contentGen(false, 5)(random, size);
			const flag = random.pick([false, undefined, true]);
			return flag === undefined ? { content } : { content, isError: flag };
		};
		const run = forAll(inputGen, (raw) => {
			const before = JSON.stringify(raw);
			const input = deepFreeze(raw);
			const out = normalizeToolError(input, false);
			expect(JSON.stringify(input)).toBe(before);
			if (input.isError !== true) expect(out).toBe(input);
		});
		expect(run.cases).toBe(200);
	});
});
