/* CLI command group for iPhone and iPad control, adapted from minpeter/agent-iphone v0.2.0 (MIT License). */

import type { PhoneActionRequest, PhoneClient, PhoneCoordinateSpace, PhoneOrientation } from "@opencua/core";
import type { Command } from "commander";

export interface PhoneCommandGlobalOptions {
	readonly udid?: string;
	readonly mock?: boolean;
	readonly deviceClass?: "iphone" | "ipad";
	readonly backend?: "auto" | "agent-iphone" | "simctl" | "mock";
	readonly transport?: "auto" | "usb" | "wifi" | "tunneld";
	readonly wifiHost?: string;
	readonly wifiPort?: number;
	readonly allowControl?: boolean;
	readonly dryRun?: boolean;
	readonly json?: boolean;
}

export interface PhoneCommandDeps {
	readonly writeOut?: (text: string) => void;
	readonly writeErr?: (text: string) => void;
	readonly createClient?: (opts: PhoneCommandGlobalOptions) => PhoneClient | Promise<PhoneClient>;
}

async function defaultCreatePhoneClient(opts: PhoneCommandGlobalOptions): Promise<PhoneClient> {
	const { AgentIphoneCliBackend, DeviceCtlSimctlBackend, MockPhoneBackend, PhoneClient } = await import(
		"@opencua/core"
	);
	const backendChoice =
		opts.mock === true
			? "mock"
			: opts.backend !== undefined && opts.backend !== "auto"
				? opts.backend
				: opts.wifiHost !== undefined
					? "agent-iphone"
					: "auto";
	const agentIphone = new AgentIphoneCliBackend({
		...(opts.udid === undefined ? {} : { udid: opts.udid }),
		...(opts.transport === undefined ? {} : { transport: opts.transport }),
		...(opts.wifiHost === undefined ? {} : { wifiHost: opts.wifiHost }),
		...(opts.wifiPort === undefined ? {} : { wifiPort: opts.wifiPort }),
		...(opts.allowControl === undefined ? {} : { allowControl: opts.allowControl }),
	});
	const backend =
		backendChoice === "mock"
			? new MockPhoneBackend({
					...(opts.deviceClass === undefined ? {} : { deviceClass: opts.deviceClass }),
					...(opts.udid === undefined ? {} : { udid: opts.udid }),
				})
			: backendChoice === "agent-iphone" || (backendChoice === "auto" && (await agentIphone.isAvailable()))
				? agentIphone
				: new DeviceCtlSimctlBackend({
						...(opts.udid === undefined ? {} : { udid: opts.udid }),
					});

	return new PhoneClient({
		backend,
		...(opts.udid === undefined ? {} : { udid: opts.udid }),
		...(opts.allowControl === undefined ? {} : { allowControl: opts.allowControl }),
		...(opts.dryRun === undefined ? {} : { dryRun: opts.dryRun }),
	});
}

export function registerPhoneCommands(program: Command, deps: PhoneCommandDeps = {}): Command {
	const writeOut = deps.writeOut ?? ((text: string) => process.stdout.write(`${text}\n`));
	const createClient = deps.createClient ?? defaultCreatePhoneClient;

	const phone = program
		.command("phone")
		.description("Observe and control a physical or simulated iPhone or iPad (adapted from agent-iphone)")
		.option("--udid <udid>", "Target iPhone/iPad UDID")
		.option("--mock", "Use deterministic in-memory mock iPhone/iPad backend")
		.option("--device-class <class>", "Mock device profile: iphone or ipad", "iphone")
		.option("--backend <backend>", "Backend: auto, agent-iphone, simctl, mock", "auto")
		.option("--transport <transport>", "CoreDevice transport: auto, usb, wifi, tunneld")
		.option("--wifi-host <ip>", "Direct Wi-Fi iPhone/iPad IP address")
		.option("--wifi-port <port>", "Direct Wi-Fi RemotePairing port (default: 49152)", Number)
		.option("--allow-control", "Explicitly authorize mutating iPhone/iPad actions (default: read-only)")
		.option("--dry-run", "Validate actions and policy without sending HID events")
		.option("--json", "Emit JSON output");

	const optsOf = (): PhoneCommandGlobalOptions => {
		const local = phone.opts<PhoneCommandGlobalOptions>();
		const root = program.opts<{ json?: boolean }>();
		return {
			...local,
			...(local.json === true || root.json === true ? { json: true } : {}),
		};
	};

	const emit = (value: unknown, pretty?: string): void => {
		if (optsOf().json === true || pretty === undefined) {
			writeOut(JSON.stringify(value, null, 2));
		} else {
			writeOut(pretty);
		}
	};

	phone
		.command("devices")
		.description("List discovered physical and simulated iPhones and iPads")
		.action(async () => {
			const client = await createClient(optsOf());
			const devices = await client.devices();
			const lines = devices.map(
				(d) =>
					`${d.deviceClass.padEnd(7)} ${d.state.padEnd(10)} ${d.transport.padEnd(12)} ${d.name} (${d.udid})${d.iosVersion ? ` iOS ${d.iosVersion}` : ""}`,
			);
			emit(
				{ ok: true, count: devices.length, devices },
				lines.length === 0 ? "No iPhone or iPad devices discovered." : lines.join("\n"),
			);
		});

	phone
		.command("status")
		.description("Inspect connected iPhone or iPad status and safe lock state")
		.action(async () => {
			const client = await createClient(optsOf());
			const status = await client.status();
			emit(
				status,
				`${status.name} [${status.deviceClass}] (${status.udid}) — ${status.widthPt}x${status.heightPt}pt @${status.scaleFactor}x ${status.orientation}, locked=${String(status.lockState.locked)} (${status.lockState.source}), control=${String(status.controlEnabled)}`,
			);
		});

	phone
		.command("observe")
		.description("Capture screen and extract @e1..@eN Set-of-Mark targets and guard alerts")
		.option("--no-screenshot", "Omit screenshot bytes")
		.action(async (cmdOpts: { screenshot?: boolean }) => {
			const client = await createClient(optsOf());
			const obs = await client.observe({ includeScreenshot: cmdOpts.screenshot !== false });
			const summary = [
				`observation_id: ${obs.observationId}`,
				`device: ${obs.deviceClass} (${obs.udid}) ${obs.widthPt}x${obs.heightPt}pt ${obs.orientation}`,
				`elements (${obs.elements.length}):`,
				...obs.elements.map(
					(e) => `  ${e.ref} [${e.badge}] ${e.role} "${e.label}" @ (${e.centerPt.x},${e.centerPt.y})`,
				),
			].join("\n");
			const { screenshotBase64: _img, ...jsonPayload } = obs;
			emit(jsonPayload, summary);
		});

	phone
		.command("find <selector>")
		.description("Find elements using agent-iphone selector syntax (e.g. 'label~=\"Wi\" role=switch')")
		.action(async (selector: string) => {
			const client = await createClient(optsOf());
			const matches = await client.find(selector);
			emit(
				{ ok: true, count: matches.length, matches },
				matches.length === 0
					? "No matching elements."
					: matches.map((m) => `[${m.index}] ${m.role} "${m.label ?? ""}"`).join("\n"),
			);
		});

	phone
		.command("tap [target]")
		.description("Tap an @eN ref, accessibility selector, or --x/--y coordinates")
		.option("--x <x>", "X coordinate", Number)
		.option("--y <y>", "Y coordinate", Number)
		.option("--coord-space <space>", "pixel, point, normalized, or hid", "pixel")
		.option("--confirm-risky", "Confirm risky action label")
		.option("--observe-after", "Re-observe after tapping")
		.option("--expect-text <text>", "Check for visible text after tapping without repeating input")
		.option("--expect-timeout-ms <ms>", "Limit the wait for text", Number)
		.action(
			async (
				target: string | undefined,
				cmdOpts: {
					x?: number;
					y?: number;
					coordSpace?: PhoneCoordinateSpace;
					confirmRisky?: boolean;
					observeAfter?: boolean;
					expectText?: string;
					expectTimeoutMs?: number;
				},
			) => {
				const client = await createClient(optsOf());
				if (target !== undefined && /^@?e\d+$/i.test(target.trim())) {
					await client.observe({ includeScreenshot: false });
				}
				const req: PhoneActionRequest = {
					action: "tap",
					...(target === undefined ? {} : { target }),
					...(cmdOpts.x === undefined ? {} : { x: cmdOpts.x }),
					...(cmdOpts.y === undefined ? {} : { y: cmdOpts.y }),
					...(cmdOpts.coordSpace === undefined ? {} : { coordSpace: cmdOpts.coordSpace }),
					...(cmdOpts.confirmRisky === true ? { confirmRisky: true } : {}),
					...(cmdOpts.observeAfter === true ? { observeAfter: true } : {}),
					...(cmdOpts.expectText === undefined ? {} : { expectText: cmdOpts.expectText }),
					...(cmdOpts.expectTimeoutMs === undefined ? {} : { expectTimeoutMs: cmdOpts.expectTimeoutMs }),
				};
				const result = await client.act(req);
				emit(result);
			},
		);

	phone
		.command("swipe <direction>")
		.description("Swipe up, down, left, or right")
		.option("--distance <ratio>", "Normalized swipe distance (0.1..0.8)", Number)
		.action(async (direction: "up" | "down" | "left" | "right", cmdOpts: { distance?: number }) => {
			const client = await createClient(optsOf());
			const result = await client.act({
				action: "swipe",
				direction,
				...(cmdOpts.distance === undefined ? {} : { distance: cmdOpts.distance }),
			});
			emit(result);
		});

	phone
		.command("type <text>")
		.description("Type text into the focused iPhone/iPad field")
		.option("--clear", "Clear existing text before typing")
		.option("--submit", "Submit after typing")
		.action(async (text: string, cmdOpts: { clear?: boolean; submit?: boolean }) => {
			const client = await createClient(optsOf());
			const result = await client.act({
				action: "type_text",
				text,
				...(cmdOpts.clear === true ? { clear: true } : {}),
				...(cmdOpts.submit === true ? { submit: true } : {}),
			});
			emit(result);
		});

	phone
		.command("home")
		.description("Press Home on the iPhone or iPad")
		.action(async () => {
			const client = await createClient(optsOf());
			emit(await client.act({ action: "home" }));
		});

	phone
		.command("rotate <orientation>")
		.description("Rotate iPhone or iPad (portrait, landscape_right, portrait_upside_down, landscape_left)")
		.action(async (orientation: PhoneOrientation) => {
			const client = await createClient(optsOf());
			emit(await client.act({ action: "rotate", direction: orientation }));
		});

	phone
		.command("launch <bundleId>")
		.description("Launch an iOS/iPadOS app by bundle identifier")
		.action(async (bundleId: string) => {
			const client = await createClient(optsOf());
			emit(await client.act({ action: "launch_app", bundleId }));
		});

	phone
		.command("terminate <bundleId>")
		.description("Terminate an iOS/iPadOS app by bundle identifier")
		.action(async (bundleId: string) => {
			const client = await createClient(optsOf());
			emit(await client.act({ action: "terminate_app", bundleId }));
		});

	phone
		.command("lock <op>")
		.description("Manage cooperative phone control lock: status, acquire, renew, release")
		.option("--session-key <key>", "Private session key (hashed with SHA-256)")
		.option("--owner <name>", "Lock owner name")
		.option("--reason <reason>", "Lock reason")
		.option("--ttl <seconds>", "Lock TTL in seconds", Number)
		.option("--force", "Force release lock")
		.action(
			async (
				op: "status" | "acquire" | "renew" | "release",
				cmdOpts: { sessionKey?: string; owner?: string; reason?: string; ttl?: number; force?: boolean },
			) => {
				const client = await createClient(optsOf());
				emit(
					client.controlLock({
						op,
						...(cmdOpts.sessionKey === undefined ? {} : { sessionKey: cmdOpts.sessionKey }),
						...(cmdOpts.owner === undefined ? {} : { owner: cmdOpts.owner }),
						...(cmdOpts.reason === undefined ? {} : { reason: cmdOpts.reason }),
						...(cmdOpts.ttl === undefined ? {} : { ttlSeconds: cmdOpts.ttl }),
						...(cmdOpts.force === true ? { force: true } : {}),
					}),
				);
			},
		);

	phone
		.command("doctor")
		.description("Check iPhone and iPad control readiness (agent-iphone, devicectl/simctl, iPhone Mirroring)")
		.action(async () => {
			const client = await createClient(optsOf());
			const report = await client.doctor();
			const lines = [
				`phone doctor (preferred backend: ${report.preferredBackend})`,
				...report.checks.map((c) => `  ${c.ok ? "ok  " : "warn"}  ${c.name}: ${c.detail}`),
			];
			emit(report, lines.join("\n"));
		});

	return phone;
}
