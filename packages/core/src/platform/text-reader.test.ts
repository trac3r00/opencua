import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import { TextReader, type TextReaderWorker } from "./text-reader.js";

const LONG = 60_000;
const texts = [{ text: "Password", confidence: 1, box: { x: 0, y: 0, width: 10, height: 10 } }];
const image = Buffer.from("image");

class FakeWorker implements TextReaderWorker {
	readonly sent: unknown[] = [];
	killed = false;
	private readonly listeners = new Map<string, (message?: unknown) => void>();

	failSend: (() => void) | undefined;

	send(message: unknown, onFailure: () => void): void {
		this.sent.push(message);
		this.failSend = onFailure;
	}

	kill(): void {
		this.killed = true;
	}

	on(event: string, listener: (message?: unknown) => void): void {
		this.listeners.set(event, listener);
	}

	emit(event: string, message?: unknown): void {
		this.listeners.get(event)?.(message);
	}
}

function readerWithWorkers(): { readonly reader: TextReader; readonly workers: FakeWorker[] } {
	const workers: FakeWorker[] = [];
	const reader = new TextReader(() => {
		const worker = new FakeWorker();
		workers.push(worker);
		return worker;
	});
	return { reader, workers };
}

describe("reading the text of an image in another process", () => {
	it("answers with what the worker read, one worker for all images", async () => {
		const { reader, workers } = readerWithWorkers();
		for (const id of [1, 2]) {
			const read = reader.read(image, LONG);
			workers[0]?.emit("message", { id, texts });
			expect(await read).toEqual(texts);
		}
		expect(workers).toHaveLength(1);
		reader.close();
		expect(workers[0]?.killed).toBe(true);
	});

	it("gives up at its budget, holds up no other image behind an overdue one, and reads two in turn", async () => {
		const { reader, workers } = readerWithWorkers();
		expect(await reader.read(image, 1)).toBeUndefined();
		expect(await reader.read(image, LONG)).toBeUndefined();
		expect(workers[0]?.sent).toHaveLength(1);
		workers[0]?.emit("message", { id: 1, texts: [] });
		const reads = [reader.read(image, LONG), reader.read(image, LONG)];
		for (const id of [2, 3]) {
			await Promise.resolve();
			expect(workers[0]?.sent).toHaveLength(id);
			workers[0]?.emit("message", { id, texts });
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(await Promise.all(reads)).toEqual([texts, texts]);
		reader.close();
	});

	it("starts no worker once closed, also not for an image that waited its turn", async () => {
		const { reader, workers } = readerWithWorkers();
		const reads = [reader.read(image, LONG), reader.read(image, LONG)];
		reader.close();
		expect(await Promise.all(reads)).toEqual([undefined, undefined]);
		expect(await reader.read(image, LONG)).toBeUndefined();
		expect(workers.map(({ killed }) => killed)).toEqual([true]);
	});

	it("ends a worker the image did not reach, and one that never answers, so the next image is read", async () => {
		vi.useFakeTimers();
		try {
			const { reader, workers } = readerWithWorkers();
			const lost = reader.read(image, LONG);
			workers[0]?.failSend?.();
			expect(await lost).toBeUndefined();
			expect(workers[0]?.killed).toBe(true);
			const hung = reader.read(image, 1);
			await vi.advanceTimersByTimeAsync(1);
			expect(await hung).toBeUndefined();
			expect(workers[1]?.killed).toBe(false);
			await vi.advanceTimersByTimeAsync(300_000);
			expect(workers[1]?.killed).toBe(true);
			const next = reader.read(image, LONG);
			workers[2]?.emit("message", { id: 3, texts });
			expect(await next).toEqual(texts);
			reader.close();
		} finally {
			vi.useRealTimers();
		}
	});

	it("answers nothing when the worker dies or cannot start, and starts another for the next image", async () => {
		const { reader, workers } = readerWithWorkers();
		const read = reader.read(image, LONG);
		workers[0]?.emit("exit");
		expect(await read).toBeUndefined();
		const next = reader.read(image, LONG);
		workers[1]?.emit("message", { id: 2, texts });
		expect(await next).toEqual(texts);
		reader.close();
		const broken = new TextReader(() => {
			throw new Error("no process");
		});
		expect(await broken.read(image, LONG)).toBeUndefined();
	});
});
