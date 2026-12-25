import "./env-compat.js";
export type * from "./accessibility/types.js";
export { classifyContentKind, type ContentKind } from "./accessibility/content-kind.js";
export { axUnavailableNote } from "./accessibility/ax-unavailable.js";
export { diffAxTreeChanges, diffAxTreeChangesById, type AxTreeChanges } from "./accessibility/diff.js";
export { normalizeAxTree } from "./accessibility/normalize.js";
export { dateTimeValueMatches, isDateTimePickerRole } from "./accessibility/date-time-value.js";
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
export {
	type ActedStep,
	type ActionOutcome,
	AppKnowledge,
	type AppKnowledgeOptions,
	type AppKnowledgeRecord,
	type CachedSpot,
	HIDDEN_SECRET,
	KNOWN_MAX_BYTES,
	type KnowledgeApp,
	type KnowledgeListing,
	KnowledgeStore,
	type KnownControl,
	type KnownSection,
	type KnownTarget,
	type LearnableStep,
	MAX_SPOTS_PER_APP,
	MAX_SPOT_APPS,
	type RelativeRect,
	type ResolvedSpot,
	SPOT_CACHE_SCHEMA,
	SPOT_CACHE_TTL_ENV,
	SPOT_CACHE_TTL_MS,
	SPOT_MISS_EVICT_THRESHOLD,
	type SeenControl,
	SpotCache,
	type SpotCacheOptions,
	type SpotCacheStats,
	type SpotQuery,
	isSecureElement,
	learningEnabled,
	locateControl,
	parseControlName,
	resolveSpotCacheTtlMs,
	spotKey,
	withoutSecret,
	withoutSecrets,
} from "./knowledge/index.js";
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
export {
	type CursorOwner,
	currentCursorHarness,
	currentCursorIdentity,
	currentCursorOwner,
	currentCursorPurpose,
	inContextClick,
	setCursorHarness,
	withContextClick,
	withCursorIdentity,
	withCursorPurpose,
} from "./computer/cursor-scope.js";
export { hasCursorLanes, splitAppByWindow } from "./platform/cursor-lanes.js";
export { CursorKeyedObservations } from "./platform/cursor-observations.js";
export { ObservedElementIds } from "./platform/observed-element-ids.js";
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
export {
	type SelectionMode,
	type SelectionRange,
	type SelectionRangeInput,
	resolveSelectionRange,
} from "./computer/select-text.js";
export type {
	GuardedComputerInterface,
	InputObservation,
	PreflightOptions,
	PreflightResult,
} from "./computer/guarded-interface.js";
export type { ComputerInterface, ElementHit, ScreenshotResult, WindowTextRead } from "./computer/interface.js";
export {
	type TopLevelWindow,
	type TopLevelWindowOptions,
	type WindowProbe,
	type WindowSpace,
	fillWindowTitles,
	isPrivateBrowserTitle,
	listTopLevelWindows,
	markPrivateWindows,
	placeOnSpaces,
	readScreenStack,
} from "./platform/macos-top-level-windows.js";
export {
	type RaisedWindow,
	type ScreenStack,
	type StackedWindow,
	appWindowsSettled,
	raisedOverPerson,
} from "./platform/window-stacking.js";
export { type ListedWindow, listWindows } from "./platform/macos-ffi/window-list.js";
export { onlineDisplaysWithSpaces } from "./platform/macos-ffi/display-list.js";
export { ownerAtScreenPoint } from "./platform/macos-ffi/accessibility.js";
export { captureDisplayImage, captureDisplayJpegAsync, screenCaptureAllowed } from "./platform/macos-ffi/screenshot.js";
export { type TypingRhythm, humanKeyHoldDelay, typingRhythm } from "./platform/typing-rhythm.js";
export {
	type GesturePhase,
	type HumanCurveOptions,
	type PinchStep,
	humanCurvePoint,
	humanPath,
	humanScrollTimings,
	pinchEventPlan,
} from "./platform/human-motion.js";
export {
	applicationIsHidden,
	getRunningApplications,
	runningApplicationVersion,
	terminateApplication,
} from "./platform/macos-ffi/workspace.js";
export { frontProcessPid } from "./platform/macos-ffi/skylight.js";
export { axErrorAfterActing, isAxMessagingTimeout } from "./platform/macos-ffi/ax-timeout.js";
export {
	ForegroundKeeper,
	type ForegroundKeeperDeps,
	type ForegroundLeft,
	type ForegroundRestore,
	LAUNCH_WATCH_MILLISECONDS,
	OWN_INPUT_MILLISECONDS,
} from "./platform/foreground-keeper.js";
export { startNativeForegroundKeeper } from "./platform/macos-foreground-keeper.js";
export { captureWindowViaSck } from "./platform/macos-ffi/sckit.js";
export {
	type AxEventWaiter,
	type AxQuietOutcome,
	createAxEventWaiter,
	waitForAxQuiet,
} from "./platform/macos-ffi/ax-observer.js";
export {
	activeSpaceId,
	managedDisplaySpaces,
	spaceTypeFor,
	spacesForWindows,
	type ManagedDisplaySpaces,
	type SpaceInfo,
} from "./platform/macos-ffi/sls-spaces.js";
export {
	type SystemPrompt,
	type SystemPromptKind,
	classifySystemPrompts,
	currentSystemPrompts,
	setSystemPromptWindowSourceForTesting,
} from "./platform/system-prompts.js";
export {
	MAX_SCREENSHOT_LONG_EDGE,
	type ScreenshotViewport,
	resolveWindowScreenshotSize,
	screenRectToScreenshot,
	screenshotPointToScreen,
} from "./computer/viewport.js";
export { type AppApprovalDecision, AppApprovalStore } from "./permission/app-approval.js";
export { type InputLockRecord, InputLock } from "./platform/input-lock.js";
export {
	type AppTurnHolder,
	type AppTurnOptions,
	type InputTurnKeeper,
	AppTurnBusy,
	AppTurns,
	appTurnQueuePath,
} from "./platform/app-turn.js";
export {
	type ClaimHolderScope,
	type WindowClaimHolder,
	type WindowClaimOptions,
	type WindowClaimTarget,
	type WindowClaimVia,
	WINDOW_CLAIMS_FILE,
	WindowClaims,
	windowClaimIdleMilliseconds,
	windowLeased,
	withClaimHolder,
} from "./platform/window-claims.js";
export {
	type SpawnStopMenu,
	type StopMenu,
	type StopMenuProcess,
	startStopMenu,
} from "./platform/stop-menu.js";
export {
	type HotFrame,
	type HotFrameSourceOptions,
	type HotFrameWorker,
	type HotFrameWorkerSpawner,
	HotFrameSource,
} from "./computer/hot-frames.js";
export { type LockScreenMonitorCallbacks, LockScreenMonitor } from "./platform/lock-screen-monitor.js";
export { type HostCapabilities, probeHostCapabilities } from "./platform/host-capabilities.js";
export { getSckitLoadError, isSckitAvailable } from "./platform/macos-ffi/sckit.js";
export {
	type AutomationStatus,
	type TccDecision,
	automationPermission,
	automationStatusFromCode,
	requestAccessibility,
	requestMicrophone,
	requestScreenRecording,
	tccDecision,
	tccDecisionFromCode,
} from "./platform/macos-ffi/permission-prompts.js";
export { isBrowserBundle } from "./permission/url-blocklist.js";
export type { PermissionInterface, PermissionKind, PermissionStatus } from "./permission/interface.js";
export { MacOSPermissions } from "./permission/macos.js";
export { MacOSHostComputer, type MacOSHostComputerOptions, agentCursorEnabled } from "./platform/macos.js";
export type { InputDelivery } from "./platform/macos-input.js";
export { invokeMenu, type InvokeMenuOptions, type InvokeMenuResult } from "./platform/macos-menu.js";
export {
	type AppLister,
	type AppOpenLauncher,
	type OpenApplicationOptions,
	type OpenApplicationResult,
	openApplication,
	openArguments,
	spawnOpenLauncher,
} from "./platform/macos-open-app.js";
export { waitForTypingPause } from "./platform/macos-physical-intent.js";
export {
	DEFAULT_MARK_HOLD_MILLISECONDS,
	DEFAULT_TASK_HOLD_MILLISECONDS,
	markHoldMilliseconds,
	taskHoldMilliseconds,
} from "./computer/task-hold.js";
export { UrlBlockedError } from "./platform/macos-open-url.js";
export { setWindowFrame } from "./platform/macos-window-frame.js";
export type { WindowAction, WindowStateResult } from "./platform/macos-window-state.js";
export { type ScreenFrames, visibleScreenFrames } from "./platform/macos-ffi/screen-frames.js";
export {
	type DockAction,
	type DockSnapshot,
	type DockSource,
	createNativeDockSource,
} from "./platform/macos-dock.js";
export { type MenuExtraSnapshot, createNativeMenuExtrasSource } from "./platform/macos-menu-extras.js";
export {
	type SystemUiElement,
	type SystemUiSnapshot,
	type SystemUiSource,
	type SystemUiTarget,
	SYSTEM_UI_TARGETS,
	systemUiActionShows,
	systemUiTargetOf,
} from "./platform/system-ui.js";
export { clickSystemUiPoint, createNativeSystemUiSource } from "./platform/macos-system-ui.js";
export { targetableWindows } from "./platform/macos-open-windows.js";
export {
	PASSWORD_FILL_BINARY,
	type PasswordFillAnswer,
	type PasswordFiller,
	fillSavedPassword,
} from "./platform/password-fill.js";
export { type DisplaySpaces, type SpaceEntry, type SpaceKind, layoutSpaces, spaceOfWindow } from "./platform/spaces.js";
export { readSpacesLayout, showSpaceOfWindow } from "./platform/macos-spaces.js";
export {
	type TerminalApplication,
	type TerminalCapture,
	type TerminalCaptureOptions,
	type TerminalRunOptions,
	type TerminalRunResult,
	TerminalAutomationPermissionError,
	TerminalNotRunningError,
	createTerminalSession,
	dispatchTerminalCommand,
	findTerminal,
	readVisibleText,
	runAndCapture,
	runCommand,
} from "./platform/terminal-session.js";
export {
	type OcrBox,
	type OcrTextObservation,
	type RecognizeTextOptions,
	filterByMinimumConfidence,
	isVisionOcrAvailable,
	readImagePixelSize,
	recognizeTextInFile,
	recognizeTextInImage,
} from "./platform/macos-ffi/vision.js";
export {
	type StopSource,
	type StopStatus,
	type StopStatusSource,
	STATE_DIR_ENV,
	StopSwitch,
	describeUserStop,
	resolveStateDir,
} from "./platform/stop-switch.js";
export {
	type PipState,
	type SpaceBounds,
	type SpaceCommand,
	type SpaceHelperEvent,
	type SpaceRecord,
	listSpaces,
	parseSpaceCommand,
	parseSpaceHelperLine,
	parseSpaceRecord,
	sendSpaceCommand,
	spaceControlPath,
	spaceRecordPath,
	virtualSpaceBinary,
} from "./platform/virtual-space.js";
export {
	type SpaceHelperProcess,
	type SpaceStopSwitch,
	type VirtualSpaceOptions,
	TAKEOVER_REASON,
	VirtualSpace,
} from "./platform/virtual-space-controller.js";
export {
	type StopChordDetectorOptions,
	type StopChordTimer,
	STOP_CHORD_LABEL,
	STOP_CHORD_MASK,
	StopChordDetector,
	startStopChordDetector,
} from "./platform/stop-chord.js";
export { readHidModifierFlags } from "./platform/macos-ffi/event-flags.js";
export {
	type PresenceReason,
	type ShownToPerson,
	type UserPresence,
	readUserPresence,
	userPresentWouldRaise,
} from "./platform/user-presence.js";
export {
	type ClipboardReadResult,
	type ClipboardWriteInput,
	type ClipboardWriteResult,
	readClipboard,
	writeClipboard,
} from "./platform/macos-ffi/pasteboard.js";
export { type ClipboardUse, clipboardUseOfChord, clipboardUseOfMenuPath } from "./platform/clipboard-ownership.js";
export {
	type PointerMode,
	type PointerOverlay,
	type CursorState,
	NOOP_POINTER_OVERLAY,
	createCursorOverlay,
} from "./platform/macos-ffi/cursor-overlay.js";
export {
	type CursorMotionConfig,
	type CursorMotionStyle,
	type CursorMotionTiming,
	CURSOR_MOTION_ENV,
	CURSOR_MOTION_STYLES,
	cursorMotionFromEnvironment,
	parseCursorMotion,
} from "./platform/macos-ffi/cursor-motion-config.js";
export {
	type DetectedVm,
	type VmCliCapability,
	type VmHostWindow,
	type VmProcess,
	type VmTool,
	type VmWindowTarget,
	VMWindowComputer,
	detectVirtualMachines,
	vmCliCapabilities,
} from "./platform/vm.js";
export { readVirtualMachines, readVmCliCapabilities } from "./platform/macos-vm.js";
export {
	type AxRestoreResult,
	DEFAULT_AX_MESSAGING_TIMEOUT_SECONDS,
	cancelFilePanel,
	resolveAxMessagingTimeoutSeconds,
	restoreAxActivation,
} from "./platform/macos-ffi/accessibility.js";
export {
	type RegionAxElement,
	readAxSummaryAtRegion,
	sampleRegionPoints,
	summarizeRegionAxElements,
} from "./platform/macos-ffi/ax-region.js";
export type {
	ComputerCapabilities,
	DragOptions,
	AppStateOptions,
	KeyModifierName,
	KeyOptions,
	PinchOptions,
	Point,
	PointerOptions,
	Rect,
	ScreenshotOptions,
	ScrollOptions,
	SelectTextOptions,
	Size,
} from "./types/index.js";
export type { WindowInfo, WindowInterface } from "./window/interface.js";
export { MacOSWindows } from "./window/macos.js";
export { denyHostInteraction, HostInteractionDenied } from "./computer/host-interaction-policy.js";
export {
	type FailureDelivery,
	type FailureRetry,
	type ToolFailureFields,
	type WindowNotAccessibleReason,
	appNotRunning,
	ToolFailure,
	windowNotAccessible,
} from "./computer/tool-failure.js";
export { appNotAnswering } from "./platform/ax-unanswered.js";
export { type StaleFilePanel, staleFilePanels } from "./platform/stale-file-panels.js";
export {
	OWNED_SURFACE_BUNDLE_ID,
	type OwnedSurface,
	boardPageUrl,
	closeOwnedSurface,
	isOwnedSurfacePid,
	openOwnedSurface,
	readOwnedSurfaces,
	type SurfaceAudioState,
	surfaceAudioState,
	setSessionCursorName,
} from "./platform/owned-surfaces.js";
export { processStartTime } from "./platform/macos-ffi/process-info.js";
export {
	LEASE_HOLDER_ENV,
	type LeaseDecision,
	type LeaseProbes,
	type LeaseTool,
	type WindowLease,
	appendLeaseAudit,
	leaseHolderFromEnvironment,
	readLeases,
	resolveLease,
	withLease,
	writeLeases,
} from "./computer/window-lease.js";
export { type SurfaceListening, listenToSurface } from "./platform/surface-listen.js";
export {
	type FinishedWindowRecording,
	WINDOW_RECORDING_MAX_SECONDS,
	type WindowRecorderOptions,
	WindowRecorder,
	type WindowRecordingBinding,
	type WindowRecordingInfo,
	type WindowRecordingRequest,
	windowRecorder,
} from "./platform/window-recording.js";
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
export { getCurrentCursorPosition as personPointerPosition } from "./platform/macos-ffi/coregraphics.js";
export {
	type FoveatedWarp,
	type FoveatedWarpOptions,
	type GridCell,
	type GridCellDiagnostic,
	type ZoomRegion,
	computeZoomRegion,
	createFoveatedWarp,
	intersectGridCell,
	screenPointToZoom,
	warpRgbaBuffer,
	zoomPointToScreen,
} from "./computer/visual-grounding.js";
export {
	type DiffRegion,
	type RgbaPixels,
	type VisualDiff,
	type VisualDiffOptions,
	assertFrameSize,
	assertRgbaFrame,
	computeLocalPatchSsim,
	computeVisualDiff,
	menuBarClockMask,
} from "./computer/visual-diff.js";
export {
	type AxTextNode,
	type ConsistencyOptions,
	type ConsistencyReason,
	type ConsistencyStatus,
	type ConsistencyVerdict,
	type OcrObservation,
	evaluateAxPixelConsistency,
} from "./accessibility/consistency-gate.js";
export {
	type AxAssertion,
	type Breakpoint,
	type CompiledMacro,
	type ElementRef,
	MacroExecutor,
	type MacroMatch,
	type MacroStep,
	type MacroValue,
	type PaybackDecision,
	type PaybackReason,
	type ProcedureStats,
	type RecordedStep,
	type SlotRef,
	type SlotSpec,
	type SlotType,
	type SoftAction,
	type SoftElementRef,
	type SoftProcedure,
	type SoftProcedureOptions,
	type SoftStep,
	type SpeculationStop,
	type SpeculativeStep,
	type StepEffect,
	type ToolCall,
	shouldCompileProcedure,
	synthesizeSoftProcedure,
} from "./knowledge/macro-executor.js";
export {
	type ClassifyIphoneMirroringOptions,
	type HidKeystrokeStep,
	IPHONE_MIRRORING_APP_NAME,
	IPHONE_MIRRORING_BUNDLE_ID,
	type IphoneMirroringConnectionState,
	type IphoneMirroringRetryButton,
	type IphoneMirroringStatus,
	classifyIphoneMirroringState,
	isIphoneMirroringBundle,
	planHidKeystrokes,
} from "./platform/iphone-mirroring.js";
export { clearVisionOcrCache } from "./platform/macos-ffi/vision.js";
export * from "./phone/index.js";
