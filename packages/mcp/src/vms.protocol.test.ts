import { afterEach, describe, expect, it } from "bun:test";
import { type TopLevelWindow, detectVirtualMachines, vmCliCapabilities } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const UTM = "/Applications/UTM.app/Contents/MacOS/UTM";
const QEMU =
	"/Applications/UTM.app/Contents/XPCServices/QEMUHelper.xpc/Contents/MacOS/QEMULauncher.app/Contents/MacOS/QEMULauncher";
const DOCKER = "/Applications/Docker.app/Contents/MacOS/com.docker.virtualization";

function window(id: number, ownerPid: number, ownerName: string, title: string): TopLevelWindow {
	return { id, ownerPid, ownerName, title, bounds: { x: 0, y: 0, width: 1024, height: 768 } };
}

const WINDOWS: readonly TopLevelWindow[] = [
	window(11, 500, "UTM", "UTM"),
	window(12, 500, "UTM", "Ubuntu 24.04"),
	window(41936, 18480, "Code", "vm.ts"),
];

async function setup() {
	const harness = await createHarness(undefined, async () => WINDOWS, undefined, {
		serverOptions: {
			toolset: "full",
			vms: {
				detect: (windows) =>
					detectVirtualMachines(
						[
							{ pid: 500, ppid: 1, executable: UTM, args: UTM },
							{ pid: 520, ppid: 510, executable: QEMU, args: `${QEMU} -name Ubuntu 24.04 -smp 4` },
							{ pid: 1354, ppid: 1, executable: DOCKER, args: DOCKER },
						],
						windows,
					),
				cli: () => vmCliCapabilities((command) => (command === "docker" ? "/usr/local/bin/docker" : undefined)),
			},
		},
	});
	closeHarness = harness.close;
	return harness;
}

describe("list_windows #given a virtual machine shown in a window and one with none #when listed #then the guest's window is marked and each guest says how it is driven", () => {
	it("marks the window that shows the guest, and no other window of the VM app", async () => {
		const harness = await setup();

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload["windows"]).toMatchObject([
			{ window_id: 11, app: "UTM" },
			{ window_id: 12, app: "UTM", vm: "utm" },
			{ window_id: 41936, app: "Code" },
		]);
		expect(JSON.stringify(payload["windows"]).split('"vm"').length - 1).toBe(1);
	});

	it("lists the guests with their tool, name and drive, and says a guest has no accessibility", async () => {
		const harness = await setup();

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload["vms"]).toEqual([
			{ tool: "utm", name: "Ubuntu 24.04", pid: 520, drive: "window", window_ids: [12] },
			{ tool: "docker", name: "Docker Desktop", pid: 1354, drive: "cli" },
		]);
		expect(payload["vm_note"]).toContain("no accessibility");
	});
});

describe("get_capabilities #given running virtual machines #when asked #then it lists them and what each tool's CLI allows on this Mac", () => {
	it("reports the guests, that guests have no accessibility, and each CLI with whether it is installed", async () => {
		const harness = await setup();

		const vms = jsonPayload(await harness.client.callTool({ name: "get_capabilities", arguments: {} }))["vms"];

		expect(vms).toMatchObject({
			running: [
				{ tool: "utm", drive: "window", window_ids: [12] },
				{ tool: "docker", drive: "cli" },
			],
			drive: { guest_accessibility: false },
		});
		expect(vms).toMatchObject({
			cli: expect.arrayContaining([
				expect.objectContaining({
					command: "docker",
					installed: "/usr/local/bin/docker",
					allows: ["list", "lifecycle", "exec"],
				}),
				expect.objectContaining({ command: "utmctl", installed: false, notes: expect.any(String) }),
				// Not installed and no Parallels guest running: its preconditions are left out.
				{
					tool: "parallels",
					command: "prlctl",
					installed: false,
					allows: ["list", "lifecycle", "screenshot", "keys", "exec"],
				},
			]),
		});
	});
});
