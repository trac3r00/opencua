import type {
	AXTreeElement,
	AppInfo,
	AppStateOptions,
	ClipboardReadResult,
	ClipboardWriteInput,
	ClipboardWriteResult,
	ComputerInterface,
	ComputerUseMouseButton,
	ElementQuery,
	HandName,
	HandResource,
	HandsPolicy,
	InputDelivery,
	InvokeMenuOptions,
	InvokeMenuResult,
	KeyModifierName,
	KeyOptions,
	KeySequenceEntry,
	KeySequenceOptions,
	MacOSHostComputerOptions,
	OpenApplicationOptions,
	OpenApplicationResult,
	PermissionStatus,
	Point,
	ScrollOptions,
	SelectTextOptions,
	StopStatusSource,
	WindowInfo,
} from "@opencua/core";
import type { WindowsHostComputerOptions } from "@opencua/core/windows";
import type { Observation } from "./observation.js";

export type AppTarget = string | number;

export type ActionTarget = number | ElementQuery | Point;

export interface PermissionsReport {
	readonly accessibility: PermissionStatus;
	readonly screen: PermissionStatus;
	readonly appleEvents: PermissionStatus;
}

export interface OpenCUAOptions {
	readonly computer?: ComputerInterface;
	readonly platform?: NodeJS.Platform;
	readonly hostOptions?: MacOSHostComputerOptions;
	readonly windowsHostOptions?: WindowsHostComputerOptions;
	readonly delivery?: InputDelivery;
	readonly stopSwitch?: StopStatusSource;
	readonly defaultObserveOptions?: AppStateOptions;
	readonly host?: {
		readonly openApplication?: (app: string, options?: OpenApplicationOptions) => Promise<OpenApplicationResult>;
		readonly invokeMenu?: (
			pid: number,
			path: readonly string[],
			options?: InvokeMenuOptions,
		) => Promise<InvokeMenuResult>;
		readonly checkPermissions?: () => Promise<PermissionsReport>;
		readonly listWindows?: () => Promise<WindowInfo[]>;
		readonly readClipboard?: () => Promise<ClipboardReadResult>;
		readonly writeClipboard?: (input: ClipboardWriteInput) => Promise<ClipboardWriteResult>;
	};
}

export interface ListAppsOptions {
	readonly includeUsage?: boolean;
}

export interface AppSessionOptions {
	readonly windowId?: number;
	readonly observeOptions?: AppStateOptions;
	readonly cursorLabel?: string;
}

export interface ClickOptions {
	readonly button?: ComputerUseMouseButton;
	readonly clickCount?: number;
	readonly modifiers?: ReadonlyArray<KeyModifierName>;
	readonly preferAccessibility?: boolean;
	readonly observeAfter?: boolean;
}

export interface TypeOptions {
	readonly target?: ActionTarget;
	readonly preferFocused?: boolean;
	readonly settleWrite?: boolean;
}

export interface DragActionOptions {
	readonly duration?: number;
	readonly waypoints?: readonly Point[];
	readonly button?: ComputerUseMouseButton;
	readonly modifiers?: ReadonlyArray<KeyModifierName>;
}

export interface PinchActionOptions {
	readonly target?: ActionTarget;
	readonly duration?: number;
	readonly modifiers?: ReadonlyArray<KeyModifierName>;
}

export interface WaitForOptions {
	readonly timeoutMs?: number;
	readonly intervalMs?: number;
	readonly signal?: AbortSignal;
	readonly predicate?: (element: AXTreeElement, observation: Observation) => boolean;
	readonly observeOptions?: AppStateOptions;
}

export interface TableFormatOptions {
	readonly maxRows?: number;
	readonly includeFrames?: boolean;
	readonly includeActions?: boolean;
}

export interface ObservationScreenshot {
	readonly data: Buffer;
	readonly mimeType: "image/png" | "image/jpeg";
	readonly width: number;
	readonly height: number;
}

export type StepExpectation =
	| {
			readonly exists: ElementQuery;
			readonly absent?: never;
			readonly predicate?: never;
			readonly description?: never;
	  }
	| {
			readonly absent: ElementQuery;
			readonly exists?: never;
			readonly predicate?: never;
			readonly description?: never;
	  }
	| {
			readonly predicate: (observation: Observation) => boolean;
			readonly description?: string;
			readonly exists?: never;
			readonly absent?: never;
	  };

export type Step =
	| {
			readonly kind: "observe";
			readonly options?: AppStateOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "click";
			readonly target: ActionTarget;
			readonly options?: ClickOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "doubleClick";
			readonly target: ActionTarget;
			readonly options?: Omit<ClickOptions, "clickCount" | "button">;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "rightClick";
			readonly target: ActionTarget;
			readonly options?: Omit<ClickOptions, "button">;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "type";
			readonly text: string;
			readonly options?: TypeOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "setValue";
			readonly target: number | ElementQuery;
			readonly value: string;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "press";
			readonly chord: string;
			readonly options?: KeyOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "pressSequence";
			readonly entries: ReadonlyArray<KeySequenceEntry>;
			readonly options?: KeySequenceOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "scroll";
			readonly options: ScrollOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "hover";
			readonly target: ActionTarget;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "pinch";
			readonly scale: number;
			readonly options?: PinchActionOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "drag";
			readonly from: ActionTarget;
			readonly to: ActionTarget;
			readonly options?: DragActionOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "selectText";
			readonly target: number | ElementQuery;
			readonly options: SelectTextOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "waitFor";
			readonly query: ElementQuery;
			readonly options?: WaitForOptions;
			readonly expect?: StepExpectation;
	  }
	| {
			readonly kind: "menu";
			readonly path: readonly string[];
			readonly options?: InvokeMenuOptions;
			readonly expect?: StepExpectation;
	  };

export interface StepResult {
	readonly index: number;
	readonly kind: Step["kind"];
	readonly ok: boolean;
	readonly durationMs: number;
	readonly error?: string;
}

export interface BatchOptions {
	readonly stopOnError?: boolean;
	readonly observeForExpect?: boolean;
}

export interface BatchResult {
	readonly ok: boolean;
	readonly totalDurationMs: number;
	readonly steps: readonly StepResult[];
	readonly lastObservation: Observation | undefined;
}

export interface ParallelLane<TValue = unknown> {
	readonly id: string;
	readonly app: AppTarget;
	readonly windowId?: number;
	readonly hand?: HandName;
	readonly resources?: readonly HandResource[];
	readonly cursorLabel?: string;
	readonly run: (session: import("./session.js").AppSession) => Promise<TValue>;
}

export interface ParallelOptions {
	readonly policy?: HandsPolicy;
	readonly signal?: AbortSignal;
}

export interface ParallelLaneOutcome<TValue = unknown> {
	readonly id: string;
	readonly hand: HandName;
	readonly startedMs: number;
	readonly finishedMs: number;
	readonly durationMs: number;
	readonly ok: boolean;
	readonly aborted: boolean;
	readonly value?: TValue | undefined;
	readonly error?: string;
}

export interface ParallelResult<TValue = unknown> {
	readonly ok: boolean;
	readonly aborted: boolean;
	readonly overlapMs: number;
	readonly lanes: readonly ParallelLaneOutcome<TValue>[];
}

export interface ListedApp extends AppInfo {}
