import { describe, expect, it } from "bun:test";
import { BUDDY_AGENTS, buildBuddyDispatch, inspectBuddyAgents, resolveBuddyAgent } from "./agents.js";

describe("BUDDY_AGENTS #given the supported agent and bot catalog", () => {
	it("#when inspected #then all seven required agents and bots are registered", () => {
		expect(BUDDY_AGENTS.map((agent) => agent.id)).toEqual([
			"claude",
			"codex",
			"omo",
			"hermes",
			"openclaw",
			"grok",
			"bop",
		]);
	});

	it("#when resolved by id, alias, or display name #then the matching spec is returned", () => {
		expect(resolveBuddyAgent("claude")?.id).toBe("claude");
		expect(resolveBuddyAgent("Claude Code")?.id).toBe("claude");
		expect(resolveBuddyAgent("codex-cli")?.id).toBe("codex");
		expect(resolveBuddyAgent("oh-my-opencode")?.id).toBe("omo");
		expect(resolveBuddyAgent("hermes-agent")?.id).toBe("hermes");
		expect(resolveBuddyAgent("OpenClaw")?.id).toBe("openclaw");
		expect(resolveBuddyAgent("open-claw")?.id).toBe("openclaw");
		expect(resolveBuddyAgent("Grok Bot")?.id).toBe("grok");
		expect(resolveBuddyAgent("grokbot")?.id).toBe("grok");
		expect(resolveBuddyAgent("bop")?.id).toBe("bop");
		expect(resolveBuddyAgent("unknown-agent-xyz")).toBeUndefined();
	});

	it("#when local binaries are checked #then installed status reflects exact PATH matches", () => {
		const statuses = inspectBuddyAgents((bin) =>
			bin === "openclaw" || bin === "claude" ? `/usr/local/bin/${bin}` : null,
		);
		expect(statuses.find((s) => s.id === "openclaw")).toMatchObject({
			installed: true,
			binaryPath: "/usr/local/bin/openclaw",
		});
		expect(statuses.find((s) => s.id === "claude")).toMatchObject({
			installed: true,
			binaryPath: "/usr/local/bin/claude",
		});
		expect(statuses.find((s) => s.id === "grok")).toMatchObject({
			installed: false,
			binaryPath: null,
		});
	});

	it("#when building dispatch plans #then each agent receives its CLI arguments, resolves installed binaries, and attaches optional context path", () => {
		const noPath = () => null;
		const openclaw = buildBuddyDispatch("openclaw", "summarize this window", {
			contextPath: "/tmp/last-lasso.json",
			findBinary: noPath,
		});
		expect(openclaw.command).toBe("openclaw");
		expect(openclaw.args[0]).toBe("agent");
		expect(openclaw.args[1]).toBe("--message");
		expect(openclaw.args[2]).toContain("summarize this window");
		expect(openclaw.args[2]).toContain("/tmp/last-lasso.json");

		expect(buildBuddyDispatch("claude", "hello", { findBinary: noPath }).args).toEqual(["-p", "hello"]);
		expect(buildBuddyDispatch("codex", "hello", { findBinary: noPath }).args).toEqual(["exec", "hello"]);
		expect(buildBuddyDispatch("omo", "hello", { findBinary: noPath }).args).toEqual(["-p", "--", "hello"]);
		expect(buildBuddyDispatch("hermes", "hello", { findBinary: noPath }).args).toEqual(["-z", "hello"]);
		expect(buildBuddyDispatch("grok", "hello", { findBinary: noPath }).args).toEqual(["-p", "hello"]);
		expect(buildBuddyDispatch("bop", "hello", { findBinary: noPath }).args).toEqual(["enqueue", "hello"]);

		const fallbackOmo = buildBuddyDispatch("omo", "hello", {
			findBinary: (bin) => (bin === "opencode" ? "/opt/bin/opencode" : null),
		});
		expect(fallbackOmo.command).toBe("/opt/bin/opencode");
	});

	it("#when given an unknown agent or empty prompt #then buildBuddyDispatch throws a clear error", () => {
		expect(() => buildBuddyDispatch("nonexistent", "hello")).toThrow(/supported agents\/bots/);
		expect(() => buildBuddyDispatch("claude", "   ")).toThrow(/empty/);
	});

	it("uses native isolation flags for installed OmO in named and Auto background dispatch", () => {
		const findBinary = (bin: string) => (bin === "omo" || bin === "opencode" ? `/bin/${bin}` : null);
		expect(inspectBuddyAgents(findBinary).find((agent) => agent.id === "omo")).toMatchObject({
			binaryPath: "/bin/omo",
			installed: true,
			backgroundCapable: true,
		});
		for (const agent of ["omo", "auto"]) {
			const plan = buildBuddyDispatch(agent, "--literal prompt", {
				background: true,
				findBinary,
				omo: { model: "gemini-4-neon", effort: "low" },
			});
			expect(plan).toMatchObject({
				command: "/bin/omo",
				args: [
					"--no-tools",
					"--no-skills",
					"--no-extensions",
					"--no-context-files",
					"--no-prompt-templates",
					"--no-themes",
					"--no-session",
					"--model",
					"gemini-4-neon",
					"--thinking",
					"low",
					"-p",
					"--",
					"--literal prompt",
				],
			});
		}
	});

	it("does not use plain OpenCode for managed jobs even when it is the only installed binary", () => {
		const findBinary = (bin: string) => (bin === "opencode" ? "/bin/opencode" : null);
		expect(inspectBuddyAgents(findBinary).find((agent) => agent.id === "omo")).toMatchObject({
			binaryPath: "/bin/opencode",
			installed: true,
			backgroundCapable: false,
		});
		expect(() => buildBuddyDispatch("auto", "hello", { findBinary })).toThrow(/no installed background Buddy agent/);
		expect(() => buildBuddyDispatch("omo", "hello", { findBinary, background: true })).toThrow(/not found on PATH/);
	});
});
