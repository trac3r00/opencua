import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { OcrTextObservation } from "./macos-ffi/vision.js";

const WORKER_PATH = fileURLToPath(new URL("./text-reader-worker.js", import.meta.url));
const IDLE_STOP_MILLISECONDS = 60_000;
/** An image not read by then never will be: its process is ended, and the next image starts another. */
const HUNG_STOP_MILLISECONDS = 300_000;

export interface TextReaderWorker {
	send(message: unknown, onFailure: () => void): void;
	on(event: "message", listener: (message: unknown) => void): void;
	on(event: "error" | "exit", listener: () => void): void;
	kill(): void;
}

function startProcess(): TextReaderWorker {
	const child = fork(WORKER_PATH, [], { serialization: "advanced", execArgv: [], stdio: "ignore" });
	child.unref();
	child.channel?.unref();
	return {
		send: (message, onFailure) =>
			void child.send(message as object, (error) => {
				if (error !== null) onFailure();
			}),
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
	private waiting:
		| {
				readonly id: number;
				readonly answer: Promise<TextReaderReply["texts"]>;
				isOverdue: boolean;
				settle(texts: TextReaderReply["texts"]): void;
		  }
		| undefined;
	private nextId = 1;
	private isClosed = false;
	private stopTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly spawn: () => TextReaderWorker = startProcess) {}

	/**
	 * The texts, or undefined when they are not there within the budget. An image waits its turn within its own budget,
	 * but not behind one that is overdue: recognition hangs then.
	 */
	async read(image: Buffer, budgetMs: number): Promise<TextReaderReply["texts"]> {
		let isLate = false;
		let budget: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<undefined>((resolve) => {
			budget = setTimeout(() => {
				isLate = true;
				resolve(undefined);
			}, budgetMs);
		});
		try {
			while (this.waiting !== undefined && !isLate) {
				if (this.waiting.isOverdue) return undefined;
				await Promise.race([this.waiting.answer, late]);
			}
			if (isLate || this.isClosed) return undefined;
			const answer = this.send(image);
			const sent = this.waiting;
			const texts = await Promise.race([answer, late]);
			if (isLate && sent !== undefined) sent.isOverdue = true;
			return texts;
		} finally {
			clearTimeout(budget);
		}
	}

	private send(image: Buffer): Promise<TextReaderReply["texts"]> {
		this.stopAfter(HUNG_STOP_MILLISECONDS);
		const id = this.nextId++;
		let settle: (texts: TextReaderReply["texts"]) => void = () => undefined;
		const answer = new Promise<TextReaderReply["texts"]>((resolve) => {
			settle = resolve;
		});
		this.waiting = { id, answer, settle, isOverdue: false };
		try {
			const worker = this.worker ?? this.start();
			this.worker = worker;
			worker.send({ id, image: new Uint8Array(image) }, () => this.end(worker));
		} catch {
			this.stop();
		}
		return answer;
	}

	/** Ends the process for good. An image still waiting its turn gets no answer. */
	close(): void {
		this.isClosed = true;
		this.stop();
	}

	/** Ends the process; the next image starts another. */
	private stop(): void {
		clearTimeout(this.stopTimer);
		this.end(this.worker);
	}

	private end(worker: TextReaderWorker | undefined): void {
		worker?.kill();
		this.drop(worker);
	}

	private stopAfter(milliseconds: number): void {
		clearTimeout(this.stopTimer);
		this.stopTimer = setTimeout(() => this.stop(), milliseconds);
		this.stopTimer.unref?.();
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
		this.stopAfter(IDLE_STOP_MILLISECONDS);
	}

	private drop(worker: TextReaderWorker | undefined): void {
		if (this.worker !== worker) return;
		this.worker = undefined;
		this.waiting?.settle(undefined);
		this.waiting = undefined;
	}
}
