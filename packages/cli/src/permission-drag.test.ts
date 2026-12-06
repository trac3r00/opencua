import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRAG_PANEL_BINARY, PANEL_HOST_SCRIPT, dragPanelCommand, nativeDragPanel } from "./permission-drag.js";

const APP = "/Applications/opencua-mcp.app";
const FROM_CLI = { helperReadsLists: false, earlierBuildListed: false };

describe("#given a checkout without a usable permission-drag binary #when the guide asks for the panel #then there is none and the guide falls back", () => {
	it("returns no panel when the binary is missing or not executable, without spawning anything", () => {
		const nativeDir = mkdtempSync(join(tmpdir(), "opencua-drag-"));
		try {
			const printed: string[] = [];
			const launcher = nativeDragPanel((text) => printed.push(text), {
				nativeDir,
				helperExecutable: join(nativeDir, "opencua-mcp"),
			});

			expect(launcher.show(APP, "title", FROM_CLI)).toBeUndefined();

			writeFileSync(join(nativeDir, DRAG_PANEL_BINARY), "not a program");
			chmodSync(join(nativeDir, DRAG_PANEL_BINARY), 0o644);
			expect(launcher.show(APP, "title", FROM_CLI)).toBeUndefined();
			expect(printed).toEqual([]);
		} finally {
			rmSync(nativeDir, { recursive: true, force: true });
		}
	});
});

describe("#given what the guide knows about the helper #when the panel's command is built #then the panel runs under whoever may read the list in System Settings", () => {
	const paths = {
		binary: "/checkout/packages/core/native/permission-drag",
		helperExecutable: "/checkout/packages/mcp/dist/opencua-mcp.app/Contents/MacOS/opencua-mcp",
	};
	const panelArgs = ["--app", APP, "--title", "Drag", "--parent", "4242"];

	it("runs the binary itself while the helper holds no Accessibility", () => {
		expect(dragPanelCommand(paths, APP, "Drag", FROM_CLI, 4242)).toEqual({ command: paths.binary, args: panelArgs });
	});

	it("runs it through the helper once the helper holds Accessibility, and by itself when there is no helper to run", () => {
		const throughHelper = { helperReadsLists: true, earlierBuildListed: false };

		expect(dragPanelCommand(paths, APP, "Drag", throughHelper, 4242)).toEqual({
			command: paths.helperExecutable,
			args: ["-e", PANEL_HOST_SCRIPT, paths.binary, ...panelArgs],
		});
		expect(
			dragPanelCommand({ binary: paths.binary, helperExecutable: undefined }, APP, "Drag", throughHelper, 4242),
		).toEqual({
			command: paths.binary,
			args: panelArgs,
		});
	});

	it("tells the panel when the list may hold an entry of an earlier build", () => {
		const { args } = dragPanelCommand(
			paths,
			APP,
			"Drag",
			{ helperReadsLists: false, earlierBuildListed: true },
			4242,
		);

		expect(args).toEqual([...panelArgs, "--earlier-build"]);
	});
});

describe("#given a panel started through the helper #when the guide closes it #then the panel itself is told to end", () => {
	it("passes the arguments and a termination signal on to the panel, and ends when the panel does", async () => {
		const directory = mkdtempSync(join(tmpdir(), "opencua-drag-host-"));
		try {
			const panel = join(directory, DRAG_PANEL_BINARY);
			// Stands in for the panel: it runs until it is told to end, and says so.
			writeFileSync(
				panel,
				[
					"#!/bin/sh",
					// Off the host's pipe, so a host that died early shows as a closed stream, not a 30 s hang.
					"sleep 30 >/dev/null 2>&1 &",
					"waiting=$!",
					`trap 'kill "$waiting"; echo ended; exit 0' TERM`,
					'echo "started $*"',
					'wait "$waiting"',
					"",
				].join("\n"),
			);
			chmodSync(panel, 0o755);
			const host = Bun.spawn([process.execPath, "-e", PANEL_HOST_SCRIPT, panel, "--app", APP], {
				stdout: "pipe",
				stderr: "inherit",
			});
			const reader = host.stdout.getReader();
			const decoder = new TextDecoder();
			const readLine = async (): Promise<string> => {
				let line = "";
				while (!line.endsWith("\n")) {
					const chunk = await reader.read();
					if (chunk.done) break;
					line += decoder.decode(chunk.value, { stream: true });
				}
				return line;
			};

			expect(await readLine()).toBe(`started --app ${APP}\n`);
			host.kill("SIGTERM");

			expect(await readLine()).toBe("ended\n");
			expect(await host.exited).toBe(0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
