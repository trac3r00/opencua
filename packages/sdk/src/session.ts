import type {
	AXTreeElement,
	AppStateOptions,
	ComputerInterface,
	ElementQuery,
	InvokeMenuOptions,
	InvokeMenuResult,
	KeyOptions,
	KeySequenceEntry,
	KeySequenceOptions,
	Point,
	ScrollOptions,
	SelectTextOptions,
} from "@opencua/core";
import {
	AX_PRESS_ACTION,
	InputInterrupted,
	ToolFailure,
	clickPoint,
	currentInputScope,
	describeQuery,
	parseKeyChord,
	pressElement,
	pressKeySequence,
	resolveScreenPoint,
	runInInputScope,
	setElementValue,
	withCursorIdentity,
	withTargetedApp,
} from "@opencua/core/light";
import { SdkError } from "./errors.js";
import { Observation } from "./observation.js";
import type {
	ActionTarget,
	AppSessionOptions,
	BatchOptions,
	BatchResult,
	ClickOptions,
	DragActionOptions,
	Step,
	StepExpectation,
	StepResult,
	TypeOptions,
	WaitForOptions,
} from "./types.js";

function isStaleOrFatalClickError(error: unknown): boolean {
	if (error instanceof ToolFailure || error instanceof SdkError || error instanceof InputInterrupted) {
		return true;
	}
	if (error instanceof Error) {
		const msg = error.message.toLowerCase();
		if (
			msg.includes("stale") ||
			msg.includes("observation") ||
			msg.includes("no longer") ||
			msg.includes("not found") ||
			msg.includes("identity") ||
			msg.includes("stopped")
		) {
			return true;
		}
	}
	return false;
}

function isPoint(target: ActionTarget): target is Point {
	return (
		typeof target === "object" &&
		target !== null &&
		"x" in target &&
		"y" in target &&
		typeof target.x === "number" &&
		typeof target.y === "number"
	);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(new SdkError("Wait aborted", { code: "ABORTED", cause: signal.reason }));
	}
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new SdkError("Wait aborted", { code: "ABORTED", cause: signal?.reason }));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export interface AppSessionDeps {
	readonly computer: ComputerInterface;
	readonly pid: number;
	readonly appName: string;
	readonly assertNotStopped: () => void;
	readonly invokeMenu: (
		pid: number,
		path: readonly string[],
		options?: InvokeMenuOptions,
	) => Promise<InvokeMenuResult>;
	readonly defaultObserveOptions?: AppStateOptions;
	readonly options?: AppSessionOptions;
}

export class AppSession {
	readonly pid: number;
	readonly appName: string;
	readonly windowId: number | undefined;
	readonly cursorLabel: string | undefined;

	private readonly computer: ComputerInterface;
	private readonly assertNotStopped: () => void;
	private readonly invokeMenuFn: AppSessionDeps["invokeMenu"];
	private readonly defaultObserveOptions: AppStateOptions | undefined;
	private latestObservation: Observation | undefined;

	constructor(deps: AppSessionDeps) {
		this.computer = deps.computer;
		this.pid = deps.pid;
		this.appName = deps.appName;
		this.windowId = deps.options?.windowId;
		this.cursorLabel = deps.options?.cursorLabel;
		this.assertNotStopped = deps.assertNotStopped;
		this.invokeMenuFn = deps.invokeMenu;
		this.defaultObserveOptions = {
			...deps.defaultObserveOptions,
			...deps.options?.observeOptions,
		};
	}

	get state(): Observation | undefined {
		return this.latestObservation;
	}

	async observe(options?: AppStateOptions): Promise<Observation> {
		const merged: AppStateOptions = {
			...this.defaultObserveOptions,
			...options,
			...(this.windowId !== undefined && options?.windowId === undefined ? { windowId: this.windowId } : {}),
		};
		const appState = await this.computer.getAppState(this.pid, merged);
		const observation = new Observation(appState);
		this.latestObservation = observation;
		return observation;
	}

	async click(target: ActionTarget, options?: ClickOptions): Promise<Observation | undefined> {
		this.assertNotStopped();
		const button = options?.button ?? "left";
		const clickCount = options?.clickCount ?? 1;
		const modifiers = options?.modifiers;
		const isPlainLeftClick = button === "left" && clickCount === 1 && !modifiers?.length;
		const preferAx = options?.preferAccessibility ?? isPlainLeftClick;

		await this.runScoped(async () => {
			if (isPoint(target)) {
				const screenPoint = await resolveScreenPoint(this.computer, this.pid, target);
				await clickPoint(this.computer, screenPoint, button, clickCount, modifiers);
				return;
			}
			const { observation, element } = await this.resolveElement(target);
			this.assertCurrent(observation);

			if (preferAx && element.actions.includes(AX_PRESS_ACTION)) {
				try {
					await pressElement(this.computer, this.pid, element.id);
					return;
				} catch (error) {
					if (isStaleOrFatalClickError(error)) {
						throw error;
					}
				}
			}

			const center = observation.centerOf(element);
			if (center === undefined) {
				if (isPlainLeftClick && element.actions.includes(AX_PRESS_ACTION)) {
					await pressElement(this.computer, this.pid, element.id);
					return;
				}
				throw new SdkError(
					`Element ${element.id} has no clickable frame for ${button} click (count=${clickCount})`,
					{
						code: "INVALID_TARGET",
					},
				);
			}
			const screenPoint = await resolveScreenPoint(this.computer, this.pid, center);
			await clickPoint(this.computer, screenPoint, button, clickCount, modifiers);
		});

		return options?.observeAfter ? await this.observe() : undefined;
	}

	async doubleClick(
		target: ActionTarget,
		options?: Omit<ClickOptions, "clickCount" | "button">,
	): Promise<Observation | undefined> {
		return await this.click(target, {
			...options,
			button: "left",
			clickCount: 2,
			preferAccessibility: false,
		});
	}

	async rightClick(target: ActionTarget, options?: Omit<ClickOptions, "button">): Promise<Observation | undefined> {
		return await this.click(target, {
			...options,
			button: "right",
			preferAccessibility: false,
		});
	}

	async type(text: string, options?: TypeOptions): Promise<void> {
		this.assertNotStopped();
		if (options?.target !== undefined) {
			await this.click(options.target, { preferAccessibility: false });
		}
		await this.runScoped(async () => {
			const preferFocused = options?.preferFocused ?? true;
			if (preferFocused) {
				const ok = await this.computer.typeIntoFocused(
					this.pid,
					text,
					options?.settleWrite === undefined ? undefined : { settleWrite: options.settleWrite },
				);
				if (ok) {
					return;
				}
			}
			await this.computer.type(text);
		});
	}

	async setValue(target: number | ElementQuery, value: string): Promise<{ readonly typed: boolean }> {
		this.assertNotStopped();
		const { observation, element } = await this.resolveElement(target);
		this.assertCurrent(observation);
		return await this.runScoped(async () => await setElementValue(this.computer, this.pid, element.id, value));
	}

	async press(chord: string, options?: KeyOptions): Promise<void> {
		this.assertNotStopped();
		const parsed = parseKeyChord(chord);
		const modifiers = options?.modifiers ? [...parsed.modifiers, ...options.modifiers] : parsed.modifiers;
		await this.runScoped(async () => {
			await this.computer.key(parsed.key, {
				...(modifiers.length > 0 ? { modifiers } : {}),
				...(options?.holdMilliseconds === undefined ? {} : { holdMilliseconds: options.holdMilliseconds }),
			});
		});
	}

	async pressSequence(entries: ReadonlyArray<KeySequenceEntry>, options?: KeySequenceOptions): Promise<void> {
		this.assertNotStopped();
		await this.runScoped(async () => {
			await pressKeySequence(this.computer, entries, options);
		});
	}

	async scroll(options: ScrollOptions): Promise<void> {
		this.assertNotStopped();
		await this.runScoped(async () => {
			const position =
				options.position === undefined
					? undefined
					: await resolveScreenPoint(this.computer, this.pid, options.position);
			await this.computer.scroll({
				...options,
				...(position === undefined ? {} : { position }),
			});
		});
	}

	async drag(from: ActionTarget, to: ActionTarget, options?: DragActionOptions): Promise<void> {
		this.assertNotStopped();
		const fromPoint = await this.resolvePoint(from);
		const toPoint = await this.resolvePoint(to);
		let waypoints: Point[] | undefined;
		if (options?.waypoints !== undefined) {
			waypoints = [];
			for (const wp of options.waypoints) {
				waypoints.push(await resolveScreenPoint(this.computer, this.pid, wp));
			}
		}
		await this.runScoped(async () => {
			await this.computer.drag({
				from: fromPoint,
				to: toPoint,
				...(options?.duration === undefined ? {} : { duration: options.duration }),
				...(waypoints === undefined ? {} : { waypoints }),
				...(options?.button === undefined ? {} : { button: options.button }),
				...(options?.modifiers === undefined ? {} : { modifiers: options.modifiers }),
			});
		});
	}

	async selectText(
		target: number | ElementQuery,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean } | undefined> {
		this.assertNotStopped();
		const { observation, element } = await this.resolveElement(target);
		this.assertCurrent(observation);
		return await this.runScoped(async () => await this.computer.selectText(this.pid, element.id, options));
	}

	async menu(path: readonly string[], options?: InvokeMenuOptions): Promise<InvokeMenuResult> {
		this.assertNotStopped();
		if (path.length === 0) {
			throw new SdkError("Menu path must contain at least one item", { code: "INVALID_TARGET" });
		}
		return await this.runScoped(async () => await this.invokeMenuFn(this.pid, path, options));
	}

	async waitFor(
		query: ElementQuery,
		options?: WaitForOptions,
	): Promise<{ readonly element: AXTreeElement; readonly observation: Observation }> {
		const timeoutMs = options?.timeoutMs ?? 5000;
		const intervalMs = Math.max(1, options?.intervalMs ?? 100);
		const signal = options?.signal;
		const deadline = Date.now() + Math.max(0, timeoutMs);

		let attempt = 0;
		while (true) {
			if (signal?.aborted) {
				throw new SdkError("Wait aborted", { code: "ABORTED", cause: signal.reason });
			}
			const observation = await this.observe(options?.observeOptions);
			const match = observation.find(query);
			if (
				match !== undefined &&
				(options?.predicate === undefined || options.predicate(match.element, observation))
			) {
				return { element: match.element, observation };
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new SdkError(`Timed out after ${timeoutMs}ms waiting for ${describeQuery(query) || "element"}`, {
					code: "WAIT_TIMEOUT",
					detail: `attempts=${attempt + 1}`,
				});
			}
			attempt += 1;
			await sleep(Math.min(intervalMs, remaining), signal);
		}
	}

	async run(steps: readonly Step[], options?: BatchOptions): Promise<BatchResult> {
		const stopOnError = options?.stopOnError ?? true;
		const observeForExpect = options?.observeForExpect ?? true;
		const startedAt = performance.now();
		const results: StepResult[] = [];
		let allOk = true;

		for (let index = 0; index < steps.length; index += 1) {
			const step = steps[index];
			if (step === undefined) {
				continue;
			}
			const stepStarted = performance.now();
			try {
				await this.executeStep(step);
				if (step.expect !== undefined) {
					await this.verifyExpectation(step.expect, observeForExpect);
				}
				results.push({
					index,
					kind: step.kind,
					ok: true,
					durationMs: +(performance.now() - stepStarted).toFixed(3),
				});
			} catch (error) {
				allOk = false;
				const message = error instanceof Error ? error.message : String(error);
				results.push({
					index,
					kind: step.kind,
					ok: false,
					durationMs: +(performance.now() - stepStarted).toFixed(3),
					error: message,
				});
				if (stopOnError) {
					break;
				}
			}
		}

		return {
			ok: allOk,
			totalDurationMs: +(performance.now() - startedAt).toFixed(3),
			steps: results,
			lastObservation: this.latestObservation,
		};
	}

	private async executeStep(step: Step): Promise<void> {
		switch (step.kind) {
			case "observe":
				await this.observe(step.options);
				return;
			case "click":
				await this.click(step.target, step.options);
				return;
			case "doubleClick":
				await this.doubleClick(step.target, step.options);
				return;
			case "rightClick":
				await this.rightClick(step.target, step.options);
				return;
			case "type":
				await this.type(step.text, step.options);
				return;
			case "setValue":
				await this.setValue(step.target, step.value);
				return;
			case "press":
				await this.press(step.chord, step.options);
				return;
			case "pressSequence":
				await this.pressSequence(step.entries, step.options);
				return;
			case "scroll":
				await this.scroll(step.options);
				return;
			case "drag":
				await this.drag(step.from, step.to, step.options);
				return;
			case "waitFor":
				await this.waitFor(step.query, step.options);
				return;
			case "selectText":
				await this.selectText(step.target, step.options);
				return;
			case "menu":
				await this.menu(step.path, step.options);
				return;
		}
	}

	private async verifyExpectation(expectation: StepExpectation, observeForExpect: boolean): Promise<void> {
		const observation =
			observeForExpect || this.latestObservation === undefined ? await this.observe() : this.latestObservation;
		if ("exists" in expectation) {
			if (observation.find(expectation.exists) === undefined) {
				throw new SdkError(`Expected element not found: ${describeQuery(expectation.exists)}`, {
					code: "EXPECTATION_FAILED",
				});
			}
			return;
		}
		if ("absent" in expectation) {
			if (observation.find(expectation.absent) !== undefined) {
				throw new SdkError(`Expected element to be absent: ${describeQuery(expectation.absent)}`, {
					code: "EXPECTATION_FAILED",
				});
			}
			return;
		}
		if (!expectation.predicate(observation)) {
			throw new SdkError(`Expectation failed: ${expectation.description ?? "predicate returned false"}`, {
				code: "EXPECTATION_FAILED",
			});
		}
	}

	private async resolveElement(
		target: number | ElementQuery,
	): Promise<{ readonly observation: Observation; readonly element: AXTreeElement }> {
		if (typeof target === "number") {
			if (!Number.isSafeInteger(target) || target < 0) {
				throw new SdkError(`Invalid element ID: ${String(target)}`, { code: "INVALID_TARGET" });
			}
			const observation = this.latestObservation;
			if (observation === undefined) {
				throw new SdkError(`Cannot act on element ID ${target} before calling observe()`, {
					code: "OBSERVATION_REQUIRED",
				});
			}
			const element = observation.byId(target);
			if (element === undefined) {
				throw new SdkError(`Element ID ${target} not found in latest observation`, {
					code: "ELEMENT_NOT_FOUND",
				});
			}
			return { observation, element };
		}

		const observation = this.latestObservation ?? (await this.observe());
		const match = observation.find(target);
		if (match === undefined) {
			const near = observation
				.nearMisses(target, 3)
				.map((el) => `${el.role}(${el.label ?? el.value ?? `#${el.id}`})`)
				.join(", ");
			throw new SdkError(
				near.length > 0
					? `No element matched ${describeQuery(target) || "query"}; near misses: ${near}`
					: `No element matched ${describeQuery(target) || "query"}`,
				{ code: "ELEMENT_NOT_FOUND" },
			);
		}
		return { observation, element: match.element };
	}

	private async resolvePoint(target: ActionTarget): Promise<Point> {
		if (isPoint(target)) {
			return await resolveScreenPoint(this.computer, this.pid, target);
		}
		const { observation, element } = await this.resolveElement(target);
		this.assertCurrent(observation);
		const center = observation.centerOf(element);
		if (center === undefined) {
			throw new SdkError(`Element ${element.id} has zero-size frame`, { code: "INVALID_TARGET" });
		}
		return await resolveScreenPoint(this.computer, this.pid, center);
	}

	private assertCurrent(observation: Observation): void {
		if (observation.observationKey !== undefined) {
			this.computer.assertObservationCurrent(this.pid, observation.observationKey);
		}
	}

	private async runScoped<TValue>(fn: () => Promise<TValue>): Promise<TValue> {
		const scoped = () => {
			if (this.windowId !== undefined) {
				const outer = currentInputScope();
				return runInInputScope(
					{
						target: { pid: this.pid, windowId: this.windowId },
						...(outer?.interruption === undefined ? {} : { interruption: outer.interruption }),
					},
					fn,
				);
			}
			return withTargetedApp(this.computer, this.pid, fn);
		};
		if (this.cursorLabel === undefined) {
			return await scoped();
		}
		return await withCursorIdentity(this.cursorLabel, scoped);
	}
}
