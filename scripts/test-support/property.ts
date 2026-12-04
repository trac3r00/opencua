import { inspect } from "node:util";

export interface Random {
	next(): number;
	int(min: number, max: number): number;
	pick<T>(values: readonly T[]): T;
	bool(chance?: number): boolean;
}

export type Gen<T> = (random: Random, size: number) => T;

export interface PropertyOptions {
	readonly seed?: number;
	readonly cases?: number;
	readonly maxSize?: number;
}

export interface Campaign {
	readonly seed: number;
	readonly cases: number;
}

const DEFAULT_SEED = 0x0c0a5eed;
const DEFAULT_CASES = 200;
const DEFAULT_MAX_SIZE = 30;
const DEFAULT_CHARS = "abcXYZ019 _-./:,;'\"\\\n\t{}[]()<>é한😀";

export function mulberry32(seed: number): Random {
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
	return {
		next,
		int,
		pick: <T>(values: readonly T[]): T => {
			if (values.length === 0) throw new Error("pick needs at least one value");
			return values[int(0, values.length - 1)] as T;
		},
		bool: (chance = 0.5) => next() < chance,
	};
}

export const gen = {
	constant:
		<T>(value: T): Gen<T> =>
		() =>
			value,
	int:
		(min: number, max: number): Gen<number> =>
		(random) =>
			random.int(min, max),
	float:
		(min: number, max: number): Gen<number> =>
		(random) =>
			min + random.next() * (max - min),
	bool:
		(chance = 0.5): Gen<boolean> =>
		(random) =>
			random.bool(chance),
	pick:
		<T>(values: readonly T[]): Gen<T> =>
		(random) =>
			random.pick(values),
	oneOf:
		<T>(...generators: readonly Gen<T>[]): Gen<T> =>
		(random, size) =>
			random.pick(generators)(random, size),
	array:
		<T>(item: Gen<T>, options: { readonly min?: number; readonly max?: number } = {}): Gen<T[]> =>
		(random, size) => {
			const min = options.min ?? 0;
			const max = Math.max(min, Math.min(options.max ?? min + size, min + size));
			return Array.from({ length: random.int(min, max) }, () => item(random, size));
		},
	string:
		(options: { readonly chars?: string; readonly min?: number; readonly max?: number } = {}): Gen<string> =>
		(random, size) => {
			const alphabet = Array.from(options.chars ?? DEFAULT_CHARS);
			const min = options.min ?? 0;
			const max = Math.max(min, Math.min(options.max ?? min + size, min + size));
			return Array.from({ length: random.int(min, max) }, () => random.pick(alphabet)).join("");
		},
	tuple:
		<T extends readonly unknown[]>(...items: { readonly [K in keyof T]: Gen<T[K]> }): Gen<T> =>
		(random, size) =>
			items.map((item) => item(random, size)) as unknown as T,
	record:
		<T extends Record<string, unknown>>(shape: { readonly [K in keyof T]: Gen<T[K]> }): Gen<T> =>
		(random, size) =>
			Object.fromEntries(Object.entries<Gen<unknown>>(shape).map(([key, item]) => [key, item(random, size)])) as T,
	map:
		<T, U>(source: Gen<T>, change: (value: T) => U): Gen<U> =>
		(random, size) =>
			change(source(random, size)),
};

function fromEnv(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return undefined;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 0)
		throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
	return value;
}

function settings(options: PropertyOptions): Required<PropertyOptions> {
	return {
		seed: fromEnv("PROPERTY_SEED") ?? options.seed ?? DEFAULT_SEED,
		cases: fromEnv("PROPERTY_CASES") ?? options.cases ?? DEFAULT_CASES,
		maxSize: options.maxSize ?? DEFAULT_MAX_SIZE,
	};
}

function sizeAt(index: number, cases: number, maxSize: number): number {
	return cases <= 1 ? maxSize : Math.floor((index * maxSize) / (cases - 1));
}

function draw<T>(generator: Gen<T>, seed: number, index: number, size: number): T {
	return generator(mulberry32(seed + Math.imul(index + 1, 0x9e3779b1)), size);
}

interface Found {
	readonly size: number;
	readonly value: unknown;
	readonly error: unknown;
}

function failure(seed: number, index: number, cases: number, found: Found): Error {
	const reason = found.error instanceof Error ? found.error.message : String(found.error);
	const input = inspect(found.value, { depth: 6, breakLength: 120 });
	return new Error(
		`property failed at case ${index + 1} of ${cases} (seed ${seed}, size ${found.size})\ninput: ${input}\n${reason}`,
		{ cause: found.error },
	);
}

const RETURNED_FALSE = new Error("property returned false");

function violation<T>(property: (value: T) => unknown, value: T): unknown {
	try {
		return property(value) === false ? RETURNED_FALSE : undefined;
	} catch (error) {
		return error ?? new Error("property threw an empty value");
	}
}

async function violationAsync<T>(property: (value: T) => Promise<unknown>, value: T): Promise<unknown> {
	try {
		return (await property(value)) === false ? RETURNED_FALSE : undefined;
	} catch (error) {
		return error ?? new Error("property threw an empty value");
	}
}

/**
 * Checks `property` on generated values, smallest sizes first. A failure names the seed, the case and the input, after
 * retrying that case at smaller sizes; `PROPERTY_SEED` and `PROPERTY_CASES` replay or widen a run.
 */
export function forAll<T>(generator: Gen<T>, property: (value: T) => unknown, options: PropertyOptions = {}): Campaign {
	const { seed, cases, maxSize } = settings(options);
	for (let index = 0; index < cases; index += 1) {
		const size = sizeAt(index, cases, maxSize);
		const value = draw(generator, seed, index, size);
		const error = violation(property, value);
		if (error === undefined) continue;
		let found: Found = { size, value, error };
		for (let smaller = 0; smaller < size; smaller += 1) {
			const candidate = draw(generator, seed, index, smaller);
			const again = violation(property, candidate);
			if (again === undefined) continue;
			found = { size: smaller, value: candidate, error: again };
			break;
		}
		throw failure(seed, index, cases, found);
	}
	return { seed, cases };
}

export async function forAllAsync<T>(
	generator: Gen<T>,
	property: (value: T) => Promise<unknown>,
	options: PropertyOptions = {},
): Promise<Campaign> {
	const { seed, cases, maxSize } = settings(options);
	for (let index = 0; index < cases; index += 1) {
		const size = sizeAt(index, cases, maxSize);
		const value = draw(generator, seed, index, size);
		const error = await violationAsync(property, value);
		if (error === undefined) continue;
		let found: Found = { size, value, error };
		for (let smaller = 0; smaller < size; smaller += 1) {
			const candidate = draw(generator, seed, index, smaller);
			const again = await violationAsync(property, candidate);
			if (again === undefined) continue;
			found = { size: smaller, value: candidate, error: again };
			break;
		}
		throw failure(seed, index, cases, found);
	}
	return { seed, cases };
}

/** Checks `property` on every combination of the given finite domains and returns how many it checked. */
export function exhaustive<T extends readonly unknown[]>(
	domains: { readonly [K in keyof T]: readonly T[K][] },
	property: (...values: T) => unknown,
): { readonly cases: number } {
	const lists: readonly (readonly unknown[])[] = domains;
	if (lists.some((list) => list.length === 0)) throw new Error("exhaustive needs every domain to be non-empty");
	const at = lists.map(() => 0);
	let cases = 0;
	while (true) {
		const values = lists.map((list, position) => list[at[position] ?? 0]) as unknown as T;
		const error = violation((input: T) => property(...input), values);
		if (error !== undefined) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(
				`property failed at combination ${cases + 1}\ninput: ${inspect(values, { depth: 6, breakLength: 120 })}\n${reason}`,
				{ cause: error },
			);
		}
		cases += 1;
		let position = lists.length - 1;
		while (position >= 0) {
			const next = (at[position] ?? 0) + 1;
			if (next < (lists[position]?.length ?? 0)) {
				at[position] = next;
				break;
			}
			at[position] = 0;
			position -= 1;
		}
		if (position < 0) return { cases };
	}
}
