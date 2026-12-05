import { describe, expect, it } from "bun:test";
import { ClipboardOwnership, clipboardUseOfChord, clipboardUseOfMenuPath } from "./clipboard-ownership.js";

function pasteboard(start = 10) {
	const board = { count: start, sleeps: 0 };
	const ownership = new ClipboardOwnership(
		() => board.count,
		async () => {
			board.sleeps += 1;
		},
	);
	return { board, ownership };
}

describe("#given menu paths and chords", () => {
	it("#when they copy, cut, paste or move Finder items #then each is classified by what it does to the clipboard", () => {
		expect(clipboardUseOfMenuPath(["Edit", "Copy"])).toBe("write");
		expect(clipboardUseOfMenuPath(["Edit", "Copy 2 Items"])).toBe("write");
		expect(clipboardUseOfMenuPath(["Edit", "Cut"])).toBe("write");
		expect(clipboardUseOfMenuPath(["Edit", "Paste and Match Style"])).toBe("paste");
		expect(clipboardUseOfMenuPath(["Edit", "Paste Items"])).toBe("paste");
		expect(clipboardUseOfMenuPath(["Edit", "Move Item Here"])).toBe("paste");
		expect(clipboardUseOfMenuPath(["Edit", "Move Items Here"])).toBe("paste");
		expect(clipboardUseOfMenuPath(["Edit", "⌥Paste Item"])).toBe("paste");
		expect(clipboardUseOfMenuPath(["File", "Copyright Notice"])).toBeUndefined();
		expect(clipboardUseOfMenuPath(["Edit", "Undo"])).toBeUndefined();
		expect(clipboardUseOfChord("c", ["cmd"])).toBe("write");
		expect(clipboardUseOfChord("X", ["command"])).toBe("write");
		expect(clipboardUseOfChord("v", ["cmd", "option"])).toBe("paste");
		expect(clipboardUseOfChord("v", ["ctrl"])).toBeUndefined();
		expect(clipboardUseOfChord("return", [])).toBeUndefined();
	});
});

describe("#given a session's clipboard ownership", () => {
	it("#when the session never copied #then a paste is allowed and reported as not written by it", async () => {
		const { ownership } = pasteboard();

		const pasted = await ownership.guard("paste", "Edit > Paste", async () => "sent");

		expect(pasted).toBe("sent");
		expect(ownership.wroteClipboard).toBe(false);
	});

	it("#when another process writes the clipboard between the session's copy and its paste #then the paste is refused and never runs", async () => {
		const { board, ownership } = pasteboard();
		await ownership.guard("write", "Edit > Copy", async () => {
			board.count += 1;
		});
		board.count += 1;
		let ran = false;

		await expect(
			ownership.guard("paste", "Edit > Move Item Here", async () => {
				ran = true;
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining(
				"Edit > Move Item Here refused: the clipboard was changed by another session or app since your copy; copy again",
			),
			delivery: "not_sent",
			retry: "safe",
		});
		expect(ran).toBe(false);
	});

	it("#when nothing wrote the clipboard since the session's copy #then the paste runs", async () => {
		const { board, ownership } = pasteboard();
		await ownership.guard("write", "Edit > Copy", async () => {
			board.count += 1;
		});

		await expect(ownership.guard("paste", "Edit > Paste", async () => "sent")).resolves.toBe("sent");
		expect(ownership.wroteClipboard).toBe(true);
	});

	it("#when the app writes the clipboard only after the copy command returns #then the count it produced is recorded", async () => {
		const board = { count: 10 };
		const ownership = new ClipboardOwnership(
			() => board.count,
			async () => {
				board.count = 11;
			},
		);

		await ownership.guard("write", "Cmd-C", async () => undefined);

		await expect(ownership.guard("paste", "Cmd-V", async () => "sent")).resolves.toBe("sent");
		expect(ownership.wroteClipboard).toBe(true);
	});

	it("#when a copy writes nothing #then the session still does not own the clipboard", async () => {
		const { board, ownership } = pasteboard();

		await ownership.guard("write", "Edit > Copy", async () => undefined);

		expect(board.sleeps).toBeGreaterThan(0);
		expect(ownership.wroteClipboard).toBe(false);
	});

	it("#when the session writes the clipboard directly #then that write is its own", () => {
		const { board, ownership } = pasteboard();

		ownership.noteWrite(() => {
			board.count += 1;
		});
		board.count += 1;

		expect(() => ownership.assertPaste("Edit > Paste")).toThrow("changed by another session or app");
	});
});
