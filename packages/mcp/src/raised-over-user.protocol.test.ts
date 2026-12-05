import { afterEach, describe, expect, it } from "bun:test";
import type { AppState, AppStateOptions, FrontWindowCovers, InvokeMenuResult, TopLevelWindow } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

const BOUNDS = { x: 300, y: 150, width: 1000, height: 800 };
const TEXTEDIT = 1234;
const BRAVE = 900;
const BRAVE_WINDOW = 5;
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

function braveInFront(covers: FrontWindowCovers["covers"] = []): FrontWindowCovers {
	return { frontPid: BRAVE, windowId: BRAVE_WINDOW, covers };
}

/**
 * TextEdit (pid 1234) with two documents behind the person's browser. A menu command changes what covers the
 * browser's front window to `afterCommand`, as closing one document does when the app orders its next window front.
 */
class TextEdit extends FakeGuardedComputer {
	covers: FrontWindowCovers | undefined = braveInFront();
	afterCommand: FrontWindowCovers | undefined = braveInFront();

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		this.covers = this.afterCommand;
		return answer;
	}

	frontWindowCovers(): FrontWindowCovers | undefined {
		return this.covers;
	}

	readonly probe = async (): Promise<readonly TopLevelWindow[]> => [
		{ id: BRAVE_WINDOW, ownerPid: BRAVE, ownerName: "Brave", title: "news", bounds: BOUNDS },
		{ id: 71, ownerPid: TEXTEDIT, ownerName: "TextEdit", title: "notes.txt", bounds: BOUNDS },
		{ id: LETTER, ownerPid: TEXTEDIT, ownerName: "TextEdit", title: "letter.txt", bounds: BOUNDS },
	];
}

async function closeDocument(computer: TextEdit): Promise<Record<string, unknown>> {
	const harness = await createHarness(computer, computer.probe);
	closeHarness = harness.close;
	const token = await observe(harness);
	return replyFields(
		await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Close"] },
		}),
	);
}

describe("#given a background app behind the person's browser #when an action leaves one of its windows in front of the browser's front window", () => {
	it("#when the window was not in front before the action #then the reply names it in raised_over_user", async () => {
		const computer = new TextEdit();
		computer.afterCommand = braveInFront([{ id: LETTER, pid: TEXTEDIT, app: "TextEdit", title: "letter.txt" }]);

		const reply = await closeDocument(computer);

		expect(reply["raised_over_user"]).toEqual([{ window_id: LETTER, title: "letter.txt", app: "TextEdit" }]);
	});

	it("#when the WindowServer withholds the window's title #then the reply names it by the title its app gives", async () => {
		const computer = new TextEdit();
		computer.afterCommand = braveInFront([{ id: LETTER, pid: TEXTEDIT, app: "TextEdit", title: "" }]);

		const reply = await closeDocument(computer);

		expect(reply["raised_over_user"]).toEqual([{ window_id: LETTER, title: "letter.txt", app: "TextEdit" }]);
	});
});

/**
 * TextEdit that the command brings to the front itself, as a file panel's Go to Folder does on Return in the background
 * (the person's browser is sent back only a moment later): read over the browser's front window, its letter covers it.
 */
class BroughtForward extends TextEdit {
	forward = false;
	failsReadAfterCommand = false;

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		this.forward = true;
		return answer;
	}

	override async getAppState(targetPid = TEXTEDIT, options?: AppStateOptions): Promise<AppState> {
		if (this.forward && this.failsReadAfterCommand) throw new Error("the app did not answer the read");
		return await super.getAppState(targetPid, options);
	}

	override frontWindowCovers(frontPid?: number): FrontWindowCovers | undefined {
		if (!this.forward) return braveInFront();
		return frontPid === BRAVE
			? braveInFront([{ id: LETTER, pid: TEXTEDIT, app: "TextEdit", title: "letter.txt" }])
			: { frontPid: TEXTEDIT, windowId: LETTER, covers: [] };
	}
}

describe("#given a background app behind the person's browser #when the action brings the app itself to the front", () => {
	it("#then the reply names its window now over the browser's front window in raised_over_user", async () => {
		const reply = await closeDocument(new BroughtForward());

		expect(reply["raised_over_user"]).toEqual([{ window_id: LETTER, title: "letter.txt", app: "TextEdit" }]);
	});

	it("#when the read after the action then fails #then the error reply still names the raised window", async () => {
		const computer = new BroughtForward();
		computer.failsReadAfterCommand = true;

		const reply = await closeDocument(computer);

		expect(reply["observationStatus"]).toBe("error");
		expect(reply["raised_over_user"]).toEqual([{ window_id: LETTER, title: "letter.txt", app: "TextEdit" }]);
	});
});

describe("#given a background action #when nothing of the app it drove newly covers the person's front window #then the reply carries no raised_over_user", () => {
	it("#when the window already covered it before the action", async () => {
		const computer = new TextEdit();
		const covering = braveInFront([{ id: LETTER, pid: TEXTEDIT, app: "TextEdit", title: "letter.txt" }]);
		computer.covers = covering;
		computer.afterCommand = covering;

		expect("raised_over_user" in (await closeDocument(computer))).toBe(false);
	});

	it("#when the new cover is another app's window", async () => {
		const computer = new TextEdit();
		computer.afterCommand = braveInFront([{ id: 40, pid: 555, app: "Notes", title: "todo" }]);

		expect("raised_over_user" in (await closeDocument(computer))).toBe(false);
	});

	it("#when the person brought another app to the front meanwhile", async () => {
		const computer = new TextEdit();
		computer.afterCommand = {
			frontPid: 555,
			windowId: 40,
			covers: [{ id: LETTER, pid: TEXTEDIT, app: "TextEdit", title: "letter.txt" }],
		};

		expect("raised_over_user" in (await closeDocument(computer))).toBe(false);
	});

	it("#when the driven app is the person's own front app", async () => {
		const computer = new TextEdit();
		const own = {
			frontPid: TEXTEDIT,
			windowId: 71,
			covers: [{ id: LETTER, pid: TEXTEDIT, app: "TextEdit", title: "letter.txt" }],
		};
		computer.covers = { ...own, covers: [] };
		computer.afterCommand = own;

		expect("raised_over_user" in (await closeDocument(computer))).toBe(false);
	});
});
