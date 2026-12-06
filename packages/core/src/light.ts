// The parts of core that load without the macOS native bindings, for short-lived callers such as the CLI.
// The full entry (index.ts) evaluates the FFI modules, which costs most of a CLI command's startup time.
import "./env-compat.js";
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
	type KnowledgeListing,
	KnowledgeStore,
	describeEffect,
	learningEnabled,
} from "./knowledge/index.js";
export { AppApprovalStore } from "./permission/app-approval.js";
export { isBrowserBundle } from "./permission/url-blocklist.js";
export {
	CURSOR_MOTION_ENV,
	type CursorMotionConfig,
	cursorMotionFromEnvironment,
	parseCursorMotion,
} from "./platform/macos-ffi/cursor-motion-config.js";
export { StopSwitch, type StopStatusSource, describeUserStop, resolveStateDir } from "./platform/stop-switch.js";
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
	type SpaceCommand,
	type SpaceRecord,
	listSpaces,
	parseSpaceRecord,
	sendSpaceCommand,
} from "./platform/virtual-space.js";
export { VirtualSpace } from "./platform/virtual-space-controller.js";
