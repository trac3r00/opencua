export { OpenCUA, createOpenCUA } from "./client.js";
export { SdkError, type SdkErrorCode, type SdkErrorOptions } from "./errors.js";
export { Observation, type ObservationDiff } from "./observation.js";
export { ObservationIndex } from "./observation-index.js";
export { AppSession, type AppSessionDeps } from "./session.js";
export type {
	ActionTarget,
	AppSessionOptions,
	AppTarget,
	BatchOptions,
	BatchResult,
	ClickOptions,
	DragActionOptions,
	ListAppsOptions,
	ListedApp,
	ObservationScreenshot,
	OpenCUAOptions,
	ParallelLane,
	ParallelLaneOutcome,
	ParallelOptions,
	ParallelResult,
	PermissionsReport,
	Step,
	StepExpectation,
	StepResult,
	TableFormatOptions,
	TypeOptions,
	WaitForOptions,
} from "./types.js";
export type {
	AXTreeElement,
	AppInfo,
	AppState,
	AppStateOptions,
	AxTreeChangeSummary,
	AxTreeChanges,
	ComputerInterface,
	ElementMatch,
	ElementQuery,
	InputDelivery,
	Point,
	Rect,
	ScrollOptions,
	SelectTextOptions,
	StopStatus,
	StopStatusSource,
	WindowInfo,
} from "@opencua/core";
export { StopSwitch, ToolFailure, describeQuery, normalizeText } from "@opencua/core/light";
