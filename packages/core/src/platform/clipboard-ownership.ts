/**
 * Every agent on this Mac shares one system clipboard. A session that copies and later pastes must paste what it
 * copied, not what another agent copied in between (Finder's Move Item Here once took another agent's files that
 * way), so the clipboard's change count the session's own write produced is kept and compared before each paste.
 */
import { ToolFailure } from "../computer/tool-failure.js";

export type ClipboardUse = "write" | "paste";

const COMMAND_MODIFIERS: ReadonlySet<string> = new Set(["cmd", "command", "meta", "super"]);
/** Finder names the Option alternate of Paste Item(s) Move Item(s) Here; invoke_menu spells it "⌥Paste Item". */
const OPTION_ALTERNATE_MARK = "⌥";
/** An app writes the clipboard while it handles the copy, which a posted key reaches only after the call returns. */
const WRITE_POLLS = 10;
const WRITE_POLL_MILLISECONDS = 30;

export function clipboardUseOfMenuPath(path: readonly string[]): ClipboardUse | undefined {
	const item = path.at(-1)?.replace(OPTION_ALTERNATE_MARK, "").trim() ?? "";
	if (/^(Copy|Cut)\b/.test(item)) return "write";
	return /^(Paste|Move Items? Here)\b/.test(item) ? "paste" : undefined;
}

export function clipboardUseOfChord(key: string, modifiers: readonly string[]): ClipboardUse | undefined {
	if (!modifiers.some((modifier) => COMMAND_MODIFIERS.has(modifier.trim().toLowerCase()))) return undefined;
	switch (key.toLowerCase()) {
		case "c":
		case "x":
			return "write";
		case "v":
			return "paste";
		default:
			return undefined;
	}
}

export class ClipboardOwnership {
	private written: number | undefined;

	constructor(
		private readonly changeCount: () => number,
		private readonly sleep: (milliseconds: number) => Promise<void> = (milliseconds) =>
			new Promise((resolve) => setTimeout(resolve, milliseconds)),
	) {}

	get wroteClipboard(): boolean {
		return this.written !== undefined;
	}

	/** Throws, before anything is sent, when another process wrote the clipboard after this session's last write. */
	assertPaste(command: string): void {
		if (this.written !== undefined && this.changeCount() !== this.written) {
			throw new ToolFailure(
				`${command} refused: the clipboard was changed by another session or app since your copy; copy again. Nothing was sent.`,
				{
					code: "CLIPBOARD_CHANGED",
					delivery: "not_sent",
					retry: "safe",
					hint: "Nothing was sent. Copy again from your own source, then paste.",
				},
			);
		}
	}

	noteWrite<T>(write: () => T): T {
		const before = this.changeCount();
		const result = write();
		this.keepIfChanged(before, this.changeCount());
		return result;
	}

	/** Runs `run`, refusing a paste of another process's clipboard first and recording the count a copy produced after. */
	async guard<T>(use: ClipboardUse | undefined, command: string, run: () => Promise<T>): Promise<T> {
		if (use === "paste") this.assertPaste(command);
		if (use !== "write") return await run();
		const before = this.changeCount();
		const result = await run();
		let after = this.changeCount();
		for (let poll = 0; after === before && poll < WRITE_POLLS; poll += 1) {
			await this.sleep(WRITE_POLL_MILLISECONDS);
			after = this.changeCount();
		}
		this.keepIfChanged(before, after);
		return result;
	}

	/** A copy with nothing selected writes nothing: the clipboard then is still whoever wrote it before. */
	private keepIfChanged(before: number, after: number): void {
		if (after !== before) this.written = after;
	}
}
