import { ToolFailure } from "../computer/tool-failure.js";

/** AppKit's name (AXIdentifier) for a Save panel's name field ("Save As:"), the same in every language. */
export const SAVE_PANEL_NAME_FIELD = "saveAsNameTextField";

/** Text that names a folder or file by its path rather than a file name: it holds a slash or starts at the home folder. */
export function isPathLike(text: string): boolean {
	return text.includes("/") || text.startsWith("~");
}

/**
 * A path given to a Save panel's name field (by `tool`), refused with nothing sent: the field takes a file name, and
 * the panel saves a path written there as one file named with its slashes turned into colons, in the folder it shows.
 */
export function savePanelPathRefused(tool: string, value: string): ToolFailure {
	return new ToolFailure(
		`${tool} refused: the Save panel's name field takes a file name, and "${value}" is a path. The panel would save one file named with its slashes turned into colons, in the folder it shows now. Nothing was sent.`,
		{
			code: "SAVE_NAME_IS_PATH",
			delivery: "not_sent",
			retry: "never",
			hint: "Nothing was sent. Go to the folder first: press_keys / in the panel opens Go to Folder (the name field is emptied for it), set_value its path field to the folder, then perform_secondary_action AXConfirm on that field or press_keys Return (the panel's Where: popup then names the folder). Then set_value the name field to just the file name.",
			evidence: { value },
		},
	);
}
