const APP_INSTRUCTIONS: ReadonlyMap<string, string> = new Map([
	[
		"com.apple.clock",
		[
			"Clock has World Clock, Alarm, Stopwatch, and Timer tabs in the toolbar.",
			"Before changing a timer or stopwatch, read its current state from the accessibility tree.",
			"Set timer hour/minute/second sliders by focusing each field and typing the value; never exceed 23:59:59.",
		].join("\n"),
	],
	[
		"notion.id",
		[
			"Notion documents are made of blocks. Press Return to edit a selected block.",
			"Insert one line at a time and press Return; format with Markdown syntax.",
			"Typing removes placeholder text, so never select and delete placeholders.",
		].join("\n"),
	],
	[
		"com.apple.screencontinuity",
		[
			"iPhone Mirroring displays the iPhone screen as pixels with no iOS accessibility tree on macOS (contentKind is 'image' when connected).",
			"Observe with profile 'visual' (or include_screenshot: true) and act by window coordinates (click x,y, drag, scroll) or keyboard input.",
			"Use macOS menu commands via press_menu for reliable iOS navigation: ['View', 'Home Screen'] (Cmd+1), ['View', 'App Switcher'] (Cmd+2), ['View', 'Spotlight'] (Cmd+3).",
			"Check mirroring.state before acting: for not_found, timed_out, or paused, press mirroring.retryButton when present; for in_use, needs_unlock, or needs_auth, call ask_user.",
		].join("\n"),
	],
	[
		"iphone mirroring",
		[
			"iPhone Mirroring displays the iPhone screen as pixels with no iOS accessibility tree on macOS (contentKind is 'image' when connected).",
			"Observe with profile 'visual' (or include_screenshot: true) and act by window coordinates (click x,y, drag, scroll) or keyboard input.",
			"Use macOS menu commands via press_menu for reliable iOS navigation: ['View', 'Home Screen'] (Cmd+1), ['View', 'App Switcher'] (Cmd+2), ['View', 'Spotlight'] (Cmd+3).",
			"Check mirroring.state before acting: for not_found, timed_out, or paused, press mirroring.retryButton when present; for in_use, needs_unlock, or needs_auth, call ask_user.",
		].join("\n"),
	],
]);

export function resolveAppInstructions(appName: string, bundleId: string): string | undefined {
	return APP_INSTRUCTIONS.get(bundleId.toLowerCase()) ?? APP_INSTRUCTIONS.get(appName.toLowerCase());
}
