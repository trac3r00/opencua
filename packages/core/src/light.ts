// The parts of core that load without the macOS native bindings, for short-lived callers such as the CLI.
// The full entry (index.ts) evaluates the FFI modules, which costs most of a CLI command's startup time.
import "./env-compat.js";
export { LineBuffer } from "./line-buffer.js";
export {
	DEFAULT_LEASE_MS,
	LEASE_HOLDER_ENV,
	LEASE_TOOLS,
	type LeaseTool,
	MAX_LEASE_MS,
	type WindowLease,
	appendLeaseAudit,
	parseLeaseHolder,
	readLeases,
	writeLeases,
} from "./computer/window-lease.js";
export {
	type AppKnowledgeRecord,
	type CachedSpot,
	type KnowledgeListing,
	KnowledgeStore,
	type ResolvedSpot,
	SPOT_CACHE_TTL_ENV,
	SPOT_CACHE_TTL_MS,
	SpotCache,
	type SpotCacheOptions,
	type SpotCacheStats,
	type SpotQuery,
	describeEffect,
	learningEnabled,
	resolveSpotCacheTtlMs,
	spotKey,
	withoutSecret,
	withoutSecrets,
} from "./knowledge/index.js";
export { AppApprovalStore } from "./permission/app-approval.js";
export { isBrowserBundle } from "./permission/url-blocklist.js";
export {
	CURSOR_MOTION_ENV,
	type CursorMotionConfig,
	cursorMotionFromEnvironment,
	parseCursorMotion,
} from "./platform/macos-ffi/cursor-motion-config.js";
export { type StopStatusSource, describeUserStop, resolveStateDir } from "./platform/stop-switch.js";
export { StopSwitch } from "./platform/windows/windows-stop.js";
export {
	type ActivityEntry,
	ActivityFeed,
	type ActivityState,
	type ComposedActivity,
	activityFeedDir,
	activityHudDisabled,
	buddyHudBinary,
	composeActivity,
	defaultActivityFeed,
	hudStarter,
} from "./platform/activity-feed.js";
export {
	type ControlMode,
	type ControlState,
	type ControlStateSource,
	type Harness,
	type HarnessId,
	type HudSettings,
	detectHarnessName,
	fileControlStateSource,
	readControlState,
	readHudSettings,
	resolveControlMode,
	writeControlState,
	writeHudSettings,
} from "./platform/hud-settings.js";
export {
	type BuddyContextBundle,
	type BuddyDeps,
	LassoCancelledError,
	type LassoSelection,
	buddyDir,
	buildBuddyRequest,
	lassoTriggerPath,
	lastLassoPath,
	parseLassoOutput,
} from "./buddy/assistant.js";
export {
	type SpaceCommand,
	type SpaceRecord,
	listSpaces,
	parseSpaceRecord,
	sendSpaceCommand,
} from "./platform/virtual-space.js";
export { VirtualSpace } from "./platform/virtual-space-controller.js";
export {
	type ElementMatch,
	type ElementQuery,
	describeQuery,
	hasElementMatch,
	incompleteWindowTree,
	matchElements,
	normalizeText,
	suggestNearMisses,
} from "./accessibility/element-query.js";
export { diffAxTreeChanges, diffAxTreeChangesById, type AxTreeChanges } from "./accessibility/diff.js";
export {
	AX_PRESS_ACTION,
	axScrollActionFor,
	clickPoint,
	findMatchingApp,
	getAppStateForApp,
	normalizeModifiers,
	observeAction,
	parseElementIndex,
	parseKeyChord,
	pressElement,
	resolveAppPid,
	resolvePointForElement,
	scrollElement,
	setElementValue,
	stillNamesApp,
	withTargetedApp,
	type ComputerUseMouseButton,
} from "./computer/actions.js";
export { resolveScreenPoint } from "./computer/coordinate.js";
export { screenshotPointToScreen } from "./computer/viewport.js";
export {
	type CursorOwner,
	currentCursorIdentity,
	currentCursorOwner,
	currentCursorPurpose,
	withCursorIdentity,
	withCursorPurpose,
} from "./computer/cursor-scope.js";
export {
	HandsCoordinator,
	measureOverlapMs,
	type HandName,
	type HandResource,
	type HandTask,
	type HandsPolicy,
	type HandLaneResult,
	type HandsRunOptions,
	type HandsRunResult,
} from "./computer/hands.js";
export {
	type InputScope,
	type InputTarget,
	InputInterrupted,
	currentInputScope,
	runInInputScope,
} from "./computer/input-scope.js";
export { pressKeySequence, type KeySequenceEntry, type KeySequenceOptions } from "./computer/key-sequence.js";
export * from "./phone/index.js";
export {
	type FailureDelivery,
	type FailureRetry,
	type ToolFailureFields,
	appNotRunning,
	ToolFailure,
} from "./computer/tool-failure.js";
