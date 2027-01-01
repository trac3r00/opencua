import "./env-compat.js";
export { parseImageDimensions } from "./platform/image-format.js";
export { layoutSpaces } from "./platform/spaces.js";
export { WindowsStopSwitch } from "./platform/windows/windows-stop.js";
export { WindowsSurfaces } from "./platform/windows/windows-surfaces.js";
export { WindowClaims, windowLeased } from "./platform/window-claims.js";
export {
	WINDOWS_CURSOR_OVERLAY_SCRIPT,
	WindowsCursorOverlay,
	cursorOverlayEnabled,
	type WindowsCursorMode,
	type WindowsCursorOverlayOptions,
} from "./platform/windows/windows-cursor-overlay.js";
export {
	PowerShellWindowsDriver,
	WINDOWS_WORKER_SCRIPT,
	buildWindowsWorkerArgs,
	canHoldThroughPress,
	type PowerShellWorkerOptions,
	type WindowsAppStateRaw,
	type WindowsDisplayInfo,
	type WindowsDriver,
	type WindowsHeldKey,
	type WindowsLaunch,
	WindowsValueReadbackError,
	type WindowsWindowInfo,
} from "./platform/windows/windows-driver.js";
export {
	WindowsHostComputer,
	WindowsPermissions,
	WindowsWindows,
	invokeWindowsMenu,
	openWindowsApplication,
	readWindowsClipboard,
	writeWindowsClipboard,
	type WindowsHostComputerOptions,
} from "./platform/windows/windows-host.js";
export {
	VK_BACK,
	VK_CONTROL,
	VK_DELETE,
	VK_DOWN,
	VK_END,
	VK_ESCAPE,
	VK_HOME,
	VK_LEFT,
	VK_LWIN,
	VK_MENU,
	VK_NEXT,
	VK_PRIOR,
	VK_RETURN,
	VK_RIGHT,
	VK_SHIFT,
	VK_SPACE,
	VK_TAB,
	VK_UP,
	parseWindowsKeyChord,
	resolveWindowsKey,
	resolveWindowsModifierVk,
	type WindowsChordSpec,
	type WindowsKeySpec,
} from "./platform/windows/windows-keycodes.js";
