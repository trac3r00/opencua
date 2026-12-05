import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";

import type { AppRules } from "./rules-profile.js";
import { parseRulesProfile, rulesForApp } from "./rules-profile.js";

function inputAppKeys(text: string): string[] {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null) return [];
	const apps: unknown = Object.getOwnPropertyDescriptor(parsed, "apps")?.value;
	if (typeof apps !== "object" || apps === null) return [];
	return Object.keys(apps);
}

function appOf(field: string, value: string): { name?: string; bundleId?: string } {
	return field === "name" ? { name: value } : { bundleId: value };
}

describe("#given rules profiles #when apps are looked up #then lookups stay on own entries", () => {
	it.failing(
		"#given profiles and prototype member names #when rulesForApp is called for an unconfigured app #then it equals the default with a valid pace (invariant inv-1485)",
		() => {
			const texts = [
				"{}",
				'{"default":{"pace":"verified"},"apps":{"Safari":{}}}',
				'{"apps":{"__proto__":{"pace":"fast"}}}',
			];
			const names = [
				"constructor",
				"toString",
				"valueOf",
				"hasOwnProperty",
				"__proto__",
				"isPrototypeOf",
				"pace",
				"Finder",
			];
			const run = exhaustive<[string, string, string]>([texts, names, ["name", "bundleId"]], (text, name, field) => {
				const keys = inputAppKeys(text).map((key) => key.toLowerCase());
				if (keys.includes(name.toLowerCase())) return;
				const profile = parseRulesProfile(JSON.parse(text));
				const rules = rulesForApp(profile, appOf(field, name));
				expect(rules).toEqual(profile.default);
				expect([undefined, "verified", "fast"]).toContain(rules.pace);
			});
			expect(run.cases).toBe(48);
		},
	);

	it.failing(
		"#given JSON profiles with ordinary and __proto__ app keys #when parsed #then every lowercased input key is an own key of apps (invariant inv-1486)",
		() => {
			const texts = [
				"{}",
				'{"apps":{"Safari":{},"Mail":{"pace":"fast"}}}',
				'{"apps":{"__proto__":{"pace":"fast"}}}',
				'{"apps":{"Safari":{"pace":"verified"},"__proto__":{"pace":"fast"}}}',
			];
			const run = exhaustive<[string]>([texts], (text) => {
				const profile = parseRulesProfile(JSON.parse(text));
				const expected = [...new Set(inputAppKeys(text).map((key) => key.toLowerCase()))].sort();
				expect(Object.keys(profile.apps).sort()).toEqual(expected);
			});
			expect(run.cases).toBe(4);
		},
	);

	it.failing(
		"#given a profile with another configured app entry #when an unconfigured name is looked up #then the result equals the default (invariant inv-1487)",
		() => {
			const texts = [
				'{"apps":{"__proto__":{"pace":"fast"}}}',
				'{"default":{"pace":"verified"},"apps":{"__proto__":{"pace":"fast"},"Safari":{}}}',
			];
			const run = exhaustive<[string, string]>([texts, ["pace", "Finder", "constructor"]], (text, name) => {
				const profile = parseRulesProfile(JSON.parse(text));
				expect(rulesForApp(profile, { name })).toEqual(profile.default);
			});
			expect(run.cases).toBe(6);
		},
	);

	it("#given an empty name entry and a bundle id entry #when rulesForApp gets both #then the name entry shadows and the result equals default (invariant inv-1490)", () => {
		const paces: ("verified" | "fast")[] = ["verified", "fast"];
		const defaults: AppRules[] = [{}, { pace: "verified" }, { pace: "fast" }];
		const run = exhaustive<["verified" | "fast", AppRules]>([paces, defaults], (p, defaultRules) => {
			const profile = parseRulesProfile({
				default: defaultRules,
				apps: { Messages: {}, "com.apple.MobileSMS": { pace: p } },
			});
			expect(rulesForApp(profile, { name: "messages", bundleId: "com.apple.mobilesms" })).toEqual(profile.default);
		});
		expect(run.cases).toBe(6);
	});
});
