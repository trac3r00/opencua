/** Apple hosts Phone/FaceTime call banners outside the regular application process. */
const CALL_HOST_PATHS = new Map([
	["com.apple.notificationcenterui", "/System/Library/CoreServices/NotificationCenter.app"],
	[
		"com.apple.FaceTime.FaceTimeNotificationExtension",
		"/System/Library/ExtensionKit/Extensions/FaceTimeNotificationExtension.appex",
	],
	[
		"com.apple.facetime.NotificationViewBridgeService",
		"/System/Library/PrivateFrameworks/FaceTimeNotificationViewBridge.framework/Versions/A/XPCServices/FaceTimeNotificationViewBridgeService.xpc",
	],
	[
		"com.apple.facetime.NotificationService",
		"/System/Library/PrivateFrameworks/FaceTimeNotification.framework/Versions/A/XPCServices/FaceTimeNotificationService.xpc",
	],
]);

const SYSTEM_UI_DISCOVERY = new Map([["com.apple.controlcenter", "/System/Library/CoreServices/ControlCenter.app"]]);

const PASSWORD_PROMPT_HOST = "com.apple.SecurityAgent";

/**
 * The processes macOS shows its permission requests and alerts in: Local Network, Microphone, Automation and plain
 * alerts (UserNotificationCenter), Accessibility and Screen Recording (universalAccessAuthWarn), Location
 * (CoreLocationAgent), the combined request of a managed app (AuthorizationPromptService, macOS 27), "downloaded
 * from the internet" (CoreServicesUIAgent) and password windows (SecurityAgent), which an agent may read and cancel but
 * never type into (see isPasswordPromptHost). Touch ID sheets (coreautha) are not here: they are the person's approval.
 */
const SYSTEM_PROMPT_HOSTS: ReadonlySet<string> = new Set([
	"com.apple.UserNotificationCenter",
	"com.apple.accessibility.universalAccessAuthWarn",
	"com.apple.CoreLocationAgent",
	"com.apple.tcc.AuthorizationPromptService",
	"com.apple.coreservices.uiagent",
	PASSWORD_PROMPT_HOST,
]);

export function isPasswordPromptHost(bundleId: string | undefined): boolean {
	return bundleId === PASSWORD_PROMPT_HOST;
}

/**
 * Whether a process is one of them. Its bundle has moved between macOS releases (universalAccessAuthWarn sits inside a
 * private framework on macOS 27), so any place under the sealed system folder proves it.
 */
export function isSystemPromptHost(bundleId: string, path: string): boolean {
	return SYSTEM_PROMPT_HOSTS.has(bundleId) && path.startsWith("/System/Library/");
}

export function isSystemCallHost(bundleId: string, path: string): boolean {
	return CALL_HOST_PATHS.get(bundleId) === path;
}

function isSystemUiDiscoveryHost(bundleId: string, path: string): boolean {
	return SYSTEM_UI_DISCOVERY.get(bundleId) === path;
}

/** Discovery does not confer approval: helpers retain their own bundle identity. */
export function isDiscoverableApplication(activationPolicy: number, bundleId: string, path: string): boolean {
	return (
		activationPolicy === REGULAR_POLICY ||
		isMenuBarApp(activationPolicy, bundleId, path) ||
		isSystemCallHost(bundleId, path) ||
		isSystemPromptHost(bundleId, path) ||
		isSystemUiDiscoveryHost(bundleId, path)
	);
}

const REGULAR_POLICY = 0;
const ACCESSORY_POLICY = 1;

/**
 * A menu bar app (accessory policy, LSUIElement) has windows, popovers and settings people use, so it is a target like
 * any app. Apple's own accessory processes include the Touch ID prompts only a person can answer, so those
 * (under /System, or claiming an Apple bundle id elsewhere) stay out unless listed above.
 */
function isMenuBarApp(activationPolicy: number, bundleId: string, path: string): boolean {
	return (
		activationPolicy === ACCESSORY_POLICY &&
		path.endsWith(".app") &&
		!path.startsWith("/System/") &&
		!bundleId.startsWith("com.apple.")
	);
}
