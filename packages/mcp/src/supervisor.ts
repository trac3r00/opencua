import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { postNotification } from "./notify.js";

export const SUPERVISED_CHILD_FLAG = "--supervised-child";
const MAX_LINE_BYTES = 32 * 1024 * 1024;
/** Requested restarts wait at most this long for in-flight calls; override with OPENCUA_SUPERVISOR_DRAIN_MS. */
const DEFAULT_DRAIN_MS = 15_000;
/** Node schedules delays above the signed 32-bit limit after just one millisecond. */
const MAX_TIMER_MS = 2_147_483_647;
/** A restarted child that cannot answer its own tools/list must not hold the client queue forever. */
const DEFAULT_TOOLS_PROBE_MS = 5_000;
const EARLY_INITIALIZE_ID = "opencua-supervisor-early-initialize";
const EARLY_TOOLS_ID = "opencua-supervisor-early-tools";
const UNKNOWN_OUTCOME =
	"opencua restarted while this call ran; its outcome is unknown. Observe again before acting and never replay it.";

function drainMilliseconds(value: string | undefined): number {
	if (value === undefined || value.trim() === "") return DEFAULT_DRAIN_MS;
	if (!/^\d+$/.test(value.trim())) return DEFAULT_DRAIN_MS;
	const parsed = Number(value);
	return parsed <= MAX_TIMER_MS ? parsed : DEFAULT_DRAIN_MS;
}

export interface SupervisedChild {
	readonly stdin: Writable;
	readonly stdout: Readable;
	readonly kill: (signal?: NodeJS.Signals) => void;
	readonly onExit: (listener: () => void) => () => void;
}

export interface SupervisorOptions {
	readonly spawnChild: () => SupervisedChild;
	readonly input: Readable;
	readonly output: Writable;
	readonly log: (line: string) => void;
	readonly changes?: { readonly subscribe: (listener: (reason: string) => void) => () => void };
	readonly maxCrashes?: number;
	readonly crashWindowMs?: number;
	readonly now?: () => number;
	readonly notify?: typeof postNotification;
	readonly toolsProbeTimeoutMs?: number;
	readonly startCache?: StartCache;
}

/** The child's last answers to initialize and tools/list for one request shape. */
export interface StartAnswers {
	readonly initialize?: Record<string, unknown>;
	readonly tools?: Record<string, unknown>;
}

/**
 * Remembers the child's answers so a new session is answered while its child is still loading the tool modules (most
 * of a cold start). The key is the client's initialize params; the store adds the build and settings it serves.
 */
export interface StartCache {
	read(key: string): StartAnswers | undefined;
	write(key: string, answers: StartAnswers): void;
}

export interface SupervisorHandle {
	readonly done: Promise<number>;
	readonly requestRestart: (reason: string) => void;
}

/** Byte-bounded NDJSON framing. Oversized lines are discarded through their next newline. */
export class LineFramer {
	private decoder = new StringDecoder("utf8");
	private text = "";
	private bytes = 0;
	private rejected = false;

	constructor(
		private readonly line: (line: string) => void,
		private readonly reject: () => void,
		private readonly maxBytes = MAX_LINE_BYTES,
	) {
		// Decoder state belongs to this stream.
	}

	write(chunk: Buffer): void {
		let offset = 0;
		while (offset < chunk.length) {
			const newline = chunk.indexOf(10, offset);
			const end = newline < 0 ? chunk.length : newline;
			const part = chunk.subarray(offset, end);
			this.bytes += part.length;
			if (!this.rejected && this.bytes > this.maxBytes) {
				this.rejected = true;
				this.text = "";
				this.reject();
			}
			if (!this.rejected) this.text += this.decoder.write(part);
			if (newline >= 0) {
				if (!this.rejected) this.line(this.text + this.decoder.end());
				this.decoder = new StringDecoder("utf8");
				this.text = "";
				this.bytes = 0;
				this.rejected = false;
			}
			offset = newline < 0 ? chunk.length : newline + 1;
		}
	}

	end(): void {
		if (this.bytes > 0 && !this.rejected) this.line(this.text + this.decoder.end());
		this.text = "";
		this.bytes = 0;
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Id = string | number | null;
function hasId(value: Record<string, unknown>): value is Record<string, unknown> & { id: Id } {
	return "id" in value && (value["id"] === null || typeof value["id"] === "string" || typeof value["id"] === "number");
}

function toolsFingerprint(message: Record<string, unknown>): string | undefined {
	const result = message["result"];
	if ("error" in message || !record(result) || !Array.isArray(result["tools"])) return undefined;
	return JSON.stringify(result["tools"], (_key, value: unknown) => {
		if (!record(value)) return value;
		return Object.fromEntries(
			Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
		);
	});
}

export function startSupervisor(options: SupervisorOptions): SupervisorHandle {
	let finish: (code: number) => void = () => undefined;
	const done = new Promise<number>((resolveDone) => {
		finish = resolveDone;
	});
	let stopped = false;
	let child: SupervisedChild | undefined;
	let detach: () => void = () => undefined;
	let unsubscribe: () => void = () => undefined;
	let restarting = false;
	let pendingRestart: string | undefined;
	let restartReason: string | undefined;
	let drainTimer: ReturnType<typeof setTimeout> | undefined;
	let toolsProbeTimer: ReturnType<typeof setTimeout> | undefined;
	let initialization: Record<string, unknown> | undefined;
	let initialized = false;
	let rewritten = false;
	let internalId: string | undefined;
	let probingTools = false;
	let previousTools: string | undefined;
	let generation = 0;
	const inFlight = new Map<Id, Record<string, unknown>>();
	let queued: Record<string, unknown>[] = [];
	let crashes: number[] = [];
	const send = (message: unknown) => options.output.write(`${JSON.stringify(message)}\n`);
	let startKey: string | undefined;
	let startAnswers: StartAnswers = {};
	let earlyTools: Record<string, unknown> | undefined;
	const remember = (answers: StartAnswers) => {
		if (startKey === undefined || options.startCache === undefined) return;
		startAnswers = { ...startAnswers, ...answers };
		try {
			options.startCache.write(startKey, startAnswers);
		} catch (cause) {
			options.log(`opencua start cache: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	};
	const readStartCache = (key: string): StartAnswers | undefined => {
		try {
			return options.startCache?.read(key);
		} catch {
			return undefined;
		}
	};
	const withListChanged = (result: Record<string, unknown>): Record<string, unknown> => {
		const capabilities = record(result["capabilities"]) ? result["capabilities"] : {};
		const tools = record(capabilities["tools"]) ? capabilities["tools"] : {};
		return { ...result, capabilities: { ...capabilities, tools: { ...tools, listChanged: true } } };
	};
	const error = (id: Id, message: string, code = -32000) => {
		send({ jsonrpc: "2.0", id, error: { code, message } });
	};
	const failRequests = (reason: string, includeQueued = true) => {
		for (const id of inFlight.keys()) error(id, reason);
		inFlight.clear();
		if (!includeQueued) return;
		for (const message of queued) {
			if (hasId(message) && typeof message["method"] === "string") error(message.id, reason);
		}
		queued = [];
	};
	const clearDrainTimer = () => {
		if (drainTimer) clearTimeout(drainTimer);
		drainTimer = undefined;
	};
	const clearToolsProbeTimer = () => {
		if (toolsProbeTimer) clearTimeout(toolsProbeTimer);
		toolsProbeTimer = undefined;
	};
	const stop = (code: number) => {
		if (stopped) return;
		stopped = true;
		clearToolsProbeTimer();
		unsubscribe();
		detach();
		options.input.off("data", inputData);
		options.input.off("end", inputEnd);
		options.input.off("error", inputError);
		child?.stdin.end();
		child?.kill("SIGTERM");
		finish(code);
	};
	const forward = (message: Record<string, unknown>) => {
		if (hasId(message) && typeof message["method"] === "string") inFlight.set(message.id, message);
		child?.stdin.write(`${JSON.stringify(message)}\n`);
	};
	const restartIfIdle = () => {
		if (stopped || restarting || !pendingRestart) return;
		if (inFlight.size > 0) {
			if (!drainTimer) {
				drainTimer = setTimeout(() => {
					drainTimer = undefined;
					if (stopped || restarting || !pendingRestart || inFlight.size === 0) return;
					failRequests(UNKNOWN_OUTCOME, false);
					restartIfIdle();
				}, drainMilliseconds(process.env["OPENCUA_SUPERVISOR_DRAIN_MS"]));
			}
			return;
		}
		clearDrainTimer();
		options.log(`opencua restarting: ${pendingRestart}`);
		pendingRestart = undefined;
		// A cached tools answer belongs only to the child that received the early initialize.
		earlyTools = undefined;
		restarting = true;
		child?.kill("SIGTERM");
	};
	const receive = (line: string) => {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			options.log("opencua child emitted malformed JSON");
			return;
		}
		if (!record(message)) return;
		if (hasId(message) && message.id === EARLY_INITIALIZE_ID) {
			if ("error" in message || !record(message["result"])) {
				options.log("opencua child initialization failed after an early answer");
				failRequests("opencua initialization failed");
				stop(1);
				return;
			}
			remember({ initialize: message["result"] });
			return;
		}
		if (hasId(message) && message.id === EARLY_TOOLS_ID) {
			const fingerprint = toolsFingerprint(message);
			if (fingerprint !== undefined && record(message["result"])) {
				remember({ tools: message["result"] });
				if (fingerprint !== previousTools) send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
				previousTools = fingerprint;
			}
			return;
		}
		if (hasId(message) && typeof message["method"] !== "string") {
			if (internalId !== undefined && message.id === internalId) {
				clearDrainTimer();
				clearToolsProbeTimer();
				internalId = undefined;
				if (!probingTools) {
					if ("error" in message) {
						options.log("opencua child re-initialization failed");
						failRequests("opencua re-initialization failed");
						stop(1);
						return;
					}
					if (initialized) child?.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
					probingTools = true;
					internalId = `opencua-supervisor-tools-${generation}`;
					child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: internalId, method: "tools/list" })}\n`);
					toolsProbeTimer = setTimeout(() => {
						toolsProbeTimer = undefined;
						if (!probingTools) return;
						options.log("opencua tools/list probe timed out");
						probingTools = false;
						internalId = undefined;
						failRequests("opencua re-initialization timed out; observe again before acting");
						restarting = true;
						child?.kill("SIGTERM");
					}, options.toolsProbeTimeoutMs ?? DEFAULT_TOOLS_PROBE_MS);
					return;
				}
				probingTools = false;
				const fingerprint = toolsFingerprint(message);
				if (fingerprint === undefined || previousTools === undefined || fingerprint !== previousTools) {
					send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
				}
				previousTools = fingerprint;
				restarting = false;
				restartReason = undefined;
				const waiting = queued;
				queued = [];
				for (const request of waiting) forward(request);
				restartIfIdle();
				return;
			}
			const responseId = message.id;
			const request = inFlight.get(responseId);
			if (request?.["method"] === "tools/list") {
				const fingerprint = toolsFingerprint(message);
				if (fingerprint !== undefined) {
					previousTools = fingerprint;
					if (record(message["result"])) remember({ tools: message["result"] });
				}
			}
			if (!rewritten && request?.["method"] === "initialize" && record(message["result"])) {
				remember({ initialize: message["result"] });
				message = { ...message, result: withListChanged(message["result"]) };
				rewritten = true;
			}
			// Preserve response-before-restart ordering on the client stream.
			send(message);
			inFlight.delete(responseId);
			if (inFlight.size === 0) clearDrainTimer();
			restartIfIdle();
			return;
		}
		send(message);
	};
	const launch = () => {
		if (stopped) return;
		try {
			const current = options.spawnChild();
			child = current;
			const framer = new LineFramer(receive, () => options.log("opencua child line exceeded 32 MiB"));
			const data = (chunk: Buffer) => framer.write(chunk);
			const streamError = (cause: Error) => {
				options.log(`opencua child stream failed: ${cause.message}`);
				current.kill("SIGTERM");
			};
			current.stdout.on("data", data);
			current.stdout.on("error", streamError);
			current.stdin.on("error", streamError);
			const removeExit = current.onExit(() => {
				detach();
				child = undefined;
				earlyTools = undefined;
				clearDrainTimer();
				clearToolsProbeTimer();
				if (stopped) return;
				if (!restarting || internalId !== undefined) {
					const crashed = !restarting || internalId !== undefined;
					failRequests(UNKNOWN_OUTCOME, false);
					const now = (options.now ?? Date.now)();
					crashes = crashes.filter((time) => now - time <= (options.crashWindowMs ?? 60_000));
					crashes.push(now);
					if (crashes.length > (options.maxCrashes ?? 5)) {
						options.log("opencua crash loop: restart limit exceeded");
						failRequests("opencua crash loop: restart limit exceeded");
						stop(1);
						return;
					}
					if (crashed) {
						const reason = restartReason ?? pendingRestart ?? "unexpected child exit";
						(options.notify ?? postNotification)(
							"opencua",
							`Server restarted after a child crash (${reason}); observe again before acting.`,
						);
					}
				}
				restarting = true;
				internalId = undefined;
				pendingRestart = undefined;
				launch();
			});
			detach = () => {
				removeExit();
				current.stdout.off("data", data);
				current.stdout.off("error", streamError);
				current.stdin.off("error", streamError);
			};
			if (restarting) {
				if (initialization) {
					probingTools = false;
					internalId = `opencua-supervisor-init-${++generation}`;
					current.stdin.write(`${JSON.stringify({ ...initialization, id: internalId })}\n`);
				} else {
					restarting = false;
					send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
				}
			}
		} catch (cause) {
			options.log(`opencua spawn failed: ${cause instanceof Error ? cause.message : String(cause)}`);
			failRequests("opencua could not start");
			stop(1);
		}
	};
	const parseError = () => error(null, "Parse error", -32700);
	const inputFramer = new LineFramer((line) => {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			parseError();
			return;
		}
		if (!record(message)) {
			error(null, "Invalid Request", -32600);
			return;
		}
		if (message["method"] === "initialize" && hasId(message) && !rewritten && !restarting && child !== undefined) {
			initialization = message;
			startKey = JSON.stringify(message["params"] ?? null);
			const cached = readStartCache(startKey);
			if (cached?.initialize !== undefined) {
				startAnswers = cached;
				earlyTools = cached.tools;
				rewritten = true;
				send({ jsonrpc: "2.0", id: message.id, result: withListChanged(cached.initialize) });
				child.stdin.write(`${JSON.stringify({ ...message, id: EARLY_INITIALIZE_ID })}\n`);
				return;
			}
		}
		if (message["method"] === "initialize") initialization = message;
		if (message["method"] === "notifications/initialized") initialized = true;
		if (message["method"] === "tools/list" && hasId(message) && earlyTools !== undefined && child !== undefined) {
			const answer = { jsonrpc: "2.0", id: message.id, result: earlyTools };
			previousTools = toolsFingerprint(answer);
			earlyTools = undefined;
			send(answer);
			child.stdin.write(`${JSON.stringify({ ...message, id: EARLY_TOOLS_ID })}\n`);
			return;
		}
		// Heartbeats measure this connection, not a native call or child reload's event-loop availability.
		if (message["method"] === "ping" && hasId(message)) {
			send({ jsonrpc: "2.0", id: message.id, result: {} });
			return;
		}
		if (restarting) queued.push(message);
		else forward(message);
	}, parseError);
	const inputData = (chunk: Buffer) => inputFramer.write(chunk);
	const inputEnd = () => {
		inputFramer.end();
		stop(0);
	};
	const inputError = (cause: Error) => {
		options.log(`opencua input failed: ${cause.message}`);
		failRequests("opencua input failed");
		stop(1);
	};
	const requestRestart = (reason: string) => {
		if (stopped) return;
		if (reason === "permission-granted") {
			(options.notify ?? postNotification)("opencua", "Permissions granted; server reloading.");
		}
		if (restarting) return;
		pendingRestart ??= reason;
		restartReason ??= reason;
		restartIfIdle();
	};
	options.input.on("data", inputData);
	options.input.on("end", inputEnd);
	options.input.on("error", inputError);
	launch();
	if (!stopped) unsubscribe = options.changes?.subscribe(requestRestart) ?? unsubscribe;
	return { done, requestRestart };
}

/** How long a permission probe (server.js --doctor) may take before it is killed. */
const PERMISSION_PROBE_MS = 20_000;

/** Production resources live only for the changes subscription and are disposed on supervisor shutdown. */
export function nodeSupervisorOptions(
	scriptPath: string,
	argv: readonly string[],
	/** The server's non-prompting permission report flag; passed in so this module never loads the native core. */
	selfCheckFlag: string,
): SupervisorOptions {
	let probeAtStart: () => void = () => undefined;
	/**
	 * Settles once the running child has answered anything (it is handed initialize at once) or exited. The permission
	 * probe is a second server process; started beside a loading child it took the CPU the child's first answer needed.
	 */
	let childAnswered: Promise<void> = Promise.resolve();
	return {
		startCache: fileStartCache(scriptPath, argv),
		input: process.stdin,
		output: process.stdout,
		log: (line) => process.stderr.write(`${line}\n`),
		spawnChild: () => {
			const child = spawn(process.execPath, [scriptPath, SUPERVISED_CHILD_FLAG, ...argv], {
				env: { ...process.env, OPENCUA_SUPERVISED: "1" },
				stdio: ["pipe", "pipe", "inherit"],
			});
			childAnswered = new Promise((settle) => {
				child.stdout.once("data", () => settle());
				child.once("exit", () => settle());
				child.once("error", () => settle());
			});
			void childAnswered.then(() => probeAtStart());
			return {
				stdin: child.stdin,
				stdout: child.stdout,
				kill: (signal) => {
					child.kill(signal);
				},
				onExit: (listener) => {
					child.once("exit", listener);
					child.once("error", listener);
					return () => {
						child.off("exit", listener);
						child.off("error", listener);
					};
				},
			};
		},
		changes: {
			subscribe: (listener) => {
				let disposed = false;
				let debounce: ReturnType<typeof setTimeout> | undefined;
				let interval: ReturnType<typeof setTimeout> | undefined;
				let previous: Record<string, unknown> | undefined;
				let probing: ReturnType<typeof spawn> | undefined;
				let probeDeadline: ReturnType<typeof setTimeout> | undefined;
				const probe = () => {
					if (disposed || probing) return;
					if (interval) clearTimeout(interval);
					const processProbe = spawn(process.execPath, [scriptPath, selfCheckFlag], {
						env: { ...process.env, OPENCUA_SUPERVISED: "1" },
						stdio: ["ignore", "pipe", "ignore"],
					});
					probing = processProbe;
					// Its Automation read can block for good: a probe that has not answered by then is killed.
					const deadline = setTimeout(() => {
						process.stderr.write("opencua permission probe timed out\n");
						processProbe.kill("SIGTERM");
					}, PERMISSION_PROBE_MS);
					probeDeadline = deadline;
					let text = "";
					processProbe.stdout.on("data", (chunk: Buffer) => {
						text += chunk.toString("utf8");
					});
					processProbe.once("error", (cause) => {
						process.stderr.write(`opencua permission probe: ${cause.message}\n`);
					});
					processProbe.once("close", (code) => {
						clearTimeout(deadline);
						probing = undefined;
						if (disposed) return;
						if (code === 0) {
							try {
								const report: unknown = JSON.parse(text);
								if (record(report) && record(report["permissions"])) {
									const permissions = report["permissions"];
									const granted = Object.keys(permissions).some(
										(key) => previous?.[key] === false && permissions[key] === true,
									);
									previous = permissions;
									if (granted) {
										listener("permission-granted");
									}
								}
							} catch (cause) {
								process.stderr.write(`opencua permission probe: ${String(cause)}\n`);
							}
						}
						if (previous && Object.values(previous).includes(false)) interval = setTimeout(probe, 15_000);
					});
				};
				probeAtStart = probe;
				const directory = dirname(scriptPath);
				const directories = [directory, resolve(directory, "../../core/dist")].filter(existsSync);
				const watchers = directories.map((path) =>
					watch(path, (_event, filename) => {
						if (filename?.endsWith(".map")) return;
						if (debounce) clearTimeout(debounce);
						debounce = setTimeout(() => listener("build-changed"), 1_000);
					}),
				);
				// The first child starts before the subscription is installed.
				void childAnswered.then(probe);
				return () => {
					disposed = true;
					probeAtStart = () => undefined;
					if (debounce) clearTimeout(debounce);
					if (interval) clearTimeout(interval);
					for (const watcher of watchers) watcher.close();
					// A probe still running must not outlive the session.
					if (probeDeadline) clearTimeout(probeDeadline);
					probing?.kill("SIGTERM");
				};
			},
		},
	};
}

/**
 * The start cache on disk, one file per request shape, build and setting set, in the per-user temporary directory
 * (never beside the build, whose changes restart the child). Any rebuilt server file or changed OPENCUA_* setting
 * is a different file, so an answer is only replayed to the build that gave it.
 */
function fileStartCache(scriptPath: string, argv: readonly string[]): StartCache {
	const directory = dirname(scriptPath);
	const build = () =>
		[
			scriptPath,
			join(directory, "mcp-server.js"),
			join(directory, "mcp-server.bundle.js"),
			resolve(directory, "../../core/dist/index.js"),
		]
			.filter(existsSync)
			.map((path) => {
				const stat = statSync(path);
				return `${path}:${stat.mtimeMs}:${stat.size}`;
			});
	const settings = Object.entries(process.env)
		.filter(([name]) => name.startsWith("OPENCUA_") || name.startsWith("APPLE_CUA_"))
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	const pathFor = (key: string) =>
		join(
			tmpdir(),
			`opencua-start-${createHash("sha256")
				.update(JSON.stringify([key, build(), settings, argv, process.version]))
				.digest("hex")
				.slice(0, 32)}.json`,
		);
	return {
		read(key) {
			const path = pathFor(key);
			if (!existsSync(path)) return undefined;
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!record(parsed)) return undefined;
			const { initialize, tools } = parsed;
			return {
				...(record(initialize) ? { initialize } : {}),
				...(record(tools) ? { tools } : {}),
			};
		},
		write(key, answers) {
			const path = pathFor(key);
			const temporary = `${path}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify(answers), { mode: 0o600 });
			renameSync(temporary, path);
		},
	};
}
