/* Adapted from minpeter/agent-iphone v0.2.0 agent-iphone-core/src/policy.rs (MIT License). */

export const PHONE_CONTROL_ENV_VAR = "OPENCUA_PHONE_ALLOW_CONTROL";
export const AGENT_IPHONE_CONTROL_ENV_VAR = "AGENT_IPHONE_ALLOW_CONTROL";
export const PHONE_STRICT_BLOCK_ENV_VAR = "OPENCUA_PHONE_STRICT_BLOCK";

export const PHONE_MUTATING_ACTIONS: ReadonlySet<string> = new Set([
	"tap",
	"double_tap",
	"long_press",
	"fill",
	"swipe",
	"drag",
	"type_text",
	"press_key",
	"press_button",
	"home",
	"rotate",
	"launch_app",
	"terminate_app",
	"open_url",
	"push_file",
	"ax_press",
	"pinch",
	"scroll",
	"dnd",
]);

export const PHONE_READ_ONLY_ACTIONS: ReadonlySet<string> = new Set([
	"observe",
	"wait",
	"wait_auth",
	"wait_ready",
	"status",
	"devices",
	"capabilities",
	"doctor",
	"apps",
	"icons",
	"pause",
	"resume",
	"read",
	"find",
	"screenshot",
	"syslog",
]);

export const DEFAULT_RISKY_LABEL_KEYWORDS: readonly string[] = [
	"즉시결제",
	"분할결제",
	"리볼빙",
	"송금",
	"이체",
	"결제하기",
	"구매하기",
	"주문하기",
	"영구 삭제",
	"카드 해지",
	"Transfer",
	"Send Money",
	"Pay Now",
	"Purchase",
	"Delete Account",
];

export const DEFAULT_BLOCKED_BUNDLE_PREFIXES: readonly string[] = [
	"com.apple.Passbook",
	"com.apple.Wallet",
	"viva.republica.toss",
	"com.viva.republica.toss",
	"com.vivarepublica.cash",
	"com.kakaobank",
	"com.kakaopay",
	"com.kbcard",
	"com.kbstar",
	"com.shinhan",
	"com.wooribank",
	"com.wooricard",
	"com.hanabank",
	"com.hanacard",
	"com.nhbank",
	"com.nhcard",
	"com.samsungcard",
	"com.hyundaicard",
	"com.lottecard",
	"com.bccard",
	"com.paybooc",
	"com.paypal",
	"com.squareup.cash",
	"com.venmo",
	"com.coinbase",
	"com.binance",
];

export const DEFAULT_SENSITIVE_APP_NAMES: readonly string[] = [
	"Wallet",
	"지갑",
	"Toss",
	"토스",
	"KakaoBank",
	"카카오뱅크",
	"KakaoPay",
	"카카오페이",
	"KB Pay",
	"케이비 페이",
	"KB스타뱅킹",
	"KB국민은행",
	"신한 SOL뱅크",
	"신한 SOL페이",
	"신한페이판",
	"신한은행",
	"우리WON뱅킹",
	"우리카드",
	"하나원큐",
	"하나페이",
	"NH올원뱅크",
	"NH스마트뱅킹",
	"NH pay",
	"삼성카드",
	"현대카드",
	"롯데카드",
	"페이북",
	"PayPal",
	"Cash App",
	"Venmo",
	"Coinbase",
	"Binance",
];

export type PhonePolicyErrorCode =
	| "CONTROL_DISABLED"
	| "PAUSED_BY_HUMAN"
	| "BLOCKED_SENSITIVE_APP"
	| "APPROVAL_REQUIRED"
	| "RATE_LIMITED";

export class PhonePolicyError extends Error {
	readonly code: PhonePolicyErrorCode;
	readonly details: Readonly<Record<string, unknown>> | undefined;

	constructor(code: PhonePolicyErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
		super(message);
		this.name = "PhonePolicyError";
		this.code = code;
		this.details = details;
	}
}

export function normalizePhoneActionName(action: string): string {
	switch (action.trim().toLowerCase()) {
		case "type":
			return "type_text";
		case "key":
			return "press_key";
		case "button":
			return "press_button";
		case "launch":
		case "open_app":
			return "launch_app";
		case "terminate":
		case "kill_app":
			return "terminate_app";
		default:
			return action.trim().toLowerCase();
	}
}

export function isControlEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	for (const key of [PHONE_CONTROL_ENV_VAR, AGENT_IPHONE_CONTROL_ENV_VAR]) {
		const raw = env[key]?.trim().toLowerCase();
		if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") {
			return true;
		}
	}
	return false;
}

export interface PhoneControlPolicyOptions {
	readonly allowControl?: boolean;
	readonly dryRun?: boolean;
	readonly strictBlock?: boolean;
	readonly minActionIntervalMs?: number;
	readonly blockedBundlePrefixes?: readonly string[];
	readonly sensitiveAppNames?: readonly string[];
	readonly riskyLabelKeywords?: readonly string[];
	readonly now?: () => number;
}

export interface PhonePolicyCheckContext {
	readonly action: string;
	readonly foregroundBundleId?: string;
	readonly foregroundAppName?: string;
	readonly targetBundleId?: string;
	readonly targetLabel?: string;
	readonly confirmRisky?: boolean;
}

export class PhoneControlPolicy {
	readonly allowControl: boolean;
	readonly dryRun: boolean;
	readonly strictBlock: boolean;
	readonly minActionIntervalMs: number;
	private readonly blockedBundlePrefixes: readonly string[];
	private readonly sensitiveAppNames: ReadonlySet<string>;
	private readonly riskyLabelKeywords: readonly string[];
	private readonly now: () => number;
	private paused = false;
	private pauseReason: string | undefined;
	private lastActionAt: number | undefined;

	constructor(options: PhoneControlPolicyOptions = {}) {
		this.allowControl = options.allowControl ?? isControlEnabledFromEnv();
		this.dryRun = options.dryRun ?? false;
		this.strictBlock =
			options.strictBlock ??
			["1", "true", "yes", "on"].includes((process.env[PHONE_STRICT_BLOCK_ENV_VAR] ?? "").trim().toLowerCase());
		this.minActionIntervalMs = options.minActionIntervalMs ?? 0;
		this.blockedBundlePrefixes = (options.blockedBundlePrefixes ?? DEFAULT_BLOCKED_BUNDLE_PREFIXES).map((p) =>
			p.toLowerCase(),
		);
		this.sensitiveAppNames = new Set(
			(options.sensitiveAppNames ?? DEFAULT_SENSITIVE_APP_NAMES).map((n) => n.normalize("NFC").trim().toLowerCase()),
		);
		this.riskyLabelKeywords = (options.riskyLabelKeywords ?? DEFAULT_RISKY_LABEL_KEYWORDS).map((k) =>
			k.normalize("NFC").toLowerCase(),
		);
		this.now = options.now ?? Date.now;
	}

	isPaused(): boolean {
		return this.paused;
	}

	getPauseReason(): string | undefined {
		return this.pauseReason;
	}

	pause(reason?: string): void {
		this.paused = true;
		this.pauseReason = reason?.trim() || "Paused for human takeover";
	}

	resume(): void {
		this.paused = false;
		this.pauseReason = undefined;
	}

	isSensitiveBundle(bundleId: string | undefined): boolean {
		if (bundleId === undefined) return false;
		const lower = bundleId.trim().toLowerCase();
		if (lower.length === 0) return false;
		return this.blockedBundlePrefixes.some((prefix) => lower === prefix || lower.startsWith(`${prefix}.`));
	}

	isSensitiveAppName(appName: string | undefined): boolean {
		if (appName === undefined) return false;
		const norm = appName.normalize("NFC").trim().toLowerCase();
		return norm.length > 0 && this.sensitiveAppNames.has(norm);
	}

	matchedRiskyKeyword(label: string | undefined): string | undefined {
		if (label === undefined) return undefined;
		const norm = label.normalize("NFC").toLowerCase();
		return this.riskyLabelKeywords.find((keyword) => norm.includes(keyword));
	}

	assertAllowed(ctx: PhonePolicyCheckContext): void {
		const action = normalizePhoneActionName(ctx.action);
		if (!PHONE_MUTATING_ACTIONS.has(action)) {
			return;
		}
		if (!this.allowControl) {
			throw new PhonePolicyError(
				"CONTROL_DISABLED",
				`Mutating phone action "${action}" refused: control is read-only by default. Pass allowControl=true or set ${PHONE_CONTROL_ENV_VAR}=1.`,
				{ action },
			);
		}
		if (this.paused) {
			throw new PhonePolicyError(
				"PAUSED_BY_HUMAN",
				`Mutating phone action "${action}" refused while paused (${this.pauseReason ?? "human takeover"}). Call resume first.`,
				{ action, reason: this.pauseReason },
			);
		}
		if (this.isSensitiveBundle(ctx.targetBundleId)) {
			throw new PhonePolicyError(
				"BLOCKED_SENSITIVE_APP",
				`Action "${action}" targeting sensitive/financial app "${ctx.targetBundleId ?? ""}" is blocked by safety policy.`,
				{ action, bundleId: ctx.targetBundleId },
			);
		}
		if (this.isSensitiveBundle(ctx.foregroundBundleId) || this.isSensitiveAppName(ctx.foregroundAppName)) {
			if (action !== "home" || this.strictBlock) {
				throw new PhonePolicyError(
					"BLOCKED_SENSITIVE_APP",
					`Action "${action}" refused while sensitive/financial app "${ctx.foregroundBundleId ?? ctx.foregroundAppName ?? ""}" is in the foreground.`,
					{
						action,
						foregroundBundleId: ctx.foregroundBundleId,
						foregroundAppName: ctx.foregroundAppName,
					},
				);
			}
		}
		const risky = this.matchedRiskyKeyword(ctx.targetLabel);
		if (risky !== undefined && ctx.confirmRisky !== true) {
			throw new PhonePolicyError(
				"APPROVAL_REQUIRED",
				`Action "${action}" targets risky control "${ctx.targetLabel ?? ""}" (matched "${risky}"). Pass confirmRisky=true after explicit user confirmation.`,
				{ action, targetLabel: ctx.targetLabel, matchedKeyword: risky },
			);
		}
		if (this.minActionIntervalMs > 0) {
			const current = this.now();
			if (this.lastActionAt !== undefined && current - this.lastActionAt < this.minActionIntervalMs) {
				throw new PhonePolicyError(
					"RATE_LIMITED",
					`Action "${action}" rate-limited (min interval ${String(this.minActionIntervalMs)} ms).`,
					{ action, retryAfterMs: this.minActionIntervalMs - (current - this.lastActionAt) },
				);
			}
			this.lastActionAt = current;
		}
	}
}
