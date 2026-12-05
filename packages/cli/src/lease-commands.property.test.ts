import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_LEASE_MS, type WindowLease, readLeases, writeLeases } from "@opencua/core/light";
import { forAllAsync, gen } from "@opencua/test-support";
import { Command } from "commander";
import { type LeaseHost, registerLeaseCommands } from "./lease-commands.js";

type App = { readonly name: string; readonly bundleId: string; readonly pid: number };
type Win = { readonly id: number; readonly title: string };

const NOW = Date.parse("2026-11-23T10:00:00.000Z");
const MINUTE = 60_000;

async function withDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "opencua-lease-prop-"));
	try {
		return await body(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function run(
	dir: string,
	host: LeaseHost,
	args: readonly string[],
	options: { readonly now?: number; readonly newId?: () => string } = {},
): Promise<string> {
	const written: string[] = [];
	let counter = 1;
	const program = new Command().exitOverride();
	program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
	registerLeaseCommands(program, {
		isJsonOutput: () => true,
		stateDir: () => dir,
		now: () => new Date(options.now ?? NOW),
		host: async () => host,
		newId: options.newId ?? (() => `L-p${counter++}`),
		write: (text) => written.push(text),
	});
	await program.parseAsync(["lease", ...args], { from: "user" });
	return written.join("");
}

function simpleHost(apps: readonly App[], windows: readonly Win[]): LeaseHost {
	return { apps: () => apps, windows: async () => windows, startTime: () => "1795400000.1" };
}

const textEdit = simpleHost(
	[{ name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 4242 }],
	[{ id: 77, title: "Untitled" }],
);

function stored(id: string, expiresAt: string): WindowLease {
	return {
		id,
		holder: "qa",
		target: { bundleId: "com.apple.TextEdit", pid: 4242, startedAt: "1795400000.1", windowId: 77 },
		tools: ["click"],
		grantedAt: new Date(NOW - 20 * MINUTE).toISOString(),
		expiresAt,
		grantedBy: "cli",
	};
}

function revokeEvents(dir: string): readonly Record<string, unknown>[] {
	const directory = join(dir, "audit");
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.flatMap((name) =>
			readFileSync(join(directory, name), "utf8")
				.split("\n")
				.filter((line) => line.length > 0)
				.map((line) => JSON.parse(line) as Record<string, unknown>),
		)
		.filter((event) => event["event"] === "revoke");
}

it.failing(
	"#given apps whose names or pids are digit strings #when --app is numeric text #then a grant only selects the app whose pid equals that integer exactly (invariant inv-162)",
	async () => {
		const appGen = gen.record<App>({
			name: gen.pick(["1234", "007", "Notes", "9007199254740993", "42"]),
			bundleId: gen.pick(["1234", "007", "com.a", "9007199254740993"]),
			pid: gen.pick([7, 1234, 42, 9007199254740992, 5]),
		});
		const caseGen = gen.tuple<[App[], string]>(
			gen.array(appGen, { min: 1, max: 4 }),
			gen.pick(["1234", "007", "7", " 42 ", "9007199254740993", "0042"]),
		);
		const result = await forAllAsync(
			caseGen,
			async ([apps, wanted]) =>
				withDir(async (dir) => {
					let out: string;
					try {
						out = await run(dir, simpleHost(apps, [{ id: 1, title: "w" }]), [
							"grant",
							"--holder=qa",
							`--app=${wanted}`,
							"--tools=click",
						]);
					} catch {
						return;
					}
					const lease = JSON.parse(out) as WindowLease;
					expect(BigInt(lease.target.pid)).toBe(BigInt(wanted.trim()));
				}),
			{ cases: 200 },
		);
		expect(result.cases).toBe(200);
	},
);

it("#given a sequence of grants with an id source that may repeat #when each grant is written #then the lease ids in the state file stay unique (invariant inv-159)", async () => {
	const idsGen = gen.array(gen.pick(["L-a", "L-b", "L-c"]), { min: 2, max: 5 });
	const result = await forAllAsync(
		idsGen,
		async (ids) =>
			withDir(async (dir) => {
				const queue = [...ids];
				for (let index = 0; index < ids.length; index += 1) {
					await run(dir, textEdit, ["grant", "--holder=qa", "--app=com.apple.TextEdit", "--tools=click"], {
						newId: () => queue.shift() ?? "L-z",
					});
					const leaseIds = readLeases(dir).map((entry) => entry.id);
					expect(new Set(leaseIds).size).toBe(leaseIds.length);
				}
				for (const id of readLeases(dir).map((entry) => entry.id)) {
					const before = readLeases(dir).length;
					const out = JSON.parse(await run(dir, textEdit, ["revoke", id])) as { revoked: string[] };
					expect(out.revoked).toEqual([id]);
					expect(readLeases(dir).length).toBe(before - 1);
				}
			}),
		{ cases: 50 },
	);
	expect(result.cases).toBe(50);
});

it("#given generated windows with overlapping titles and duplicate ids #when a grant names a window #then it succeeds only for a single match and a failed grant writes nothing (invariant inv-163)", async () => {
	const winGen = gen.record<Win>({
		id: gen.pick([1, 2, 3]),
		title: gen.pick(["Report 2024", "2024", "Budget", "budget notes", "", "İstanbul"]),
	});
	const caseGen = gen.tuple<[Win[], string | undefined]>(
		gen.array(winGen, { min: 0, max: 5 }),
		gen.pick<string | undefined>([undefined, "", "  ", "2024", "1", "2", "budget", "İ", "report"]),
	);
	const result = await forAllAsync(
		caseGen,
		async ([windows, wanted]) =>
			withDir(async (dir) => {
				const args = ["grant", "--holder=qa", "--app=com.apple.TextEdit", "--tools=click"];
				if (wanted !== undefined) args.push(`--window=${wanted}`);
				const host = simpleHost([{ name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 4242 }], windows);
				let out: string;
				try {
					out = await run(dir, host, args);
				} catch {
					expect(existsSync(join(dir, "leases.json"))).toBe(false);
					expect(existsSync(join(dir, "audit"))).toBe(false);
					return;
				}
				const lease = JSON.parse(out) as WindowLease;
				expect(windows.some((window) => window.id === lease.target.windowId)).toBe(true);
				if (wanted !== undefined && /^\d+$/.test(wanted.trim())) {
					expect(windows.filter((window) => window.id === Number(wanted.trim())).length).toBe(1);
				}
			}),
		{ cases: 200 },
	);
	expect(result.cases).toBe(200);
});

it("#given seeded leases including expired ones #when lease revoke runs by id or with --all #then the file keeps exactly the other leases in order and each removed lease has one audit entry (invariant inv-165)", async () => {
	const caseGen = gen.tuple<[number, number, boolean, boolean[]]>(
		gen.int(1, 5),
		gen.int(0, 7),
		gen.bool(),
		gen.array(gen.bool(), { min: 5, max: 5 }),
	);
	const result = await forAllAsync(
		caseGen,
		async ([count, pick, alsoAll, expired]) =>
			withDir(async (dir) => {
				writeLeases(
					dir,
					Array.from({ length: count }, (_, index) =>
						stored(`L-${index}`, new Date(NOW + (expired[index] === true ? -5 : 10) * MINUTE).toISOString()),
					),
				);
				const prior = readLeases(dir);
				const target = prior[pick];
				const all = target === undefined || alsoAll;
				const args =
					target === undefined
						? ["revoke", "--all"]
						: alsoAll
							? ["revoke", target.id, "--all"]
							: ["revoke", target.id];
				const out = JSON.parse(await run(dir, textEdit, args)) as { revoked: string[] };
				const removed = prior.filter((entry) => all || entry.id === target?.id).map((entry) => entry.id);
				expect(out.revoked).toEqual(removed);
				expect(readLeases(dir)).toEqual(prior.filter((entry) => !removed.includes(entry.id)));
				expect(revokeEvents(dir).map((event) => event["leaseId"])).toEqual(removed);
			}),
		{ cases: 60 },
	);
	expect(result.cases).toBe(60);
});

it("#given generated holders, notes and durations #when lease grant runs #then the emitted lease equals the persisted one and expiresAt minus grantedAt is the duration (invariant inv-166)", async () => {
	const maxSeconds = Math.floor(MAX_LEASE_MS / 1000);
	const caseGen = gen.tuple<[string, string | undefined, number, number]>(
		gen.map(gen.string({ chars: "abcXYZ019 _-é한", max: 20 }), (body) => ` h${body} `),
		gen.oneOf<string | undefined>(gen.constant(undefined), gen.constant(""), gen.string({ max: 40 })),
		gen.oneOf(gen.constant(1), gen.constant(maxSeconds), gen.int(1, maxSeconds)),
		gen.int(NOW - 1_000_000_000, NOW + 1_000_000_000),
	);
	const result = await forAllAsync(
		caseGen,
		async ([holder, note, seconds, at]) =>
			withDir(async (dir) => {
				const args = [
					"grant",
					`--holder=${holder}`,
					"--app=com.apple.TextEdit",
					"--tools=click",
					`--for=${seconds}s`,
				];
				if (note !== undefined) args.push(`--note=${note}`);
				const emitted = JSON.parse(await run(dir, textEdit, args, { now: at })) as WindowLease;
				const reread = readLeases(dir).find((entry) => entry.id === emitted.id);
				expect(reread).toEqual(emitted);
				expect(Date.parse(emitted.expiresAt) - Date.parse(emitted.grantedAt)).toBe(seconds * 1000);
			}),
		{ cases: 60 },
	);
	expect(result.cases).toBe(60);
});
