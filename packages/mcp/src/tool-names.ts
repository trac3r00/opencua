/** The small observe / script / verify surface registered by `OPENCUA_TOOLSET=lean`. */
export const LEAN_TOOL_NAMES = [
	"list_apps",
	"open_app",
	"list_windows",
	"get_app_state",
	"find_elements",
	"run_script",
	"get_capabilities",
	"get_tool_usage",
	"verify_state",
	"ask_user",
	"analyze_screen",
] as const;

/**
 * What `standard`, the default, adds to the lean surface: the element actions and the batch one agent drives an app
 * with. Every tool a recorded benchmark run called is in lean or here.
 */
export const APP_MUTATION_TOOL_NAMES = [
	"click",
	"click_target",
	"perform_secondary_action",
	"set_value",
	"set_fields",
	"run_steps",
	"run_goals",
	"select_text",
	"drag",
	"scroll",
	"pinch",
	"type_text",
	"press_keys",
	"invoke_menu",
] as const;

export const STANDARD_ONLY_TOOL_NAMES = APP_MUTATION_TOOL_NAMES;

/**
 * Tools only `full` registers: two-handed and parallel batches, workers, and OS helpers. A model carries the tool
 * list on every turn, and these were a third of it for tools a single agent on one app does not call.
 */
export const FULL_ONLY_TOOL_NAMES = [
	"run_hands",
	"observe_apps",
	"run_parallel",
	"manage_workers",
	"run_worker",
	"set_window_frame",
	"list_displays",
	"clipboard_read",
	"clipboard_write",
	"clipboard_clear",
	"surface",
	"virtual_space",
	"record_window",
	"run_applescript",
	"phone",
	"enter_saved_password",
] as const;

/** Every tool this server can register. */
export const TOOL_NAMES = [...LEAN_TOOL_NAMES, ...STANDARD_ONLY_TOOL_NAMES, ...FULL_ONLY_TOOL_NAMES] as const;

/** Tools registered for one configuration; a value that names no profile gets the lean list. */
export function toolNamesFor(toolset: "full" | "standard" | "lean"): readonly string[] {
	const beyondLean = toolset === "full" || toolset === "standard";
	return [
		...LEAN_TOOL_NAMES,
		...(beyondLean ? STANDARD_ONLY_TOOL_NAMES : []),
		...(toolset === "full" ? FULL_ONLY_TOOL_NAMES : []),
	];
}
