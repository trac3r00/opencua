import type { DetectedVm, TopLevelWindow, VmCliCapability } from "@opencua/core";
import { readVirtualMachines, readVmCliCapabilities } from "@opencua/core";

/** Where running virtual machines and the VM tools' CLIs are read from; tests inject fakes so no process is listed. */
export interface VmAccess {
	readonly detect: (windows: readonly TopLevelWindow[]) => readonly DetectedVm[];
	readonly cli: () => readonly VmCliCapability[];
}

export const nativeVmAccess: VmAccess = { detect: readVirtualMachines, cli: readVmCliCapabilities };

/** How a window that shows a virtual machine is driven: the guest has no accessibility tree on the host. */
export const VM_NOTE =
	"vm: the window shows a virtual machine's display. The guest has no accessibility on this Mac: observe it with get_app_state profile visual (pixels; analyze_screen reads its text), click by x,y on that screenshot, and type with type_text or press_keys to that window_id. Its toolbar is the host app's and has elements as usual. A vm with drive cli has no window: only its tool's CLI reaches it (get_capabilities vms.cli).";

export function vmListing(vm: DetectedVm): Record<string, unknown> {
	return {
		tool: vm.tool,
		...(vm.name === undefined ? {} : { name: vm.name }),
		pid: vm.pid,
		drive: vm.drive,
		...(vm.windows.length === 0 ? {} : { window_ids: vm.windows }),
	};
}

/**
 * What get_capabilities says of virtual machines: the guests running now and how each is driven, and each VM tool's
 * CLI with what it allows. A CLI's preconditions are spelled out only where they matter now: it is installed, or a
 * guest of its tool is running.
 */
export function vmCapability(vms: readonly DetectedVm[], cli: readonly VmCliCapability[]): Record<string, unknown> {
	const running = new Set(vms.map((vm) => vm.tool));
	return {
		running: vms.map(vmListing),
		drive: {
			window: "pixels of the host window (get_app_state profile visual) plus click x,y and keys to that window_id",
			cli: "no window: the tool's CLI only",
			guest_accessibility: false,
		},
		cli: cli.map(({ tool, command, path, allows, notes }) => ({
			tool,
			command,
			installed: path ?? false,
			allows: Object.entries(allows)
				.filter(([, allowed]) => allowed)
				.map(([what]) => what),
			...(path !== undefined || running.has(tool) ? { notes } : {}),
		})),
	};
}
