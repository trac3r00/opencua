import { afterAll, expect, it, mock } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { SurfacePointerEvent } from "./owned-surfaces.js";

interface FakeSocket {
	on(event: string, listener: () => void): FakeSocket;
	unref(): FakeSocket;
	destroy(): void;
	end(): FakeSocket;
	write(line: string): boolean;
}

const writes: string[] = [];
const fakeSocket: FakeSocket = {
	on: () => fakeSocket,
	unref: () => fakeSocket,
	destroy: () => undefined,
	end: () => fakeSocket,
	write: (line: string) => {
		writes.push(line);
		return true;
	},
};
mock.module("node:net", () => ({ connect: () => fakeSocket, createServer: () => fakeSocket }));

const mod = await import("./owned-surfaces.js");

const root = realpathSync(mkdtempSync(join(tmpdir(), "opencua-owned-surfaces-property-")));
const fresh = (): string => realpathSync(mkdtempSync(join(root, "c-")));

afterAll(() => {
	mod.setSurfaceBinaryForTesting(undefined);
	rmSync(root, { recursive: true, force: true });
});

const DOUBLES = [
	0,
	-0,
	-0.04,
	0.05,
	1.25,
	1e-7,
	1e21,
	-1e21,
	2 ** 53 / 10,
	Number.MAX_VALUE,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
];

it.failing(
	"#given any pointer event #when sendSurfacePointer writes it #then the line has five well formed fields (invariant inv-992)",
	() => {
		const dir = fresh();
		writeFileSync(mod.surfaceSocketPath(5151, { stateDir: dir }), "");
		const coordinate = gen.oneOf(gen.pick(DOUBLES), gen.float(-5000, 5000));
		const run = forAll(
			gen.tuple(
				gen.pick([1, 42, 0x7fffffff, 1.5, -3, 0]),
				gen.bool(),
				gen.pick(["down", "drag", "up", "move", "bogus"]),
				coordinate,
				coordinate,
			),
			([tag, context, kind, x, y]) => {
				writes.length = 0;
				const event: SurfacePointerEvent = { tag, context, kind: kind as SurfacePointerEvent["kind"], x, y };
				expect(mod.sendSurfacePointer(5151, event, { stateDir: dir })).toBe(true);
				expect(writes[0] ?? "").toMatch(/^\d+ [01] [DGUM] -?\d+(\.\d)? -?\d+(\.\d)?\n$/);
			},
		);
		expect(run.cases).toBe(200);
	},
);

it("#given a tag in range and a context flag #when surfaceCursorUserData encodes them #then low 32 bits give the tag and bit 32 the flag (invariant inv-991)", () => {
	const run = forAll(
		gen.tuple(gen.oneOf(gen.pick([1, 2, 0x7ffffffe, 0x7fffffff]), gen.int(1, 0x7fffffff)), gen.bool()),
		([tag, context]) => {
			const data = mod.surfaceCursorUserData(tag, context);
			expect(Number.isSafeInteger(data)).toBe(true);
			expect(data % 2 ** 32).toBe(tag);
			expect(Math.floor(data / 2 ** 32) % 2).toBe(context ? 1 : 0);
		},
	);
	expect(run.cases).toBe(200);
	expect(
		exhaustive(
			[
				[1, 0x7fffffff],
				[true, false],
			],
			(tag, context) => mod.surfaceCursorUserData(tag, context) % 2 ** 32 === tag,
		).cases,
	).toBe(4);
});

it.failing(
	"#given surfaces registered in order #when the registry is read back #then it returns them deduplicated in order with positive pids (invariant inv-996)",
	() => {
		const surface = gen.record({
			pid: gen.oneOf(gen.pick([0, -1, 1.5, 1, 2, 3, 4242, 2 ** 53 - 1]), gen.int(1, 99999)),
			title: gen.string(),
			url: gen.string(),
		});
		const run = forAll(
			gen.array(surface, { max: 6 }),
			(surfaces) => {
				const dir = fresh();
				const options = { stateDir: dir, startTime: () => "S" };
				let expected: { pid: number; title: string; url: string }[] = [];
				for (const entry of surfaces) {
					mod.registerOwnedSurface(entry, options);
					expected = expected.filter((item) => item.pid !== entry.pid);
					expected.push({ pid: entry.pid, title: entry.title, url: entry.url });
				}
				const read = mod.readOwnedSurfaces({ stateDir: dir });
				expect(read.map((item) => ({ pid: item.pid, title: item.title, url: item.url }))).toEqual(expected);
				for (const item of read) expect(Number.isSafeInteger(item.pid) && item.pid > 0).toBe(true);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	},
);
