import { InputInterrupted, currentInputScope } from "@opencua/core";
import type { RunStepDriver } from "./guarded-session.js";

const INPUTLESS_STEP_TYPES: ReadonlySet<string> = new Set(["wait_for"]);

/**
 * One line per app for the input of callers that drive different windows of it at once. Background keystrokes reach the
 * app's key window, not a chosen one, and a press in another window can make that window key, so input to one app never
 * overlaps; the checks before it, the cursor's travel and the read after it do.
 */
export class AppInputLane<TApp extends string | number> {
	private readonly tails = new Map<TApp, Promise<void>>();

	/** Run `work` once the input queued for `app` before it has gone out, and hold back what is queued after it. */
	exclusive<T>(app: TApp, work: () => Promise<T>): Promise<T> {
		const turn = (this.tails.get(app) ?? Promise.resolve()).then(work);
		const tail = turn.then(
			() => undefined,
			() => undefined,
		);
		this.tails.set(app, tail);
		void tail.then(() => {
			if (this.tails.get(app) === tail) this.tails.delete(app);
		});
		return turn;
	}

	/**
	 * `driver` with each step that sends input waiting its turn on `app`. The stop and cancel checks before the step ran
	 * before that wait, so its input scope is asked again once the turn comes, before the step does anything.
	 */
	driver(driver: RunStepDriver, app: TApp): RunStepDriver {
		return {
			...driver,
			dispatch: (step, targetPid, observation, actions, options) => {
				const send = () => driver.dispatch(step, targetPid, observation, actions, options);
				if (INPUTLESS_STEP_TYPES.has(step.type)) return send();
				return this.exclusive(app, async () => {
					const stopped = currentInputScope()?.interruption?.();
					if (stopped !== undefined) throw new InputInterrupted(stopped);
					return await send();
				});
			},
		};
	}
}
