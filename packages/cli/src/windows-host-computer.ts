import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ComputerInterface } from "@opencua/core";
import { type AppApprovalStore, appNotRunning, currentInputScope, resolveStateDir } from "@opencua/core/light";
import type { WindowsCursorMode, WindowsDisplayInfo, WindowsHostComputer } from "@opencua/core/windows";
import { type HostComputerSpec, deliveryFromEnv, resolveTargetPid } from "./host-computer.js";
import type { GlobalOptions } from "./read-commands.js";

type Host = WindowsHostComputer;

// CLI processes are short-lived. Keep their selection separate from SDK/MCP overlays and other cursor identities.
function modePath(): string {
	const identity = process.env["OPENCUA_CURSOR_ID"];
	const key = identity === undefined ? "default" : createHash("sha256").update(identity).digest("hex");
	return join(resolveStateDir(), `windows-cli-cursor-${key}.txt`);
}

export function readWindowsCursorMode(): WindowsCursorMode {
	try {
		const mode = readFileSync(modePath(), "utf8").trim();
		if (mode === "scroll" || mode === "thinking") return mode;
	} catch {
		// An absent or unreadable preference must not prevent input.
	}
	return "pointer";
}

export async function setWindowsCursorMode(mode: WindowsCursorMode): Promise<boolean> {
	const { WindowsCursorOverlay } = await import("@opencua/core/windows");
	const overlay = new WindowsCursorOverlay({ mode });
	try {
		if (!(await overlay.confirmMode())) return false;
		const path = modePath();
		mkdirSync(dirname(path), { recursive: true });
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, `${mode}\n`, { flag: "wx" });
			renameSync(temporary, path);
		} finally {
			rmSync(temporary, { force: true });
		}
		return readFileSync(path, "utf8").trim() === mode;
	} finally {
		await overlay.close();
	}
}

/**
 * Runs `action` on the Windows host computer aimed at the app the global options name, then closes it. Like the macOS
 * host, it refuses an app the allowlist does not approve; input that names no app is refused rather than sent to
 * whatever window has the desktop's focus.
 */
export async function withWindowsComputer<T>(
	spec: HostComputerSpec,
	options: GlobalOptions,
	action: (computer: ComputerInterface) => Promise<T>,
): Promise<T> {
	const display = spec.hostOptions.display;
	if (display !== undefined && (options.targetPid !== undefined || options.targetBundleId !== undefined))
		throw new Error("--display cannot be combined with an app target");
	const { WindowsCursorOverlay, WindowsHostComputer, cursorOverlayEnabled } = await import("@opencua/core/windows");
	const enabled = spec.cursorRequested && cursorOverlayEnabled();
	const overlay = new WindowsCursorOverlay({ enabled, mode: enabled ? readWindowsCursorMode() : "pointer" });
	const ApprovingHost = approvingHost(WindowsHostComputer, spec.appApproval);
	const computer = new ApprovingHost({
		delivery: deliveryFromEnv(process.env),
		cursorOverlay: overlay,
	});
	let finish = false;
	try {
		if (display !== undefined) await computer.selectDisplay(display);
		computer.setTarget(await resolveTargetPid(options, (bundleId) => pidForProcessName(computer, bundleId)));
		const result = await action(computer);
		finish = true;
		return result;
	} finally {
		await Promise.all([computer.close(), overlay.close({ finish })]);
	}
}

/** A Windows app's bundle id is its process name; `notepad.exe` names `notepad` as well. */
async function pidForProcessName(computer: Host, bundleId: string): Promise<number> {
	const name = bundleId
		.trim()
		.toLowerCase()
		.replace(/\.exe$/, "");
	const app = (await computer.listAppIdentities()).find((candidate) => candidate.bundleId.toLowerCase() === name);
	if (app === undefined) {
		throw appNotRunning(`No running app has the bundle id "${bundleId}"`);
	}
	return app.pid;
}

function approvingHost(Base: typeof WindowsHostComputer, approval: AppApprovalStore) {
	return class ApprovingWindowsHostComputer extends Base {
		#target: number | undefined;
		#display: WindowsDisplayInfo | undefined;
		readonly #approved = new Set<number>();
		readonly #observed = new Set<number>();

		override setTarget(pid?: number): void {
			this.#target = pid;
			super.setTarget(pid);
		}

		async selectDisplay(id: number) {
			const matches = (await this.listDisplays()).filter((d) => d.id === id);
			if (matches.length !== 1) throw new Error(`--display ${id} does not identify one Windows display`);
			this.#display = matches[0];
		}

		override async getScreenSize() {
			return this.#display ?? (await super.getScreenSize());
		}

		override async screenshot(...args: Parameters<Host["screenshot"]>) {
			const pid = this.#activeTarget();
			if (pid !== undefined && args[0]?.region) throw new Error("--region cannot be combined with an app target");
			if (this.#display || args[0]?.region) {
				const { WindowClaims } = await import("@opencua/core/windows");
				const claims = new WindowClaims();
				const result = await this.captureDisplay(this.#display, args[0] ?? {}, (window) => {
					if (
						approval.decide(window.bundleId ?? "") !== "approved" ||
						window.bundleId?.toLowerCase() === "opencuasurface" ||
						claims.holderOf(window.id)
					)
						throw new Error("A restricted window intersects the requested display region");
				});
				if (!result) throw new Error("Display or visible windows changed during capture; observe again");
				return result.image;
			}
			if (pid !== undefined) await this.#approve(pid);
			return await super.screenshot(...args);
		}

		override async getAppState(...args: Parameters<Host["getAppState"]>) {
			const pid = args[0] ?? this.#activeTarget();
			if (pid !== undefined) await this.#approve(pid);
			const state = await super.getAppState(...args);
			if (!args[1]?.probe && state.windowId) this.#observed.add(state.pid);
			return state;
		}

		override async move(...args: Parameters<Host["move"]>) {
			await this.#approvePointerTarget();
			await super.move(...args);
		}

		override async click(...args: Parameters<Host["click"]>) {
			await this.#approvePointerTarget();
			await super.click(...args);
		}

		override async rightClick(...args: Parameters<Host["rightClick"]>) {
			await this.#approvePointerTarget();
			await super.rightClick(...args);
		}

		override async middleClick(...args: Parameters<Host["middleClick"]>) {
			await this.#approvePointerTarget();
			await super.middleClick(...args);
		}

		override async doubleClick(...args: Parameters<Host["doubleClick"]>) {
			await this.#approvePointerTarget();
			await super.doubleClick(...args);
		}

		override async type(...args: Parameters<Host["type"]>) {
			await this.#approveInputTarget();
			await super.type(...args);
		}

		override async key(...args: Parameters<Host["key"]>) {
			await this.#approveInputTarget();
			await super.key(...args);
		}

		override async scroll(...args: Parameters<Host["scroll"]>) {
			await this.#approvePointerTarget();
			await super.scroll(...args);
		}

		override async drag(...args: Parameters<Host["drag"]>) {
			await this.#approvePointerTarget();
			await super.drag(...args);
		}

		override async setValue(...args: Parameters<Host["setValue"]>) {
			await this.#approve(args[0]);
			await super.setValue(...args);
		}

		override async selectText(...args: Parameters<Host["selectText"]>) {
			await this.#approve(args[0]);
			return await super.selectText(...args);
		}

		override async performAction(...args: Parameters<Host["performAction"]>) {
			await this.#approve(args[0]);
			await super.performAction(...args);
		}

		override async pressAtPosition(...args: Parameters<Host["pressAtPosition"]>) {
			await this.#approve(args[0]);
			return await super.pressAtPosition(...args);
		}

		override async scrollElementIntoView(...args: Parameters<Host["scrollElementIntoView"]>) {
			await this.#approve(args[0]);
			return await super.scrollElementIntoView(...args);
		}

		override async typeIntoFocused(...args: Parameters<Host["typeIntoFocused"]>) {
			await this.#approve(args[0]);
			return await super.typeIntoFocused(...args);
		}

		#activeTarget(): number | undefined {
			return currentInputScope()?.target?.pid ?? this.#target;
		}

		async #approvePointerTarget(): Promise<void> {
			const pid = await this.#approveInputTarget();
			if (this.cursorStatus() === "disabled" || this.#observed.has(pid) || currentInputScope()?.target?.windowId)
				return;
			// Bind a one-shot command and its artwork to the same HWND, never an unbounded desktop overlay.
			await this.getAppState(pid, { includeAccessibilityTree: false, includeScreenshot: false });
		}

		async #approveInputTarget(): Promise<number> {
			const pid = this.#activeTarget();
			if (pid === undefined) {
				throw new Error("app-target-required: pass --target-pid or --target-bundle-id before sending input");
			}
			await this.#approve(pid);
			return pid;
		}

		async #approve(pid: number): Promise<void> {
			if (this.#approved.has(pid)) return;
			const app = await this.appWithPid(pid);
			if (app === undefined) {
				throw appNotRunning(`No running app has pid ${pid}`);
			}
			const decision = approval.decide(app.bundleId);
			switch (decision) {
				case "approved":
					this.#approved.add(pid);
					return;
				case "denied":
					throw new Error(`Computer Use is not allowed to use the app '${app.name}'.`);
				case "needs-approval":
					throw new Error(`Computer Use needs your approval to use '${app.name}'. Approve the app and try again.`);
				default: {
					const unreachable: never = decision;
					throw new Error(`Unknown app approval decision: ${String(unreachable)}`);
				}
			}
		}
	};
}
