import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { forAll, forAllAsync, gen } from "@opencua/test-support";

const calls: string[][] = [];
let activeImpl: () => Promise<unknown> = () => Promise.resolve(undefined);
let openImpl: () => Promise<readonly unknown[]> = () => Promise.resolve([]);

mock.module("node:child_process", () => ({
	execFile: (
		file: string,
		args: readonly string[],
		callback: (error: Error | null, result: { stdout: string; stderr: string }) => void,
	) => {
		calls.push([file, ...args]);
		callback(null, { stdout: "", stderr: "" });
	},
}));

mock.module("get-windows", () => ({
	activeWindow: () => activeImpl(),
	openWindows: () => openImpl(),
}));

const { MacOSWindows } = await import("./macos.js");

function decodeLiteral(text: string): string | null {
	if (!text.startsWith('"')) return null;
	let out = "";
	let index = 1;
	while (index < text.length) {
		const char = text[index];
		if (char === "\\") {
			const next = text[index + 1];
			if (next === undefined) return null;
			out += next;
			index += 2;
			continue;
		}
		if (char === '"') return index === text.length - 1 ? out : null;
		out += char ?? "";
		index += 1;
	}
	return null;
}

const nasty = gen.oneOf(
	gen.string(),
	gen.string({ chars: '\\"\n\r\u0000\uD800\uDC00a ' }),
	gen.pick(["", "\\", '"', 'x" to quit\ntell application "Finder', "abc\\", '\\"', "\uD800"]),
);

async function flush(isDone: () => boolean): Promise<void> {
	for (let step = 0; step < 50 && !isDone(); step += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

afterEach(() => {
	activeImpl = () => Promise.resolve(undefined);
	openImpl = () => Promise.resolve([]);
});

describe("#given macos windows properties", () => {
	it("#given any bundle id or name #when activate builds the osascript script #then it holds exactly one string literal decoding to the argument (invariant inv-1230)", () => {
		const windows = new MacOSWindows();
		const pending: Promise<void>[] = [];
		const run = forAll(nasty, (value) => {
			calls.length = 0;
			pending.push(windows.activate(value));
			const call = calls[0];
			expect(call?.[0]).toBe("osascript");
			expect(call?.[1]).toBe("-e");
			const script = call?.[2] ?? "";
			const prefix = "tell application ";
			const suffix = " to activate";
			expect(script.startsWith(prefix)).toBe(true);
			expect(script.endsWith(suffix)).toBe(true);
			const literal = script.slice(prefix.length, script.length - suffix.length);
			expect(decodeLiteral(literal)).toBe(value);
		});
		expect(run.cases).toBe(200);
		return Promise.all(pending);
	});

	it.failing(
		"#given get-windows calls that never settle #when active or list is called #then each call settles in bounded time (invariant inv-1237)",
		async () => {
			activeImpl = () => new Promise<unknown>(() => {});
			openImpl = () => new Promise<readonly unknown[]>(() => {});
			const spy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
				queueMicrotask(callback);
				return 0;
			}) as unknown as typeof setTimeout);
			try {
				const windows = new MacOSWindows();
				const run = await forAllAsync(
					gen.pick(["list", "active"] as const),
					async (method) => {
						let settled = false;
						const call = method === "list" ? windows.list() : windows.active();
						call.then(
							() => {
								settled = true;
							},
							() => {
								settled = true;
							},
						);
						await flush(() => settled);
						expect(settled).toBe(true);
					},
					{ cases: 6 },
				);
				expect(run.cases).toBe(6);
			} finally {
				spy.mockRestore();
			}
		},
	);
});
