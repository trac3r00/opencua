import { describe, expect, it, mock } from "bun:test";
import * as fs from "node:fs";
import { exhaustive } from "@opencua/test-support";

type Handler = (...args: readonly unknown[]) => unknown;

const handlers: Record<string, Handler> = {};
const frees: unknown[] = [];

const realExistsSync = fs.existsSync;

function makeFunc(
	name: string,
): ((...args: readonly unknown[]) => unknown) & { async: (...args: readonly unknown[]) => void } {
	const call = (...args: readonly unknown[]): unknown => {
		const handler = handlers[name];
		if (handler === undefined) throw new Error(`no stub for ${name}`);
		return handler(...args);
	};
	const callAsync = (...args: readonly unknown[]): void => {
		const callback = args[args.length - 1];
		const rest = args.slice(0, -1);
		try {
			const result = call(...rest);
			if (typeof callback === "function") callback(null, result);
		} catch (error) {
			if (typeof callback === "function") callback(error, null);
		}
	};
	return Object.assign(call, { async: callAsync });
}

mock.module("node:fs", () => ({
	...fs,
	existsSync: (path: string): boolean => path.endsWith("libsckit.dylib") || realExistsSync(path),
}));

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({ func: (name: string) => makeFunc(name) }),
		out: (type: string) => type,
		decode: (buffer: Buffer, _type: string, length: number) => buffer.subarray(0, length),
	},
}));

handlers["sck_free"] = (bytes: unknown) => {
	frees.push(bytes);
	return undefined;
};

const { captureWindowViaSck, captureMainDisplayPngViaSck } = await import("./sckit.js");

function isIntIn(value: unknown, min: number, max: number): boolean {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

describe("sckit properties", () => {
	it.failing(
		"#given malformed numeric window capture arguments #when captureWindowViaSck runs #then native only receives integers in the declared C ranges (invariant inv-743)",
		() => {
			const bad: readonly number[] = [
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				0.8,
				-1,
				0,
				2 ** 31,
				2 ** 32,
				2 ** 53,
			];
			const positions: readonly number[] = [0, 1, 2, 3];
			const run = exhaustive<[number, number]>([bad, positions], (value, position) => {
				let recorded: readonly unknown[] | null = null;
				handlers["sckit_capture_window"] = (...args: readonly unknown[]) => {
					recorded = args.slice(0, 5);
					return null;
				};
				const windowId = position === 0 ? value : 1;
				const maxWidth = position === 1 ? value : 800;
				const maxHeight = position === 2 ? value : 600;
				const quality = position === 3 ? value : 80;
				try {
					captureWindowViaSck(windowId, maxWidth, maxHeight, "jpeg", quality);
				} catch {
					// rejection is acceptable
				}
				const seen: readonly unknown[] | null = recorded;
				if (seen === null) return true;
				return (
					isIntIn(seen[0], 1, 2 ** 32 - 1) &&
					isIntIn(seen[1], 1, 2 ** 31 - 1) &&
					isIntIn(seen[2], 1, 2 ** 31 - 1) &&
					isIntIn(seen[4], 0, 2 ** 31 - 1)
				);
			});
			expect(run.cases).toBe(36);
		},
	);

	it.failing(
		"#given native results with any pointer length and code #when a capture finishes or throws #then every non-null pointer is freed exactly once (invariant inv-744)",
		() => {
			const run = exhaustive<[string, boolean, number, number]>(
				[
					["window", "display"],
					[false, true],
					[-7, -1, 0, 1, 100],
					[0, -1, -6],
				],
				(path, hasPointer, length, code) => {
					const pointer = hasPointer ? Buffer.alloc(100, 7) : null;
					frees.length = 0;
					handlers["sckit_capture_window"] = (...args: readonly unknown[]) => {
						const outLen = args[5];
						if (Array.isArray(outLen)) outLen[0] = length;
						return pointer;
					};
					handlers["sck_capture_main_display_png"] = (...args: readonly unknown[]) => {
						const outBytes = args[2];
						const outLen = args[3];
						if (Array.isArray(outBytes)) outBytes[0] = pointer;
						if (Array.isArray(outLen)) outLen[0] = length;
						return code;
					};
					try {
						if (path === "window") captureWindowViaSck(5, 800, 600, "png", 80);
						else captureMainDisplayPngViaSck(800, 600);
					} catch {
						// failures are fine; only the release count matters
					}
					const expected = pointer === null ? 0 : 1;
					const matching = frees.filter((entry) => entry === pointer).length;
					return pointer === null ? frees.length === 0 : matching === expected && frees.length === expected;
				},
			);
			expect(run.cases).toBe(60);
		},
	);

	it("#given any nonzero result code from the native display capture #when captureMainDisplayPngViaSck runs #then it throws a message naming the code and known codes get a specific description (invariant inv-749)", () => {
		const codes: readonly number[] = [-10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 1];
		const run = exhaustive<[number]>([codes], (code) => {
			handlers["sck_capture_main_display_png"] = () => code;
			let message = "";
			try {
				captureMainDisplayPngViaSck(800, 600);
			} catch (error) {
				message = error instanceof Error ? error.message : "";
			}
			if (!message.includes(`(code ${code})`)) return false;
			if (code >= -6 && code <= -1 && message.includes("unknown")) return false;
			return true;
		});
		expect(run.cases).toBe(11);
	});
});
