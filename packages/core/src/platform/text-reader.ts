import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { OcrTextObservation } from "./macos-ffi/vision.js";

const WORKER_PATH = fileURLToPath(new URL("./text-reader-worker.js", import.meta.url));
const IDLE_STOP_MILLISECONDS = 60_000;

export interface TextReaderWorker {
	send(message: unknown): void;
	on(event: "message", listener: (message: unknown) => void): void;
	on(event: "error" | "exit", listener: () => void): void;
	kill(): void;
}

function startProcess(): TextReaderWorker {
	const child = fork(WORKER_PATH, [], { serialization: "advanced", execArgv: [], stdio: "ignore" });
	child.unref();
	child.channel?.unref();
	return {
		send: (message) => void child.send(message as object, () => undefined),
		on: (event: string, listener: (message?: unknown) => void) => void child.on(event, listener),
		kill: () => void child.kill("SIGKILL"),
	};
}

export interface TextReaderReply {
	readonly id: number;
	/** Undefined when recognition failed. */
	readonly texts: readonly OcrTextObservation[] | undefined;
}

/**
 * Reads the text of an image in a process of its own. Recognition takes a tenth of a second once its model is ready, but
 * while macOS compiles that model a call was seen to hang for a minute and more, which must hold up neither a server
 * nor its exit.
 */
export class TextReader {
	private worker: TextReaderWorker | undefined;
	private waiting: { readonly id: number; settle(texts: TextReaderReply["texts"]): void } | undefined;
	private nextId = 1;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly spawn: () => TextReaderWorker = startProcess) {}

	/** The texts, or undefined when they are not there within the budget, also because an earlier image is still read. */
	async read(image: Buffer, budgetMs: number): Promise<TextReaderReply["texts"]> {
		if (this.waiting !== undefined) return undefined;
		clearTimeout(this.idleTimer);
		const id = this.nextId++;
		const answer = new Promise<TextReaderReply["texts"]>((resolve) => {
			this.waiting = { id, settle: resolve };
		});
		try {
			this.worker ??= this.start();
			this.worker.send({ id, image: new Uint8Array(image) });
		} catch {
			this.drop(this.worker);
		}
		let budget: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<undefined>((resolve) => {
			budget = setTimeout(() => resolve(undefined), budgetMs);
		});
		try {
			return await Promise.race([answer, late]);
		} finally {
			clearTimeout(budget);
		}
	}

	close(): void {
		clearTimeout(this.idleTimer);
		this.worker?.kill();
		this.drop(this.worker);
	}

	private start(): TextReaderWorker {
		const worker = this.spawn();
		worker.on("message", (message) => {
			const reply = message as TextReaderReply;
			if (this.worker === worker && this.waiting?.id === reply.id) this.settle(reply.texts);
		});
		worker.on("error", () => this.drop(worker));
		worker.on("exit", () => this.drop(worker));
		return worker;
	}

	private settle(texts: TextReaderReply["texts"]): void {
		const { waiting } = this;
		this.waiting = undefined;
		waiting?.settle(texts);
		this.idleTimer = setTimeout(() => this.close(), IDLE_STOP_MILLISECONDS);
		this.idleTimer.unref?.();
	}

	private drop(worker: TextReaderWorker | undefined): void {
		if (this.worker !== worker) return;
		this.worker = undefined;
		this.waiting?.settle(undefined);
		this.waiting = undefined;
	}
}
