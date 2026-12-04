import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Gen, forAll, gen } from "@opencua/test-support";
import {
	type ClientContext,
	type DesiredRegistration,
	type EnvMap,
	type EnvUpdate,
	readClientEntry,
	registerClient,
} from "./clients.js";

const NOW = new Date(2026, 9, 6, 12, 0, 0);
let home = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "opencua-clients-prop-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function ctx(): ClientContext {
	return { home, env: { PATH: "" }, now: NOW };
}

function omoPath(): string {
	return join(home, ".omo/agent/mcp.json");
}

function cursorPath(): string {
	return join(home, ".cursor/mcp.json");
}

function codexPath(): string {
	return join(home, ".codex/config.toml");
}

function reset(path: string): void {
	rmSync(dirname(path), { recursive: true, force: true });
}

function writeConfig(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor === undefined ? undefined : descriptor.value;
}

function ownEntries(value: unknown): [string, unknown][] {
	if (typeof value !== "object" || value === null) return [];
	return Object.keys(value).map((key) => [key, own(value, key)]);
}

function entryOf(path: string): unknown {
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	return own(own(parsed, "mcpServers"), "opencua");
}

function satisfiedBy(update: EnvUpdate): (env: EnvMap) => boolean {
	return (env) =>
		Object.entries(update).every(([key, value]) =>
			value === undefined ? !Object.hasOwn(env, key) : Object.hasOwn(env, key) && env[key] === value,
		);
}

function satisfiedEnv(update: EnvUpdate): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(update)) {
		if (value !== undefined) env[key] = value;
	}
	return env;
}

function registration(command: string, args: readonly string[], env: EnvUpdate): DesiredRegistration {
	return { launch: { command, args }, env, envSatisfied: satisfiedBy(env) };
}

const shortText = gen.string({ max: 8 });

const envUpdate: Gen<EnvUpdate> = (random, size) => {
	const update: Record<string, string | undefined> = {};
	for (let count = random.int(0, 3); count > 0; count -= 1) {
		update[random.pick(["A", "B", "C"])] = random.bool(0.3) ? undefined : shortText(random, size);
	}
	return update;
};

const desiredGen: Gen<DesiredRegistration> = (random, size) =>
	registration(shortText(random, size), gen.array(shortText, { max: 4 })(random, size), envUpdate(random, size));

interface OmoCase {
	readonly text: string | undefined;
	readonly desired: DesiredRegistration;
	readonly lifecycle: string | undefined;
	readonly timeout: number | undefined;
}

const omoCase: Gen<OmoCase> = (random, size) => {
	const desired = desiredGen(random, size);
	if (random.bool(0.15)) return { text: undefined, desired, lifecycle: undefined, timeout: undefined };
	const lifecycle = random.bool() ? shortText(random, size) : undefined;
	const timeout = random.bool()
		? random.pick([0, -1, 1, 1.5, 180000, 123456, 1e21, -9007199254740991, 9007199254740991])
		: undefined;
	const servers: Record<string, unknown> = {};
	for (const name of gen.array(gen.pick(["other", "x y", "é", "apple-cua"]), { max: 3 })(random, size)) {
		servers[name] = { command: shortText(random, size) };
	}
	const hasEntry = random.bool(0.8);
	if (hasEntry) {
		const matches = random.bool();
		const entry: Record<string, unknown> = {
			command: matches ? desired.launch.command : shortText(random, size),
			args: matches ? [...desired.launch.args] : [],
			env: matches ? satisfiedEnv(desired.env) : { X: "1" },
		};
		if (lifecycle !== undefined) entry["lifecycle"] = lifecycle;
		if (timeout !== undefined) entry["requestTimeoutMs"] = timeout;
		servers["opencua"] = entry;
	}
	const bare = random.bool(0.1);
	const config = bare ? { keep: [1, 2] } : { mcpServers: servers, keep: [1, 2] };
	const kept = hasEntry && !bare;
	const indent = random.pick<string | number>([0, 2, 4, "\t"]);
	return {
		text: JSON.stringify(config, null, indent),
		desired,
		lifecycle: kept ? lifecycle : undefined,
		timeout: kept ? timeout : undefined,
	};
};

it("#given any OmO config and desired registration #when registering omo #then lifecycle and requestTimeoutMs are set or preserved and a second register is unchanged (fix 8598200)", () => {
	const run = forAll(omoCase, (input) => {
		reset(omoPath());
		if (input.text !== undefined) writeConfig(omoPath(), input.text);
		registerClient("omo", input.desired, ctx());
		const entry = entryOf(omoPath());
		expect(own(entry, "lifecycle")).toBe(input.lifecycle ?? "keep-alive");
		expect(own(entry, "requestTimeoutMs")).toBe(input.timeout ?? 180000);
		expect(registerClient("omo", input.desired, ctx()).action).toBe("unchanged");
	});
	expect(run.cases).toBe(200);
});

const tomlChars = "ab'\"\\#[]{}=\n\t é😀\u2028";

interface CodexCase {
	readonly text: string | undefined;
	readonly command: string;
	readonly args: string[];
}

const codexCase: Gen<CodexCase> = (random, size) => ({
	text: random.pick([undefined, "", "[other]\nx = 1\n", '# c\n[mcp_servers.other]\ncommand = "keep"']),
	command: gen.string({ chars: tomlChars })(random, size),
	args: gen.array(gen.string({ chars: tomlChars }), { max: 4 })(random, size),
});

it.failing(
	"#given arbitrary command and args #when registering codex #then the table reads back the same launch and a second register is unchanged (invariant inv-127)",
	() => {
		const run = forAll(codexCase, (input) => {
			reset(codexPath());
			if (input.text !== undefined) writeConfig(codexPath(), input.text);
			const desired = registration(input.command, input.args, {});
			registerClient("codex", desired, ctx());
			const before = readClientEntry("codex", ctx()).entry;
			expect(before?.command).toBe(input.command);
			expect(before?.args).toEqual(input.args);
			expect(registerClient("codex", desired, ctx()).action).toBe("unchanged");
		});
		expect(run.cases).toBe(200);
	},
);

const envKeyPool = ["", "__proto__", "constructor", "toString", "a.b", "a b", 'q"k', "b\\s", "A_1", "é"];

const envPairs: Gen<[string, string][]> = (random, size) =>
	gen.array<[string, string]>((r, s) => [r.pick(envKeyPool), gen.string({ chars: "ab'\"\\# é😀=" })(r, s)], {
		min: 1,
		max: 4,
	})(random, size);

it.failing(
	"#given env keys of any shape #when registering codex #then every desired env key reads back as an own property with its value (invariant inv-128)",
	() => {
		const run = forAll(envPairs, (pairs) => {
			reset(codexPath());
			const env: EnvUpdate = Object.fromEntries(pairs);
			registerClient("codex", registration("/bin/x", [], env), ctx());
			const read = readClientEntry("codex", ctx()).entry;
			const actual = read?.env ?? {};
			for (const [key, value] of Object.entries(env)) {
				expect(Object.hasOwn(actual, key) && own(actual, key) === value).toBe(true);
			}
		});
		expect(run.cases).toBe(200);
	},
);

const updatePool = ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf", "A", "B"];

interface EnvCase {
	readonly existing: [string, string][];
	readonly update: [string, string | undefined][];
}

const envCase: Gen<EnvCase> = (random, size) => ({
	existing: gen.array<[string, string]>((r, s) => [r.pick(updatePool), shortText(r, s)], { max: 4 })(random, size),
	update: gen.array<[string, string | undefined]>(
		(r, s) => [r.pick(updatePool), r.bool(0.3) ? undefined : shortText(r, s)],
		{ max: 4 },
	)(random, size),
});

it.failing(
	"#given existing and updated env records with prototype-like keys #when registering omo #then the written env holds exactly the merged own keys (invariant inv-129)",
	() => {
		const run = forAll(envCase, (input) => {
			reset(omoPath());
			const existing: Record<string, string> = Object.fromEntries(input.existing);
			const update: EnvUpdate = Object.fromEntries(input.update);
			writeConfig(
				omoPath(),
				JSON.stringify({
					mcpServers: {
						opencua: { command: "c", args: [], env: existing, lifecycle: "keep-alive", requestTimeoutMs: 1 },
					},
				}),
			);
			const desired: DesiredRegistration = {
				launch: { command: "c", args: [] },
				env: update,
				envSatisfied: () => false,
			};
			registerClient("omo", desired, ctx());
			const expected: [string, unknown][] = [];
			for (const [key, value] of ownEntries(existing)) {
				if (!Object.hasOwn(update, key)) expected.push([key, value]);
				else if (own(update, key) !== undefined) expected.push([key, own(update, key)]);
			}
			for (const [key, value] of ownEntries(update)) {
				if (value !== undefined && !Object.hasOwn(existing, key)) expected.push([key, value]);
			}
			const actual = ownEntries(own(entryOf(omoPath()), "env"));
			const render = (pairs: [string, unknown][]) => pairs.map((pair) => JSON.stringify(pair)).sort();
			expect(render(actual)).toEqual(render(expected));
		});
		expect(run.cases).toBe(200);
	},
);

const multiLineValues = [
	"list = [\n  [1, 2]\n]",
	'list = [\n  ["a"],\n  ["b"]\n]',
	'doc = """\n[x]\n"""',
	"list = [\n  [1, 2],\n]",
	'name = "v"',
];

it.failing(
	"#given an opencua table with a multi-line extra value #when registering codex #then the value stays contiguous in the output (invariant inv-132)",
	() => {
		const run = forAll(gen.pick(multiLineValues), (value) => {
			reset(codexPath());
			writeConfig(codexPath(), `[mcp_servers.opencua]\ncommand = "old"\n${value}\n\n[other]\nk = 1\n`);
			registerClient("codex", registration("/new", [], { A: "1" }), ctx());
			expect(readFileSync(codexPath(), "utf8")).toContain(value);
		});
		expect(run.cases).toBe(200);
	},
);

interface IdemCase {
	readonly client: "omo" | "cursor";
	readonly text: string | undefined;
	readonly desired: DesiredRegistration;
}

const idemCase: Gen<IdemCase> = (random, size) => {
	const desired = desiredGen(random, size);
	const client = random.pick<"omo" | "cursor">(["omo", "cursor"]);
	const shape = random.int(0, 4);
	if (shape === 0) return { client, text: undefined, desired };
	if (shape === 1) return { client, text: random.pick(["", "  \n", "\t"]), desired };
	const servers: Record<string, unknown> = {};
	if (random.bool()) servers["apple-cua"] = { command: shortText(random, size) };
	if (random.bool()) servers["other"] = { command: "keep", args: ["a"] };
	if (random.bool(0.8)) {
		const entry: Record<string, unknown> = {
			command: random.bool() ? desired.launch.command : shortText(random, size),
			args: random.bool() ? [...desired.launch.args, 5] : [],
			env: random.pick<unknown>([{ X: 5, A: null }, satisfiedEnv(desired.env), "x", { D: "d" }]),
			enabled: true,
		};
		const lifecycle = random.pick<unknown>([undefined, "eager", null, 5]);
		if (lifecycle !== undefined) entry["lifecycle"] = lifecycle;
		const timeout = random.pick<unknown>([undefined, 1, "180000", null]);
		if (timeout !== undefined) entry["requestTimeoutMs"] = timeout;
		servers["opencua"] = random.bool(0.1) ? 5 : entry;
	}
	const config = shape === 2 ? { keep: true } : { mcpServers: servers };
	return { client, text: JSON.stringify(config, null, random.pick<string | number>([0, 2, "\t"])), desired };
};

it("#given any JSON config and a self-consistent desired registration #when registering omo or cursor twice #then the second register is unchanged (invariant inv-130)", () => {
	const run = forAll(idemCase, (input) => {
		const path = input.client === "omo" ? omoPath() : cursorPath();
		reset(path);
		if (input.text !== undefined) writeConfig(path, input.text);
		registerClient(input.client, input.desired, ctx());
		expect(registerClient(input.client, input.desired, ctx()).action).toBe("unchanged");
	});
	expect(run.cases).toBe(200);
});
