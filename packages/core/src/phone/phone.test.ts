import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AgentIphoneCliBackend,
	DeviceCtlSimctlBackend,
	MockPhoneBackend,
	PHONE_HID_MAX,
	PhoneClient,
	PhoneControlLock,
	PhoneControlPolicy,
	PhoneGuardError,
	PhonePolicyError,
	PhoneSelectorError,
	canonicalPhoneAxRole,
	classifyLockFromAx,
	decodeUiAccessibilityTraits,
	deviceClassFromProductType,
	evaluatePhoneGuards,
	findPhoneElements,
	formatSomRef,
	lockStateFromError,
	normalizePhoneActionName,
	parseCoordinateSpace,
	parseDevicectlJson,
	parseLockStateResponse,
	parsePhoneOrientation,
	parsePhoneSelector,
	parseSimctlDevicesJson,
	parseSomRef,
	resolveOnePhoneElement,
	rotateNormalizedForHid,
	toHidPoint,
	toPixelPoint,
	unrotateNormalizedFromHid,
} from "./index.js";
import type {
	PhoneActionRequest,
	PhoneAxElement,
	PhoneAxScreen,
	PhoneOrientation,
	PhoneTextVisibility,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "opencua-phone-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("phone types, iOS 27.3 lockstate, and UIAccessibilityTraits", () => {
	it("classifies iPhone, iPad, Apple TV, Watch, and unknown product types", () => {
		expect(deviceClassFromProductType("iPhone17,1")).toBe("iphone");
		expect(deviceClassFromProductType("iPad16,6")).toBe("ipad");
		expect(deviceClassFromProductType("iPad Pro 13-inch (M5)")).toBe("ipad");
		expect(deviceClassFromProductType("AppleTV14,1")).toBe("apple_tv");
		expect(deviceClassFromProductType("Watch7,5")).toBe("watch");
		expect(deviceClassFromProductType(undefined)).toBe("unknown");
	});

	it("never falls back to PasswordProtected when getlockstate omits passcodeLocked/passcodeRequired/locked", () => {
		expect(parseLockStateResponse({ passcodeLocked: true })).toEqual({ locked: true, source: "getlockstate" });
		expect(parseLockStateResponse({ passcodeRequired: false })).toEqual({ locked: false, source: "getlockstate" });
		expect(parseLockStateResponse({ locked: false })).toEqual({ locked: false, source: "getlockstate" });
		const fallback = parseLockStateResponse({ PasswordProtected: true });
		expect(fallback.locked).toBeNull();
		expect(fallback.source).toBe("unavailable");
		expect(fallback.warning).toContain("PasswordProtected");

		const errState = lockStateFromError("CoreDeviceError (Unimplemented getlockstate action)");
		expect(errState.locked).toBeNull();
		expect(errState.source).toBe("unavailable");
		expect(errState.warning).toContain("Unimplemented getlockstate");
	});

	it("decodes UIAccessibilityTraits bitmasks and maps canonical roles", () => {
		const toggleButton = decodeUiAccessibilityTraits((1n << 0n) | (1n << 53n));
		expect(toggleButton).toEqual(["button", "toggle"]);
		expect(canonicalPhoneAxRole(toggleButton)).toBe("switch");
		expect(canonicalPhoneAxRole(decodeUiAccessibilityTraits(1n << 10n))).toBe("search_field");
		expect(canonicalPhoneAxRole(decodeUiAccessibilityTraits(1n << 24n))).toBe("text_field");
		expect(canonicalPhoneAxRole(decodeUiAccessibilityTraits(1n << 28n))).toBe("tab");
		expect(canonicalPhoneAxRole([], "AXCell")).toBe("cell");
	});

	it("classifies lock state from CoverSheet AX screens", () => {
		const locked = classifyLockFromAx({
			bundleId: "com.apple.springboard.coversheet",
			widthPt: 393,
			heightPt: 852,
			scaleFactor: 3,
			orientation: "portrait",
			elements: [],
		});
		expect(locked).toEqual({ locked: true, source: "ax_coversheet" });
	});
});

describe("phone coordinates, orientations (iPhone & iPad), and SoM refs", () => {
	const orientations: readonly PhoneOrientation[] = [
		"portrait",
		"landscape_right",
		"portrait_upside_down",
		"landscape_left",
	];

	it("round-trips normalized rotation and HID conversion across all 4 orientations for iPhone and iPad", () => {
		const geometries = [
			{ widthPx: 1179, heightPx: 2556, scaleFactor: 3 },
			{ widthPx: 2064, heightPx: 2752, scaleFactor: 2 },
		];
		for (const base of geometries) {
			for (const orientation of orientations) {
				const geom = { ...base, orientation };
				const samples = [
					[0.15, 0.25],
					[0.5, 0.5],
					[0.82, 0.71],
				] as const;
				for (const [nx, ny] of samples) {
					const rot = rotateNormalizedForHid(nx, ny, orientation);
					const unrot = unrotateNormalizedFromHid(rot.x, rot.y, orientation);
					expect(Math.abs(unrot.x - nx)).toBeLessThan(1e-9);
					expect(Math.abs(unrot.y - ny)).toBeLessThan(1e-9);

					const hid = toHidPoint(nx, ny, "normalized", geom);
					expect(hid.x).toBeGreaterThanOrEqual(0);
					expect(hid.x).toBeLessThanOrEqual(PHONE_HID_MAX);
					const backPx = toPixelPoint(hid.x, hid.y, "hid", geom);
					expect(Math.abs(backPx.x - nx * geom.widthPx)).toBeLessThan(1.5);
					expect(Math.abs(backPx.y - ny * geom.heightPx)).toBeLessThan(1.5);
				}
			}
		}
	});

	it("converts point, pixel, and SoM refs accurately and rejects invalid inputs", () => {
		expect(parseCoordinateSpace("px")).toBe("pixel");
		expect(parseCoordinateSpace("pt")).toBe("point");
		expect(parseCoordinateSpace("norm")).toBe("normalized");
		expect(parseCoordinateSpace("hid")).toBe("hid");
		expect(() => parseCoordinateSpace("bogus")).toThrow(RangeError);

		expect(formatSomRef(4)).toEqual({ ref: "@e4", badge: "0004" });
		expect(parseSomRef("@e12")).toBe(12);
		expect(parseSomRef("e3")).toBe(3);
		expect(parseSomRef("0007")).toBe(7);
		expect(parseSomRef("Settings")).toBeUndefined();
		expect(parsePhoneOrientation("rot270")).toBe("landscape_left");
	});
});

describe("phone accessibility selector engine", () => {
	const sampleElements: readonly PhoneAxElement[] = [
		{
			index: 0,
			role: "cell",
			label: "Wi-Fi",
			identifier: "wifi-cell",
			frame: { x: 0, y: 100, width: 393, height: 60 },
			traits: [],
			enabled: true,
			focused: false,
			selected: false,
			actionable: false,
		},
		{
			index: 1,
			role: "switch",
			label: "Wi-Fi, On",
			value: "1",
			identifier: "wifi-switch",
			frame: { x: 320, y: 115, width: 52, height: 30 },
			traits: ["toggle", "button"],
			enabled: true,
			focused: false,
			selected: true,
			actionable: true,
		},
		{
			index: 2,
			role: "button",
			label: "설정".normalize("NFD"),
			identifier: "settings-ko",
			frame: { x: 20, y: 200, width: 120, height: 44 },
			traits: ["button"],
			enabled: true,
			focused: false,
			selected: false,
			actionable: true,
		},
		{
			index: 3,
			role: "button",
			label: "Item 42",
			frame: { x: 20, y: 260, width: 120, height: 44 },
			traits: ["button"],
			enabled: false,
			focused: false,
			selected: false,
			actionable: true,
		},
	];

	it("matches exact first-segment, substring, regex, Unicode NFC Korean, within, and JSON selectors", () => {
		expect(resolveOnePhoneElement(sampleElements, 'label="Wi-Fi"').index).toBe(1);
		expect(findPhoneElements(sampleElements, 'label~="wi" role=switch')).toHaveLength(1);
		expect(findPhoneElements(sampleElements, "label/^Item \\d+$/ enabled=false")[0]?.index).toBe(3);
		expect(findPhoneElements(sampleElements, "설정".normalize("NFC"))[0]?.index).toBe(2);
		expect(findPhoneElements(sampleElements, 'within="role=cell" role=switch')[0]?.index).toBe(1);
		expect(
			findPhoneElements(sampleElements, parsePhoneSelector({ label_contains: "Item", index: 0 }))[0]?.index,
		).toBe(3);
	});

	it("throws typed selector errors on missing, ambiguous, or invalid queries", () => {
		expect(() => resolveOnePhoneElement(sampleElements, "Nonexistent")).toThrow(PhoneSelectorError);
		expect(() => resolveOnePhoneElement(sampleElements, "role=button")).toThrow(PhoneSelectorError);
		expect(() => parsePhoneSelector("")).toThrow(PhoneSelectorError);
		expect(() => parsePhoneSelector("label/[unclosed/")).toThrow(PhoneSelectorError);
	});
});

describe("phone safety policy, cooperative control lock, and guards", () => {
	it("enforces read-only default, pause, sensitive financial apps, risky labels, and rate limiting", () => {
		const readOnly = new PhoneControlPolicy({ allowControl: false });
		expect(() => readOnly.assertAllowed({ action: "observe" })).not.toThrow();
		expect(() => readOnly.assertAllowed({ action: "tap" })).toThrow(PhonePolicyError);
		expect(normalizePhoneActionName("type")).toBe("type_text");

		let clock = 1_000;
		const policy = new PhoneControlPolicy({
			allowControl: true,
			minActionIntervalMs: 250,
			now: () => clock,
		});

		policy.pause("human typing");
		expect(() => policy.assertAllowed({ action: "tap" })).toThrow(/PAUSED_BY_HUMAN|paused/i);
		policy.resume();

		expect(() => policy.assertAllowed({ action: "launch_app", targetBundleId: "viva.republica.toss" })).toThrow(
			PhonePolicyError,
		);
		expect(() => policy.assertAllowed({ action: "tap", foregroundAppName: "카카오뱅크" })).toThrow(PhonePolicyError);
		expect(() => policy.assertAllowed({ action: "home", foregroundAppName: "카카오뱅크" })).not.toThrow();

		const prevStrict = process.env["OPENCUA_PHONE_STRICT_BLOCK"];
		process.env["OPENCUA_PHONE_STRICT_BLOCK"] = "on";
		try {
			const strictPolicy = new PhoneControlPolicy({ allowControl: true });
			expect(strictPolicy.strictBlock).toBe(true);
			expect(() => strictPolicy.assertAllowed({ action: "home", foregroundAppName: "카카오뱅크" })).toThrow(
				PhonePolicyError,
			);
		} finally {
			if (prevStrict === undefined) Reflect.deleteProperty(process.env, "OPENCUA_PHONE_STRICT_BLOCK");
			else process.env["OPENCUA_PHONE_STRICT_BLOCK"] = prevStrict;
		}

		clock += 300;
		expect(() => policy.assertAllowed({ action: "tap", targetLabel: "결제하기" })).toThrow(PhonePolicyError);
		expect(() => policy.assertAllowed({ action: "tap", targetLabel: "결제하기", confirmRisky: true })).not.toThrow();

		expect(() => policy.assertAllowed({ action: "tap" })).toThrow(PhonePolicyError);
		clock += 300;
		expect(() => policy.assertAllowed({ action: "tap" })).not.toThrow();
	});

	it("manages cooperative lease ownership with hashed sessionKey never exposed", () => {
		const leasePath = join(makeTempDir(), "lease.json");
		let nowSec = 10_000;
		const lock = new PhoneControlLock({ leasePath, now: () => nowSec });

		const acq = lock.acquire({ sessionKey: "secret-a", owner: "agent-a", reason: "qa", ttlSeconds: 60 });
		expect(acq.ok).toBe(true);
		expect(acq.controlLock?.mine).toBe(true);
		expect(JSON.stringify(acq)).not.toContain("secret-a");

		const conflict = lock.acquire({ sessionKey: "secret-b", owner: "agent-b" });
		expect(conflict.ok).toBe(false);
		expect(conflict.controlLock?.mine).toBe(false);

		const renewed = lock.renew({ sessionKey: "secret-a", ttlSeconds: 120 });
		expect(renewed.ok).toBe(true);
		expect(renewed.controlLock?.expiresAt).toBe(10_120);

		const wrongRelease = lock.release("secret-b");
		expect(wrongRelease.ok).toBe(false);

		nowSec = 10_200;
		expect(lock.status("secret-a").controlLock).toBeNull();
	});

	it("blocks taps on incoming calls, top push banners, and stale observation IDs", async () => {
		const mock = new MockPhoneBackend({ deviceClass: "ipad" });
		const client = new PhoneClient({ backend: mock, allowControl: true });

		const firstObs = await client.observe();
		expect(firstObs.deviceClass).toBe("ipad");
		expect(firstObs.widthPt).toBe(1032);
		expect(firstObs.elements.length).toBeGreaterThan(3);

		const secondObs = await client.observe();
		await expect(
			client.act({ action: "tap", target: "@e1", expectedObservationId: firstObs.observationId }),
		).rejects.toThrow(PhoneGuardError);

		mock.setSimulatedState({ incomingCall: true });
		await client.observe();
		await expect(client.act({ action: "tap", target: "General" })).rejects.toThrow(PhoneGuardError);

		mock.setSimulatedState({ incomingCall: false, pushBanner: true });
		const bannerObs = await client.observe();
		expect(bannerObs.guards.pushBanner).toBe(true);
		await expect(client.act({ action: "tap", x: 100, y: 40, coordSpace: "point" })).rejects.toThrow(PhoneGuardError);

		mock.setSimulatedState({ pushBanner: false });
		await client.observe();
		const rot = await client.act({ action: "rotate", direction: "landscape_left", observeAfter: true });
		expect(rot.ok).toBe(true);
		expect(rot.observation?.orientation).toBe("landscape_left");
		expect(rot.observation?.widthPt).toBe(1376);
		expect(secondObs.observationId).not.toBe(firstObs.observationId);
	});
});

describe("devicectl, simctl, and agent-iphone CLI backend parsers", () => {
	it("distinguishes a changed switch from a successful transport with unchanged text", async () => {
		const backend = new MockPhoneBackend();
		const client = new PhoneClient({ backend, allowControl: true });
		const action = { action: "tap", target: "role=switch", expectText: "Wi-Fi, Off", expectTimeoutMs: 0 };
		expect(await client.act(action)).toMatchObject({ ok: true, outcome: "verified" });
		const steps = [{ action: "home", expectText: "About", expectTimeoutMs: 0 }, { action: "rotate" }];
		expect(await client.batch(steps)).toMatchObject({ ok: false, stoppedAtStep: 0, results: [{ outcome: "sent" }] });
		expect(backend.recordedActions).toHaveLength(2);
	});

	it("never sends input on invalid expectations or reports simulated actions as verified", async () => {
		const backend = new MockPhoneBackend();
		const dry = new PhoneClient({ backend, allowControl: true, dryRun: true });
		expect((await dry.act({ action: "home", expectText: "About" })).outcome).toBe("dry_run");
		const client = new PhoneClient({ backend, allowControl: true });
		for (const bad of [{ expectText: " " }, { expectTimeoutMs: -1 }]) {
			await expect(client.batch([{ action: "home" }, { action: "tap", ...bad }])).rejects.toThrow(
				PhoneSelectorError,
			);
		}
		expect(backend.recordedActions).toEqual([]);
	});

	it("reports a lost readback without repeating a delivered tap or running the next step", async () => {
		const backend = new MockPhoneBackend();
		const read = backend.readAxScreen.bind(backend);
		backend.readAxScreen = async () => {
			if (backend.recordedActions.length) throw new Error("Disconnected");
			return read();
		};
		const client = new PhoneClient({ backend, allowControl: true });
		const result = await client.batch([
			{ action: "tap", target: "role=switch", expectText: "Off" },
			{ action: "home" },
		]);
		expect(result).toMatchObject({
			ok: false,
			stoppedAtStep: 0,
			results: [{ outcome: "sent", expectation: { after: "screen_unreadable" } }],
		});
		expect(backend.recordedActions).toHaveLength(1);
	});

	it("refuses a blind tap if neither the snapshot nor accessibility identifies the foreground app", async () => {
		const backend = new MockPhoneBackend();
		const { foregroundApp: _, ...snapshot } = await backend.getSnapshot();
		backend.getSnapshot = async () => snapshot;
		backend.readAxScreen = async () => {
			throw new Error("AX unavailable");
		};
		const client = new PhoneClient({ backend, allowControl: true });
		await expect(client.act({ action: "tap", x: 100, y: 400 })).rejects.toThrow("AX unavailable");
		expect(backend.recordedActions).toEqual([]);
	});

	it("sends a coordinate action when the screen cannot be read but still refuses a selector", async () => {
		const backend = new MockPhoneBackend();
		backend.readAxScreen = async () => {
			throw new Error("AX unavailable");
		};
		const client = new PhoneClient({ backend, allowControl: true });
		const unreadable: PhoneTextVisibility = "screen_unreadable";
		await expect(client.act({ action: "tap", target: "General" })).rejects.toThrow("AX unavailable");
		expect(backend.recordedActions).toEqual([]);

		expect(await client.act({ action: "tap", x: 100, y: 400 })).toMatchObject({ ok: true, outcome: "sent" });
		expect(await client.act({ action: "tap", x: 100, y: 400, expectText: "Off" })).toMatchObject({
			ok: false,
			outcome: "sent",
			expectation: { before: unreadable, after: unreadable },
		});
		expect(backend.recordedActions).toHaveLength(2);
	});

	it("keeps the observed incoming-call guard when the fresh baseline read fails", async () => {
		const backend = new MockPhoneBackend();
		backend.setSimulatedState({ incomingCall: true });
		const client = new PhoneClient({ backend, allowControl: true });
		await client.observe();
		backend.readAxScreen = async () => {
			throw new Error("AX unavailable");
		};
		await expect(client.act({ action: "tap", x: 100, y: 400, expectText: "Off" })).rejects.toThrow(PhoneGuardError);
		expect(backend.recordedActions).toEqual([]);
	});

	it("keeps the observation usable after a request with missing or invalid fields", async () => {
		const backend = new MockPhoneBackend();
		const client = new PhoneClient({ backend, allowControl: true });
		const { observationId } = await client.observe();
		const invalid: readonly PhoneActionRequest[] = [
			{ action: "tap" },
			{ action: "drag", fromX: 1, fromY: 1, toX: 2 },
			{ action: "drag", fromX: Number.NaN, fromY: 1, toX: 2, toY: 2 },
			{ action: "type_text" },
			{ action: "press_key" },
			{ action: "launch_app" },
			{ action: "terminate_app" },
			{ action: "open_url" },
			{ action: "unknown" },
		];
		for (const request of invalid) {
			await expect(client.act(request)).rejects.toThrow();
			expect((await client.status()).lastObservationId).toBe(observationId);
		}
		expect(backend.recordedActions).toEqual([]);
		await client.act({ action: "tap", target: "@e3", expectedObservationId: observationId });
		expect(backend.recordedActions).toHaveLength(1);
	});

	it("never verifies text whose screen or frame coordinates are not finite", async () => {
		const malformed: ReadonlyArray<(screen: PhoneAxScreen) => PhoneAxScreen> = [
			(screen) => ({ ...screen, widthPt: Number.NaN }),
			(screen) => ({ ...screen, heightPt: Number.POSITIVE_INFINITY }),
			...(["x", "y", "width", "height"] as const).map((key) => (screen: PhoneAxScreen) => ({
				...screen,
				elements: screen.elements.map((el) => ({ ...el, frame: { ...el.frame, [key]: Number.NaN } })),
			})),
		];
		for (const corrupt of malformed) {
			const backend = new MockPhoneBackend();
			const read = backend.readAxScreen.bind(backend);
			backend.readAxScreen = async () => (backend.recordedActions.length ? corrupt(await read()) : read());
			const client = new PhoneClient({ backend, allowControl: true });
			const action = { action: "tap", target: "role=switch", expectText: "Off", expectTimeoutMs: 0 };
			expect(await client.act(action)).toMatchObject({
				ok: false,
				outcome: "sent",
				expectation: { before: "not_visible", after: "screen_unreadable" },
			});
		}
	});

	it("stops at the expectation deadline on a hung read and sends nothing when that read settles later", async () => {
		const backend = new MockPhoneBackend();
		const read = backend.readAxScreen.bind(backend);
		const hung = Promise.withResolvers<PhoneAxScreen>();
		backend.readAxScreen = () => (backend.recordedActions.length ? hung.promise : read());
		const client = new PhoneClient({ backend, allowControl: true });
		const result = await client.batch([
			{ action: "tap", target: "role=switch", expectText: "Off", expectTimeoutMs: 0, observeAfter: true },
			{ action: "home" },
		]);
		expect(result).toMatchObject({
			ok: false,
			stoppedAtStep: 0,
			results: [{ outcome: "sent", expectation: { before: "not_visible", after: "screen_unreadable" } }],
		});
		expect(result.results[0]?.observation).toBeUndefined();

		hung.resolve(await read());
		await hung.promise;
		expect(backend.recordedActions).toHaveLength(1);
		expect((await client.status()).lastObservationId).toBeUndefined();
	});

	it("routes explicit transports to agent-iphone without changing the read-only default", async () => {
		for (const transport of ["wifi", "usb"] as const) {
			const calls: string[][] = [];
			const client = new PhoneClient({
				transport,
				exec: async (_, args) => {
					calls.push([...args]);
					return { stdout: "{}", stderr: "" };
				},
			});
			await client.readAx();
			expect(calls).toEqual([["--transport", transport, "read"]]);
			await expect(client.act({ action: "home" })).rejects.toThrow(PhonePolicyError);
			expect(calls.flat()).not.toContain("--allow-control");
		}
	});

	it("parses physical iPhones/iPads from devicectl JSON and simulators from simctl JSON", () => {
		const physical = parseDevicectlJson(
			JSON.stringify({
				result: {
					devices: [
						{
							identifier: "A1",
							deviceProperties: { name: "Minseo iPad Pro", osVersionNumber: "27.2" },
							hardwareProperties: { productType: "iPad16,6", udid: "UDID-IPAD-1", reality: "physical" },
							connectionProperties: {
								tunnelState: "connected",
								transportType: "localNetwork",
								pairingState: "paired",
							},
						},
						{
							identifier: "S1",
							hardwareProperties: { productType: "iPhone18,1", udid: "SIM-1", reality: "simulated" },
						},
					],
				},
			}),
		);
		expect(physical).toHaveLength(1);
		expect(physical[0]).toMatchObject({
			udid: "UDID-IPAD-1",
			deviceClass: "ipad",
			transport: "wifi",
			state: "connected",
			simulated: false,
		});

		const sims = parseSimctlDevicesJson(
			JSON.stringify({
				devices: {
					"com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
						{ udid: "U1", name: "iPhone 18 Pro", state: "Booted", isAvailable: true },
						{ udid: "U2", name: "iPad Pro 13-inch (M5)", state: "Shutdown", isAvailable: true },
						{ udid: "U3", name: "Apple Watch Ultra", state: "Shutdown", isAvailable: true },
					],
				},
			}),
		);
		expect(sims).toHaveLength(2);
		expect(sims.map((d) => d.deviceClass)).toEqual(["iphone", "ipad"]);
		expect(sims[0]?.iosVersion).toBe("27.0");
	});

	it("bridges AgentIphoneCliBackend commands cleanly with injected exec", async () => {
		const calls: Array<{ cmd: string; args: readonly string[] }> = [];
		const backend = new AgentIphoneCliBackend({
			binary: "agent-iphone",
			udid: "UDID-REAL-1",
			allowControl: true,
			exec: async (cmd, args) => {
				calls.push({ cmd, args });
				if (args.includes("devices")) {
					return {
						stdout: JSON.stringify({
							devices: [
								{
									udid: "UDID-REAL-1",
									name: "iPad mini",
									product_type: "iPad16,2",
									transport: "usb",
									paired: true,
								},
								{ udid: "saved", transport: "wifi", paired: true, connection_type: "Wi-Fi (saved)" },
							],
						}),
						stderr: "",
					};
				}
				return { stdout: "{}", stderr: "" };
			},
		});

		const devices = await backend.listDevices();
		expect(devices[0]?.deviceClass).toBe("ipad");
		expect(devices[0]?.state).toBe("connected");
		expect(devices[1]?.state).toBe("paired");
		await backend.tap(32000, 16000);
		expect(calls[1]?.args).toEqual([
			"--allow-control",
			"--udid",
			"UDID-REAL-1",
			"tap",
			"--x",
			"32000",
			"--y",
			"16000",
			"--coord-space",
			"hid",
		]);

		const simBackend = new DeviceCtlSimctlBackend({
			exec: async () => ({ stdout: JSON.stringify({ devices: {} }), stderr: "" }),
		});
		expect(await simBackend.listDevices()).toEqual([]);
		expect(evaluatePhoneGuards(undefined).incomingCall).toBe(false);
	});
});
