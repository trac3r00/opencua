/** Desktop tools that only the full toolset registers: element actions, batching, and OS helpers. */
export const FULL_ONLY_TOOL_NAMES = [
	"click",
	"click_target",
	"perform_secondary_action",
	"set_value",
	"set_fields",
	"run_steps",
	"run_hands",
	"observe_apps",
	"run_parallel",
	"manage_workers",
	"run_worker",
	"select_text",
	"drag",
	"scroll",
	"type_text",
	"press_keys",
	"invoke_menu",
	"set_window_frame",
	"clipboard_read",
	"clipboard_write",
	"clipboard_clear",
	"surface",
	"record_window",
	"run_applescript",
] as const;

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

/** Every tool this server can register. */
export const TOOL_NAMES = [...LEAN_TOOL_NAMES, ...FULL_ONLY_TOOL_NAMES] as const;

/** Tools registered for one configuration: lean or full desktop. */
export function toolNamesFor(toolset: "full" | "lean"): readonly string[] {
	return [...LEAN_TOOL_NAMES, ...(toolset === "full" ? FULL_ONLY_TOOL_NAMES : [])];
}
