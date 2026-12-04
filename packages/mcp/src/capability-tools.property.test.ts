import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HostCapabilities, InputDelivery, StopStatusSource } from "@opencua/core";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";
import { capabilityReport, registerCapabilityTools, registerSkillResources } from "./capability-tools.js";

function hostOf(
	accessibility: boolean,
	screenRecording: boolean,
	screenLocked: boolean | undefined,
	onConsole: boolean | undefined,
	display?: { width: number; height: number },
): HostCapabilities {
	const session: Record<string, unknown> = {};
	if (screenLocked !== undefined) session["screenLocked"] = screenLocked;
	if (onConsole !== undefined) session["onConsole"] = onConsole;
	const host: Record<string, unknown> = { permissions: { accessibility, screenRecording }, session };
	if (display !== undefined) host["mainDisplay"] = display;
	return host as unknown as HostCapabilities;
}

function stopOf(stopped: boolean | undefined): StopStatusSource | undefined {
	if (stopped === undefined) return undefined;
	return { status: () => ({ stopped }) } as unknown as StopStatusSource;
}

function get(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	return (value as Record<string, unknown>)[key];
}

function textOf(result: unknown): string {
	const content = get(result, "content");
	if (!Array.isArray(content)) throw new Error("no content");
	const text = get(content[0], "text");
	if (typeof text !== "string") throw new Error("no text");
	return text;
}

function linesOf(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("advice not array");
	const out: string[] = [];
	for (const item of value as unknown[]) out.push(String(item));
	return out;
}

const PREFIXES: readonly string[] = [
	"The user stopped",
	"Accessibility is not granted",
	"Screen Recording is not granted",
	"No app is approved",
	"The screen is locked",
	"This session is reached remotely",
];

type AdviceCase = [boolean | undefined, boolean, boolean, readonly string[] | undefined, boolean, boolean | undefined];

type SessionCase = [boolean | undefined, boolean | undefined];

describe("capability-tools properties", () => {
	it("#given any delivery value #when capabilityReport runs #then route, mode and requestedMode agree and mode is in modes (invariant inv-1259)", () => {
		const deliveries: readonly (InputDelivery | undefined)[] = [undefined, "background", "attended"];
		const run = exhaustive<[InputDelivery | undefined]>([deliveries], (delivery) => {
			const report = capabilityReport({
				delivery,
				probeHost: () => hostOf(true, true, false, true),
				allowedBundleIds: undefined,
			});
			const d = get(report, "delivery");
			const mode = get(d, "mode");
			const modes = get(d, "modes");
			expect(get(d, "requestedMode")).toBe(mode);
			expect(Array.isArray(modes) && (modes as unknown[]).includes(mode)).toBe(true);
			expect(get(get(report, "input"), "route") === "global-hid-attended").toBe(mode === "attended");
		});
		expect(run.cases).toBe(3);
	});

	it("#given generated hosts and no toolUsage #when both tools are called #then JSON parses, mainDisplay survives and usage has the snapshot key set (invariant inv-1260)", async () => {
		const generator = gen.record({
			acc: gen.bool(),
			scr: gen.bool(),
			locked: gen.pick<boolean | undefined>([true, false, undefined]),
			console: gen.pick<boolean | undefined>([true, false, undefined]),
			display: gen.oneOf<{ width: number; height: number } | undefined>(
				gen.constant<{ width: number; height: number } | undefined>(undefined),
				gen.map(gen.tuple<[number, number]>(gen.int(0, 100000), gen.int(-5, 100000)), ([width, height]) => ({
					width,
					height,
				})),
			),
			allowed: gen.oneOf<string[] | undefined>(
				gen.constant<string[] | undefined>(undefined),
				gen.array(gen.string({ max: 8 }), { max: 3 }),
			),
		});
		const run = await forAllAsync(
			generator,
			async (input) => {
				const handlers = new Map<string, () => Promise<unknown>>();
				const server = {
					registerTool: (name: string, _config: unknown, handler: () => Promise<unknown>) => {
						handlers.set(name, handler);
					},
				} as unknown as McpServer;
				registerCapabilityTools(server, {
					delivery: undefined,
					probeHost: () => hostOf(input.acc, input.scr, input.locked, input.console, input.display),
					allowedBundleIds: input.allowed,
				});
				const caps = handlers.get("get_capabilities");
				const usage = handlers.get("get_tool_usage");
				if (caps === undefined || usage === undefined) throw new Error("tool not registered");
				const report: unknown = JSON.parse(textOf(await caps()));
				expect(get(report, "mainDisplay")).toEqual(input.display);
				expect(typeof get(report, "host")).toBe("object");
				const snapshot: unknown = JSON.parse(textOf(await usage()));
				expect(Object.keys(snapshot as object).sort()).toEqual(
					[
						"by_tool",
						"calls",
						"errors",
						"max_ms",
						"p50_ms",
						"p95_ms",
						"since",
						"slowest_ms",
						"total_bytes",
					].sort(),
				);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});

	it("#given temp skill dirs with odd reference names #when registerSkillResources runs #then uris and names are unique valid and ordered (invariant inv-1261)", () => {
		const names = ["a b.md", "a#b.md", "q?.md", "p%.md", "é한.md", ".md", "UP.MD", "z.txt", "b.md", "a.md"];
		const generator = gen.record({
			hasSkill: gen.bool(0.8),
			hasRefs: gen.bool(0.8),
			refs: gen.array(gen.pick(names), { max: 8 }),
		});
		const run = forAll(
			generator,
			(input) => {
				const dir = mkdtempSync(join(tmpdir(), "opencua-skill-"));
				try {
					if (input.hasSkill) writeFileSync(join(dir, "SKILL.md"), "# skill");
					if (input.hasRefs) {
						mkdirSync(join(dir, "references"));
						for (const name of input.refs) writeFileSync(join(dir, "references", name), "x");
					}
					const registered: string[] = [];
					const server = {
						registerResource: (name: string) => {
							registered.push(name);
						},
					} as unknown as McpServer;
					const uris = registerSkillResources(server, dir);
					if (!input.hasSkill) {
						expect(uris.length).toBe(0);
						return;
					}
					expect(uris[0]).toBe("skill://opencua/SKILL.md");
					expect(new Set(uris).size).toBe(uris.length);
					expect(new Set(registered).size).toBe(registered.length);
					for (const uri of uris) expect(() => new URL(uri)).not.toThrow();
					const rest = uris.slice(1);
					expect(rest).toEqual([...rest].sort());
					for (const uri of rest) expect(uri.endsWith(".md")).toBe(true);
					const expected = input.hasRefs ? new Set(input.refs.filter((n) => n.endsWith(".md"))).size : 0;
					expect(rest.length).toBe(expected);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
			{ cases: 50 },
		);
		expect(run.cases).toBe(50);
	});

	it("#given every stop, permission, allow-list and session combination #when the report is built #then advice is the fixed-order subsequence and empty iff all is well (invariant inv-1257)", () => {
		const stops: readonly (boolean | undefined)[] = [undefined, true, false];
		const bools: readonly boolean[] = [true, false];
		const lists: readonly (readonly string[] | undefined)[] = [undefined, [], ["x"]];
		const consoles: readonly (boolean | undefined)[] = [undefined, true, false];
		const run = exhaustive<AdviceCase>(
			[stops, bools, bools, lists, bools, consoles],
			(stopped, acc, scr, allowed, locked, onConsole) => {
				const sources = {
					delivery: undefined,
					probeHost: () => hostOf(acc, scr, locked, onConsole),
					allowedBundleIds: allowed,
					stop: stopOf(stopped),
				};
				const advice = linesOf(get(capabilityReport(sources), "advice"));
				expect(linesOf(get(capabilityReport(sources), "advice"))).toEqual(advice);
				const wanted: boolean[] = [
					stopped === true,
					!acc,
					!scr,
					allowed !== undefined && allowed.length === 0,
					locked,
					!locked && onConsole === false,
				];
				const expectedPrefixes = PREFIXES.filter((_, i) => wanted[i] === true);
				expect(advice.length).toBe(expectedPrefixes.length);
				for (let i = 0; i < advice.length; i += 1) {
					const line = advice[i] ?? "";
					expect(line.startsWith(expectedPrefixes[i] ?? "\u0000")).toBe(true);
				}
				const allWell =
					stopped !== true &&
					acc &&
					scr &&
					!(allowed !== undefined && allowed.length === 0) &&
					!locked &&
					onConsole !== false;
				expect(advice.length === 0).toBe(allWell);
			},
		);
		expect(run.cases).toBe(216);
	});

	it("#given screenLocked and onConsole combinations #when the report is built #then locked wins and mode agrees with onConsole otherwise (invariant inv-1258)", () => {
		const tri: readonly (boolean | undefined)[] = [true, false, undefined];
		const run = exhaustive<SessionCase>([tri, tri], (locked, onConsole) => {
			const report = capabilityReport({
				delivery: undefined,
				probeHost: () => hostOf(true, true, locked, onConsole),
				allowedBundleIds: undefined,
			});
			const mode = get(get(report, "session"), "mode");
			expect(["console", "remote", "locked", "unknown"].includes(String(mode))).toBe(true);
			const advice = linesOf(get(report, "advice"));
			if (locked === true) {
				expect(mode).toBe("locked");
				expect(advice.some((l) => l.startsWith("This session is reached remotely"))).toBe(false);
			} else {
				expect(mode).toBe(onConsole === undefined ? "unknown" : onConsole ? "console" : "remote");
			}
		});
		expect(run.cases).toBe(9);
	});
});
