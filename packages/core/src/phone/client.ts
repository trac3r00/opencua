/* Unified iPhone and iPad PhoneClient service adapted from minpeter/agent-iphone v0.2.0 (MIT License). */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { ToolFailure } from "../computer/tool-failure.js";
import {
	AgentIphoneCliBackend,
	DeviceCtlSimctlBackend,
	type ExecCommandFn,
	MockPhoneBackend,
	type PhoneBackend,
} from "./backends.js";
import { PhoneControlLock, type PhoneControlLockResult } from "./control-lock.js";
import {
	type PhoneScreenGeometry,
	formatSomRef,
	parseCoordinateSpace,
	parseSomRef,
	pixelToPoint,
	rectPtToPx,
	resolveSomElement,
	toHidPoint,
	toPixelPoint,
} from "./coordinates.js";
import { validateExpectation, verifyText } from "./expectation.js";
import { PhoneGuardError, assertFreshObservation, evaluatePhoneGuards } from "./guards.js";
import { PhoneControlPolicy, type PhoneControlPolicyOptions, normalizePhoneActionName } from "./policy.js";
import { findPhoneElements, resolveOnePhoneElement } from "./selector.js";
import {
	type PhoneActionRequest,
	type PhoneActionResult,
	type PhoneAppEntry,
	type PhoneAxElement,
	type PhoneAxScreen,
	type PhoneDevice,
	type PhoneDoctorCheck,
	type PhoneDoctorReport,
	type PhoneObservation,
	type PhoneStatus,
	type PhoneTransportKind,
	type PhoneUiElement,
	classifyLockFromAx,
	parsePhoneOrientation,
} from "./types.js";

export interface PhoneClientOptions extends PhoneControlPolicyOptions {
	readonly backend?: PhoneBackend;
	readonly mock?: boolean;
	readonly deviceClass?: "iphone" | "ipad";
	readonly udid?: string;
	readonly agentIphoneBin?: string;
	readonly transport?: "usb" | "wifi" | "tunneld";
	readonly leasePath?: string;
	readonly exec?: ExecCommandFn;
}

export interface PhoneObserveOptions {
	readonly udid?: string;
	readonly includeScreenshot?: boolean;
}

/** The backend was asked to act and something failed after that, so the input may have reached the device. */
function unconfirmedDelivery(error: unknown): ToolFailure {
	const message = error instanceof Error ? error.message : String(error);
	const failure = new ToolFailure(message, {
		code: "PHONE_ERROR",
		delivery: "unknown",
		retry: "never",
		hint: message,
	});
	failure.cause = error;
	return failure;
}

export class PhoneClient {
	readonly backend: PhoneBackend;
	readonly policy: PhoneControlPolicy;
	readonly lock: PhoneControlLock;
	private readonly defaultUdid: string | undefined;
	private readonly agentIphoneProbe: AgentIphoneCliBackend;
	private readonly simctlProbe: DeviceCtlSimctlBackend;
	private lastObservation: PhoneObservation | undefined;

	constructor(options: PhoneClientOptions = {}) {
		this.policy = new PhoneControlPolicy(options);
		this.lock = new PhoneControlLock({
			...(options.leasePath === undefined ? {} : { leasePath: options.leasePath }),
		});
		this.defaultUdid = options.udid;
		this.agentIphoneProbe = new AgentIphoneCliBackend({
			...(options.transport === undefined ? {} : { transport: options.transport }),
			...(options.agentIphoneBin === undefined ? {} : { binary: options.agentIphoneBin }),
			...(options.udid === undefined ? {} : { udid: options.udid }),
			allowControl: this.policy.allowControl,
			...(options.exec === undefined ? {} : { exec: options.exec }),
		});
		this.simctlProbe = new DeviceCtlSimctlBackend({
			...(options.udid === undefined ? {} : { udid: options.udid }),
			...(options.exec === undefined ? {} : { exec: options.exec }),
		});
		if (options.backend !== undefined) {
			this.backend = options.backend;
		} else if (options.mock === true) {
			this.backend = new MockPhoneBackend({
				...(options.deviceClass === undefined ? {} : { deviceClass: options.deviceClass }),
				...(options.udid === undefined ? {} : { udid: options.udid }),
			});
		} else {
			this.backend = options.transport === undefined ? this.simctlProbe : this.agentIphoneProbe;
		}
	}

	private buildUiElements(axScreen: PhoneAxScreen): readonly PhoneUiElement[] {
		const out: PhoneUiElement[] = [];
		let counter = 1;
		for (const el of axScreen.elements) {
			const label = (el.label ?? el.value ?? el.identifier ?? "").trim();
			if (label.length === 0 && !el.actionable) continue;
			const { ref, badge } = formatSomRef(counter);
			counter += 1;
			const framePx = rectPtToPx(el.frame, axScreen.scaleFactor);
			const centerPt = {
				x: el.frame.x + el.frame.width / 2,
				y: el.frame.y + el.frame.height / 2,
			};
			const centerPx = {
				x: Math.round(centerPt.x * axScreen.scaleFactor),
				y: Math.round(centerPt.y * axScreen.scaleFactor),
			};
			out.push({
				id: counter - 1,
				ref,
				badge,
				role: el.role,
				label,
				...(el.value === undefined ? {} : { value: el.value }),
				...(el.identifier === undefined ? {} : { identifier: el.identifier }),
				source: "ax",
				framePx,
				framePt: el.frame,
				centerPx,
				centerPt,
				enabled: el.enabled,
				actionable: el.actionable,
			});
		}
		return out;
	}

	async devices(): Promise<readonly PhoneDevice[]> {
		if (this.backend.isMock) {
			return await this.backend.listDevices();
		}
		const seen = new Map<string, PhoneDevice>();
		if (await this.agentIphoneProbe.isAvailable()) {
			for (const device of await this.agentIphoneProbe.listDevices().catch(() => [])) {
				seen.set(device.udid, device);
			}
		}
		for (const device of await this.simctlProbe.listDevices().catch(() => [])) {
			if (!seen.has(device.udid)) seen.set(device.udid, device);
		}
		for (const device of await this.backend.listDevices().catch(() => [])) {
			if (!seen.has(device.udid)) seen.set(device.udid, device);
		}
		return [...seen.values()];
	}

	async status(udid?: string): Promise<PhoneStatus> {
		const targetUdid = udid ?? this.defaultUdid;
		const snap = await this.backend.getSnapshot(targetUdid);
		let lockState = snap.lockState;
		let foregroundApp = snap.foregroundApp;
		if (lockState.locked === null || foregroundApp === undefined) {
			const ax = await this.backend.readAxScreen(targetUdid).catch(() => undefined);
			if (lockState.locked === null) {
				lockState = classifyLockFromAx(ax) ?? lockState;
			}
			if (
				foregroundApp === undefined &&
				ax !== undefined &&
				(ax.appName !== undefined || ax.bundleId !== undefined)
			) {
				foregroundApp = {
					...(ax.appName === undefined ? {} : { name: ax.appName }),
					...(ax.bundleId === undefined ? {} : { bundleId: ax.bundleId }),
				};
			}
		}
		return {
			udid: snap.udid,
			name: snap.name,
			deviceClass: snap.deviceClass,
			backend: this.backend.kind,
			...(snap.productType === undefined ? {} : { productType: snap.productType }),
			...(snap.iosVersion === undefined ? {} : { iosVersion: snap.iosVersion }),
			widthPx: snap.widthPx,
			heightPx: snap.heightPx,
			widthPt: snap.widthPx / snap.scaleFactor,
			heightPt: snap.heightPx / snap.scaleFactor,
			scaleFactor: snap.scaleFactor,
			orientation: snap.orientation,
			lockState,
			...(foregroundApp === undefined ? {} : { foregroundApp }),
			controlEnabled: this.policy.allowControl,
			dryRun: this.policy.dryRun,
			paused: this.policy.isPaused(),
			...(this.lastObservation === undefined ? {} : { lastObservationId: this.lastObservation.observationId }),
		};
	}

	async apps(query?: string, udid?: string): Promise<readonly PhoneAppEntry[]> {
		return await this.backend.listApps(udid ?? this.defaultUdid, query);
	}

	async readAx(udid?: string): Promise<PhoneAxScreen> {
		return await this.backend.readAxScreen(udid ?? this.defaultUdid);
	}

	async observe(options: PhoneObserveOptions = {}): Promise<PhoneObservation> {
		const targetUdid = options.udid ?? this.defaultUdid;
		const [snap, axScreen, png] = await Promise.all([
			this.backend.getSnapshot(targetUdid),
			this.backend.readAxScreen(targetUdid).catch(() => undefined),
			options.includeScreenshot === false
				? Promise.resolve(undefined)
				: this.backend.screenshotPng(targetUdid).catch(() => undefined),
		]);
		const lockState =
			snap.lockState.locked === null ? (classifyLockFromAx(axScreen) ?? snap.lockState) : snap.lockState;
		const elements = axScreen === undefined ? [] : this.buildUiElements(axScreen);
		const guards = evaluatePhoneGuards(axScreen);
		const foregroundApp =
			snap.foregroundApp ??
			(axScreen !== undefined && (axScreen.appName !== undefined || axScreen.bundleId !== undefined)
				? {
						...(axScreen.appName === undefined ? {} : { name: axScreen.appName }),
						...(axScreen.bundleId === undefined ? {} : { bundleId: axScreen.bundleId }),
					}
				: undefined);

		const pngDims =
			png !== undefined && png.length >= 24 && png.readUInt32BE(0) === 0x89504e47
				? { widthPx: png.readUInt32BE(16), heightPx: png.readUInt32BE(20) }
				: undefined;
		const widthPt =
			axScreen !== undefined && axScreen.widthPt > 0 ? axScreen.widthPt : snap.widthPx / snap.scaleFactor;
		const heightPt =
			axScreen !== undefined && axScreen.heightPt > 0 ? axScreen.heightPt : snap.heightPx / snap.scaleFactor;
		const scaleFactor =
			pngDims !== undefined && widthPt > 0
				? Math.round(pngDims.widthPx / widthPt) || snap.scaleFactor
				: snap.scaleFactor;
		const widthPx = pngDims?.widthPx ?? Math.round(widthPt * scaleFactor);
		const heightPx = pngDims?.heightPx ?? Math.round(heightPt * scaleFactor);

		const observation: PhoneObservation = {
			observationId: randomUUID(),
			capturedAt: new Date().toISOString(),
			udid: snap.udid,
			deviceClass: snap.deviceClass,
			backend: this.backend.kind,
			widthPx,
			heightPx,
			widthPt,
			heightPt,
			scaleFactor,
			orientation: snap.orientation,
			...(foregroundApp === undefined ? {} : { foregroundApp }),
			lockState,
			elements,
			...(axScreen === undefined ? {} : { axScreen }),
			guards,
			...(png === undefined ? {} : { screenshotBase64: png.toString("base64"), screenshotMimeType: "image/png" }),
		};
		this.lastObservation = observation;
		return observation;
	}

	async find(selector: string | Record<string, unknown>, udid?: string): Promise<readonly PhoneAxElement[]> {
		const ax = await this.readAx(udid);
		return findPhoneElements(ax.elements, selector);
	}

	pause(reason?: string): { readonly paused: true; readonly reason: string } {
		this.policy.pause(reason);
		return { paused: true, reason: this.policy.getPauseReason() ?? "Paused for human takeover" };
	}

	resume(): { readonly paused: false } {
		this.policy.resume();
		return { paused: false };
	}

	controlLock(params: {
		readonly op: "status" | "acquire" | "renew" | "release";
		readonly sessionKey?: string;
		readonly owner?: string;
		readonly reason?: string;
		readonly ttlSeconds?: number;
		readonly force?: boolean;
	}): PhoneControlLockResult {
		switch (params.op) {
			case "status":
				return this.lock.status(params.sessionKey);
			case "acquire":
				return this.lock.acquire({
					sessionKey: params.sessionKey ?? "",
					...(params.owner === undefined ? {} : { owner: params.owner }),
					...(params.reason === undefined ? {} : { reason: params.reason }),
					...(params.ttlSeconds === undefined ? {} : { ttlSeconds: params.ttlSeconds }),
				});
			case "renew":
				return this.lock.renew({
					sessionKey: params.sessionKey ?? "",
					...(params.ttlSeconds === undefined ? {} : { ttlSeconds: params.ttlSeconds }),
				});
			case "release":
				return this.lock.release(params.sessionKey ?? "", params.force === true);
		}
	}

	private resolveTargetPoint(
		request: PhoneActionRequest,
		geometry: PhoneScreenGeometry,
		observation: PhoneObservation | undefined,
		axScreen: PhoneAxScreen | undefined,
	): {
		readonly px: { readonly x: number; readonly y: number };
		readonly hid: { readonly x: number; readonly y: number };
		readonly matchedRef?: string;
		readonly matchedLabel?: string;
	} {
		if (request.target !== undefined) {
			if (typeof request.target === "string" && parseSomRef(request.target) !== undefined) {
				const som = resolveSomElement(observation?.elements ?? [], request.target);
				if (som === undefined) {
					throw new Error(`Target "${request.target}" not found in latest observation; call phone_observe first.`);
				}
				const hid = toHidPoint(som.centerPx.x, som.centerPx.y, "pixel", geometry);
				return { px: som.centerPx, hid, matchedRef: som.ref, matchedLabel: som.label };
			}
			const elements = axScreen?.elements ?? observation?.axScreen?.elements ?? [];
			const matched = resolveOnePhoneElement(elements, request.target);
			const centerPt = {
				x: matched.frame.x + matched.frame.width / 2,
				y: matched.frame.y + matched.frame.height / 2,
			};
			const px = toPixelPoint(centerPt.x, centerPt.y, "point", geometry);
			const hid = toHidPoint(centerPt.x, centerPt.y, "point", geometry);
			return {
				px,
				hid,
				...(matched.label === undefined ? {} : { matchedLabel: matched.label }),
			};
		}
		if (request.x !== undefined && request.y !== undefined) {
			const space = parseCoordinateSpace(request.coordSpace);
			const px = toPixelPoint(request.x, request.y, space, geometry);
			const hid = toHidPoint(request.x, request.y, space, geometry);
			return { px, hid };
		}
		throw new Error(`Action "${request.action}" requires either target (@eN or selector) or x, y coordinates.`);
	}

	/** Check and convert every argument now, so the returned call can only fail in the backend. */
	private prepareDispatch(
		request: PhoneActionRequest,
		action: string,
		geometry: PhoneScreenGeometry,
		point: { readonly x: number; readonly y: number } | undefined,
		udid: string | undefined,
	): () => Promise<unknown> {
		switch (action) {
			case "tap":
				if (point === undefined) break;
				return () => this.backend.tap(point.x, point.y, udid);
			case "double_tap":
				if (point === undefined) break;
				return () => this.backend.doubleTap(point.x, point.y, udid);
			case "long_press":
				if (point === undefined) break;
				return () => this.backend.longPress(point.x, point.y, request.durationMs ?? 800, udid);
			case "swipe":
			case "scroll": {
				const dir = request.direction ?? "up";
				const delta = Math.max(0.1, Math.min(0.8, request.distance ?? 0.45));
				const half = delta / 2;
				const [nx1, ny1, nx2, ny2] =
					dir === "up"
						? [0.5, 0.5 + half, 0.5, 0.5 - half]
						: dir === "down"
							? [0.5, 0.5 - half, 0.5, 0.5 + half]
							: dir === "left"
								? [0.5 + half, 0.5, 0.5 - half, 0.5]
								: [0.5 - half, 0.5, 0.5 + half, 0.5];
				const p1 = toHidPoint(nx1, ny1, "normalized", geometry);
				const p2 = toHidPoint(nx2, ny2, "normalized", geometry);
				return () => this.backend.drag(p1.x, p1.y, p2.x, p2.y, request.durationMs ?? 300, udid);
			}
			case "drag": {
				if (
					request.fromX === undefined ||
					request.fromY === undefined ||
					request.toX === undefined ||
					request.toY === undefined
				) {
					throw new Error("drag requires fromX, fromY, toX, toY");
				}
				const space = parseCoordinateSpace(request.coordSpace);
				const p1 = toHidPoint(request.fromX, request.fromY, space, geometry);
				const p2 = toHidPoint(request.toX, request.toY, space, geometry);
				return () => this.backend.drag(p1.x, p1.y, p2.x, p2.y, request.durationMs ?? 350, udid);
			}
			case "pinch":
				if (point === undefined) break;
				return () => this.backend.pinch(point.x, point.y, request.scale ?? 1.5, request.durationMs ?? 350, udid);
			case "type_text": {
				const { text } = request;
				if (text === undefined) throw new Error("type_text requires text");
				return () =>
					this.backend.typeText(text, {
						...(request.clear === undefined ? {} : { clear: request.clear }),
						...(request.submit === undefined ? {} : { submit: request.submit }),
						...(udid === undefined ? {} : { udid }),
					});
			}
			case "press_key": {
				const { key } = request;
				if (key === undefined) throw new Error("press_key requires key");
				return () => this.backend.pressKey(key, udid);
			}
			case "press_button":
				return () => this.backend.pressButton(request.button ?? "home", udid);
			case "home":
				return () => this.backend.pressButton("home", udid);
			case "rotate": {
				const next = parsePhoneOrientation(request.direction);
				return () => this.backend.rotate(next, udid);
			}
			case "launch_app": {
				const { bundleId } = request;
				if (bundleId === undefined) throw new Error("launch_app requires bundleId");
				return () => this.backend.launchApp(bundleId, udid);
			}
			case "terminate_app": {
				const { bundleId } = request;
				if (bundleId === undefined) throw new Error("terminate_app requires bundleId");
				return () => this.backend.terminateApp(bundleId, udid);
			}
			case "open_url": {
				const { url } = request;
				if (url === undefined) throw new Error("open_url requires url");
				return () => this.backend.openUrl(url, udid);
			}
		}
		throw new Error(`Unsupported phone action "${request.action}"`);
	}

	async act(request: PhoneActionRequest, udid?: string): Promise<PhoneActionResult> {
		validateExpectation(request);
		const action = normalizePhoneActionName(request.action);
		const targetUdid = udid ?? this.defaultUdid;
		const snap = await this.backend.getSnapshot(targetUdid);
		const cached = this.lastObservation?.udid === snap.udid ? this.lastObservation : undefined;
		assertFreshObservation(request.expectedObservationId, cached?.observationId);
		const needsPoint = action === "tap" || action === "double_tap" || action === "long_press" || action === "pinch";
		const needsSelector =
			needsPoint &&
			request.target !== undefined &&
			(typeof request.target !== "string" || parseSomRef(request.target) === undefined);
		const baseline =
			(request.expectText === undefined ? cached?.axScreen : undefined) ??
			(await this.readAx(targetUdid).catch((error: unknown) => {
				if (needsSelector || (!snap.foregroundApp?.bundleId && !snap.foregroundApp?.name)) throw error;
				return undefined;
			}));
		const axScreen = baseline ?? cached?.axScreen;
		const guards = evaluatePhoneGuards(axScreen);
		if (guards.incomingCall && action !== "home" && action !== "press_button") {
			throw new PhoneGuardError("INCOMING_CALL_ACTIVE", "Incoming call detected; refusing automated touch/input.", {
				action,
			});
		}

		const liveWidthPx = cached?.widthPx ?? snap.widthPx;
		const liveHeightPx = cached?.heightPx ?? snap.heightPx;
		const liveScale = cached?.scaleFactor ?? snap.scaleFactor;
		const geometry: PhoneScreenGeometry = {
			widthPx: liveWidthPx,
			heightPx: liveHeightPx,
			scaleFactor: liveScale,
			orientation: snap.orientation,
		};

		const resolved = needsPoint ? this.resolveTargetPoint(request, geometry, cached, axScreen) : undefined;
		const dispatch = this.prepareDispatch(request, action, geometry, resolved?.hid, targetUdid);

		const foregroundBundleId = snap.foregroundApp?.bundleId ?? axScreen?.bundleId;
		const foregroundAppName = snap.foregroundApp?.name ?? axScreen?.appName;
		this.policy.assertAllowed({
			action,
			...(foregroundBundleId === undefined ? {} : { foregroundBundleId }),
			...(foregroundAppName === undefined ? {} : { foregroundAppName }),
			...(request.bundleId === undefined ? {} : { targetBundleId: request.bundleId }),
			...(resolved?.matchedLabel === undefined ? {} : { targetLabel: resolved.matchedLabel }),
			...(request.confirmRisky === undefined ? {} : { confirmRisky: request.confirmRisky }),
		});

		if (guards.pushBanner && resolved !== undefined) {
			const pt = pixelToPoint(resolved.px, snap.scaleFactor);
			if (pt.y < (snap.heightPx / snap.scaleFactor) * 0.22) {
				throw new PhoneGuardError(
					"PUSH_BANNER_BLOCKING",
					"Target falls under an active top push notification banner; dismiss banner or wait before tapping.",
					{ action, targetPointPt: pt },
				);
			}
		}

		const { dryRun } = this.policy;
		let accepted = false;
		try {
			const details: string[] = [];
			if (!dryRun) {
				this.lastObservation = undefined;
				const applied = await dispatch();
				accepted = true;
				if (action === "rotate") details.push(`rotated to ${String(applied)}`);
			}
			const { result, readPending } = dryRun
				? { result: { ok: true, outcome: "dry_run" as const }, readPending: false }
				: await verifyText(request, baseline, () => this.readAx(targetUdid));
			let observation: PhoneObservation | undefined;
			if (request.observeAfter && readPending) {
				details.push("observation skipped: a screen read was still pending at the expectation deadline");
			} else if (request.observeAfter) {
				observation = await this.observe({
					...(targetUdid === undefined ? {} : { udid: targetUdid }),
					includeScreenshot: false,
				});
			}
			return {
				...result,
				action,
				dryRun,
				...(resolved === undefined
					? {}
					: {
							resolvedPointPx: resolved.px,
							resolvedHid: resolved.hid,
							...(resolved.matchedRef === undefined ? {} : { matchedRef: resolved.matchedRef }),
							...(resolved.matchedLabel === undefined ? {} : { matchedLabel: resolved.matchedLabel }),
						}),
				...(details.length === 0 ? {} : { detail: details.join("; ") }),
				...(observation === undefined ? {} : { observation }),
			};
		} catch (error) {
			if (dryRun || (!accepted && error instanceof ToolFailure)) throw error;
			throw unconfirmedDelivery(error);
		}
	}

	async batch(
		steps: readonly PhoneActionRequest[],
		options: { readonly udid?: string; readonly observeAfter?: boolean } = {},
		onResult?: (result: PhoneActionResult) => void,
	): Promise<{
		readonly ok: boolean;
		readonly stoppedAtStep?: number;
		readonly results: readonly PhoneActionResult[];
		readonly observation?: PhoneObservation;
	}> {
		for (const step of steps) validateExpectation(step);
		const results: PhoneActionResult[] = [];
		for (const step of steps) {
			const result = await this.act(step, options.udid);
			results.push(result);
			onResult?.(result);
			if (!result.ok) return { ok: false, results, stoppedAtStep: results.length - 1 };
		}
		const observation = options.observeAfter
			? await this.observe({
					...(options.udid === undefined ? {} : { udid: options.udid }),
					includeScreenshot: false,
				})
			: undefined;
		return {
			ok: true,
			results,
			...(observation === undefined ? {} : { observation }),
		};
	}

	async doctor(): Promise<PhoneDoctorReport> {
		const checks: PhoneDoctorCheck[] = [];
		const agentIphoneOk = await this.agentIphoneProbe.isAvailable();
		checks.push({
			name: "agent-iphone CLI (USB/Wi-Fi CoreDevice iOS 27+)",
			ok: agentIphoneOk,
			detail: agentIphoneOk
				? "agent-iphone installed; device connectivity and input require separate verification"
				: "not installed; install with `cargo install agent-iphone` for physical USB/Wi-Fi CoreDevice iPhone & iPad control",
		});

		const devices = await this.devices();
		const simDevices = devices.filter((d) => d.simulated === true);
		const physicalDevices = devices.filter((d) => d.simulated !== true);
		checks.push({
			name: "xcrun devicectl / simctl (Xcode iPhone & iPad)",
			ok: devices.length > 0,
			detail:
				devices.length > 0
					? `${String(physicalDevices.length)} physical device(s), ${String(simDevices.length)} available simulator(s) (iPhone + iPad)`
					: "no devices returned by xcrun devicectl/simctl",
		});

		const mirroringInstalled =
			process.platform === "darwin" && existsSync("/System/Applications/iPhone Mirroring.app");
		checks.push({
			name: "macOS iPhone Mirroring.app",
			ok: mirroringInstalled,
			detail: mirroringInstalled
				? "installed at /System/Applications/iPhone Mirroring.app (iPhone only; use agent-iphone or simctl for iPad)"
				: "not present on this host",
		});

		const preferredBackend: PhoneTransportKind = this.backend.isMock
			? "mock"
			: agentIphoneOk
				? "agent-iphone"
				: devices.length > 0
					? "simctl"
					: mirroringInstalled
						? "mirroring"
						: "mock";

		return {
			ok: agentIphoneOk || devices.length > 0 || mirroringInstalled || Boolean(this.backend.isMock),
			platform: process.platform,
			preferredBackend,
			checks,
			devices,
		};
	}
}

export function createPhoneClient(options: PhoneClientOptions = {}): PhoneClient {
	return new PhoneClient(options);
}
