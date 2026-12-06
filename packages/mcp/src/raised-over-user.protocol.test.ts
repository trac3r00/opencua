import { afterEach, describe, expect, it } from "bun:test";
import type {
	AppOpenLauncher,
	AppState,
	AppStateOptions,
	InvokeMenuResult,
	ScreenStack,
	StackedWindow,
	TopLevelWindow,
	UserPresence,
} from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

const TEXTEDIT = 1234;
const TERMINAL = 900;
const CODE = 950;
const NOTES = 71;
const LETTER = 72;

let closeHarness: (() => Promise<void>) | undefined;

function replyFields(result: unknown): Record<string, unknown> {
	const content =
		typeof result === "object" && result !== null && "content" in result && Array.isArray(result.content)
			? result.content
			: [];
	const fields: Record<string, unknown> = {};
	for (const item of content) {
		if (typeof item === "object" && item !== null && "text" in item && String(item.text).startsWith("{")) {
			Object.assign(fields, jsonPayload({ content: [item] }));
		}
	}
	return fields;
}

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

function shown(id: number, pid: number, app: string, title: string, bounds: StackedWindow["bounds"]): StackedWindow {
	return { id, ownerPid: pid, appPid: pid, ownerName: app, title, layer: 0, alpha: 1, bounds };
}

/** The person types in their terminal on the left, their editor is open beside it; TextEdit's notes lie behind. */
const terminal = shown(5, TERMINAL, "Terminal", "zsh", { x: 0, y: 0, width: 800, height: 900 });
const code = shown(6, CODE, "Code", "main.ts", { x: 800, y: 0, width: 800, height: 900 });
const notes = shown(NOTES, TEXTEDIT, "TextEdit", "notes.txt", { x: 900, y: 100, width: 300, height: 300 });
/** A document TextEdit opens: it overlaps the editor, not the terminal. */
const letter = shown(LETTER, TEXTEDIT, "TextEdit", "letter.txt", { x: 1000, y: 200, width: 400, height: 400 });

function screen(...frontToBack: StackedWindow[]): ScreenStack {
	return { frontPid: TERMINAL, windows: frontToBack };
}

const BEFORE = screen(terminal, code, notes);

/**
 * TextEdit (pid 1234) behind the person's terminal and editor. A menu command changes the screen to each read in
 * `afterCommand` in turn, the last one for good, as an app does that opens a document a moment after it answered.
 */
class TextEdit extends FakeGuardedComputer {
	before: ScreenStack | undefined = BEFORE;
	afterCommand: readonly (ScreenStack | undefined)[] = [BEFORE];
	stackReads = 0;
	private commanded = false;

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		this.commanded = true;
		this.stackReads = 0;
		return answer;
	}

	screenStack(): ScreenStack | undefined {
		if (!this.commanded) return this.before;
		const read = this.afterCommand[Math.min(this.stackReads, this.afterCommand.length - 1)];
		this.stackReads += 1;
		return read;
	}

	readonly probe = async (): Promise<readonly TopLevelWindow[]> =>
		[terminal, code, notes, letter].map(({ id, ownerPid, ownerName, title, bounds }) => ({
			id,
			ownerPid,
			ownerName,
			title,
			bounds,
		}));
}

const AT_THE_MAC: UserPresence = { present: true, reason: "input", idleSeconds: 2, thresholdSeconds: 60 };
const AWAY: UserPresence = { present: false, idleSeconds: 4192, thresholdSeconds: 60, away: "idle" };

/** Runs File > Close on TextEdit; with `presence`, on a server that can read whether the person is at the Mac. */
async function runCommand(computer: TextEdit, presence?: UserPresence): Promise<Record<string, unknown>> {
	const harness = await createHarness(
		computer,
		computer.probe,
		undefined,
		presence === undefined
			? undefined
			: { serverOptions: { spaces: { layout: () => [], show: async () => false, presence: () => presence } } },
	);
	closeHarness = harness.close;
	const token = await observe(harness);
	return replyFields(
		await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Close"] },
		}),
	);
}

const LETTER_OVER_CODE = [{ window_id: LETTER, title: "letter.txt", app: "TextEdit", over: ["Code"] }];

describe("#given a background app behind the person's windows #when an action leaves one of its windows over what they could see", () => {
	it("#when a document lands under the window they type in but over their editor beside it (wave 11) #then the reply names it and the app it covers", async () => {
		const computer = new TextEdit();
		computer.afterCommand = [screen(terminal, letter, code, notes)];

		expect((await runCommand(computer))["raised_over_user"]).toEqual(LETTER_OVER_CODE);
	});

	it("#when the window comes up over the window they type in #then the reply names it the same way", async () => {
		const computer = new TextEdit();
		const over = { ...letter, bounds: { x: 100, y: 100, width: 400, height: 400 } };
		computer.afterCommand = [screen(over, terminal, code, notes)];

		expect((await runCommand(computer))["raised_over_user"]).toEqual([
			{ window_id: LETTER, title: "letter.txt", app: "TextEdit", over: ["Terminal"] },
		]);
	});

	it("#when the document reaches the screen only after the first read (the panel has closed, the document is still opening) #then the reply waits for the windows to settle and names it", async () => {
		const computer = new TextEdit();
		const opened = screen(terminal, letter, code, notes);
		computer.afterCommand = [screen(terminal, code), opened, opened];

		expect((await runCommand(computer))["raised_over_user"]).toEqual(LETTER_OVER_CODE);
	});

	it("#when the WindowServer withholds the window's title #then the reply names it by the title its app gives", async () => {
		const computer = new TextEdit();
		computer.afterCommand = [screen(terminal, { ...letter, title: "" }, code, notes)];

		expect((await runCommand(computer))["raised_over_user"]).toEqual(LETTER_OVER_CODE);
	});
});

describe("#given a window an action left over what the person could see #when the reply names it #then it says whether they were at the Mac to be covered", () => {
	const overEditor = (): TextEdit => {
		const computer = new TextEdit();
		computer.afterCommand = [screen(terminal, letter, code, notes)];
		return computer;
	};

	it("#when they were at the Mac #then user_away is false: it came up in front of them", async () => {
		const reply = await runCommand(overEditor(), AT_THE_MAC);

		expect(reply).toMatchObject({ raised_over_user: LETTER_OVER_CODE, user_away: false });
	});

	it("#when they were away #then user_away is true: nobody was covered", async () => {
		const reply = await runCommand(overEditor(), AWAY);

		expect(reply).toMatchObject({ raised_over_user: LETTER_OVER_CODE, user_away: true });
	});

	it("#when nothing was raised #then the reply says nothing of where the person was", async () => {
		const reply = await runCommand(new TextEdit(), AT_THE_MAC);

		expect("raised_over_user" in reply).toBe(false);
		expect("user_away" in reply).toBe(false);
	});
});

/** TextEdit whose read after the command fails, while its document already lies over the person's editor. */
class UnreadableAfterCommand extends TextEdit {
	private pressed = false;

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		this.pressed = true;
		return answer;
	}

	override async getAppState(targetPid = TEXTEDIT, options?: AppStateOptions): Promise<AppState> {
		if (this.pressed) throw new Error("the app did not answer the read");
		return await super.getAppState(targetPid, options);
	}
}

describe("#given the read after the action fails", () => {
	it("#when a window was left over the person's editor #then the error reply still names it", async () => {
		const computer = new UnreadableAfterCommand();
		computer.afterCommand = [screen(terminal, letter, code, notes)];

		const reply = await runCommand(computer);

		expect(reply["observationStatus"]).toBe("error");
		expect(reply["raised_over_user"]).toEqual(LETTER_OVER_CODE);
	});
});

describe("#given a background action #when nothing of the app it drove newly hides a window of the person's #then the reply carries no raised_over_user", () => {
	it("#when nothing of the app moved #then the screen is read once after the action: no wait is spent", async () => {
		const computer = new TextEdit();

		expect("raised_over_user" in (await runCommand(computer))).toBe(false);
		expect(computer.stackReads).toBe(1);
	});

	it("#when the document opened behind the person's editor", async () => {
		const computer = new TextEdit();
		computer.afterCommand = [screen(terminal, code, letter, notes)];

		expect("raised_over_user" in (await runCommand(computer))).toBe(false);
	});

	it("#when the window already covered their editor before the action", async () => {
		const computer = new TextEdit();
		const covering = screen(terminal, letter, code, notes);
		computer.before = covering;
		computer.afterCommand = [covering];

		expect("raised_over_user" in (await runCommand(computer))).toBe(false);
	});

	it("#when the new cover is another app's window", async () => {
		const computer = new TextEdit();
		const todo = shown(40, 555, "Notes", "todo", letter.bounds);
		computer.afterCommand = [screen(terminal, todo, code, notes)];

		expect("raised_over_user" in (await runCommand(computer))).toBe(false);
	});

	it("#when the driven app is the person's own front app", async () => {
		const computer = new TextEdit();
		computer.before = { frontPid: TEXTEDIT, windows: [notes, terminal, code] };
		computer.afterCommand = [{ frontPid: TEXTEDIT, windows: [letter, notes, terminal, code] }];

		expect("raised_over_user" in (await runCommand(computer))).toBe(false);
	});

	it("#when the screen cannot be read", async () => {
		const computer = new TextEdit();
		computer.afterCommand = [undefined];

		expect("raised_over_user" in (await runCommand(computer))).toBe(false);
	});
});

describe("#given open_app opening a document in a running app in the background", () => {
	it("#when its window lands over the person's editor #then the answer names it in raised_over_user", async () => {
		const opens: string[] = [];
		const launcher: AppOpenLauncher = {
			background: true,
			async launch(target: string): Promise<void> {
				opens.push(target);
			},
		};
		const computer = new (class extends FakeGuardedComputer {
			screenStack(): ScreenStack | undefined {
				return opens.length === 0 ? BEFORE : screen(terminal, letter, code, notes);
			}
		})();
		const probe = async (): Promise<readonly TopLevelWindow[]> =>
			opens.length === 0
				? []
				: [{ id: LETTER, ownerPid: TEXTEDIT, ownerName: "TextEdit", title: "letter.txt", bounds: letter.bounds }];
		const harness = await createHarness(computer, probe, launcher);
		closeHarness = harness.close;

		const reply = jsonPayload(
			await harness.client.callTool({ name: "open_app", arguments: { name: "Finder", file: import.meta.path } }),
		);

		expect(reply).toMatchObject({ opened: true, window: { window_id: LETTER }, raised_over_user: LETTER_OVER_CODE });
	});
});
