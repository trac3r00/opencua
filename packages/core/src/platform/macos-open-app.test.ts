import { describe, expect, it } from "bun:test";
import { join } from "node:path";

import type { AppInfo } from "../accessibility/types.js";
import { type AppLister, type AppOpenLauncher, openApplication, openArguments } from "./macos-open-app.js";

function app(name: string, bundleId: string, pid: number): AppInfo {
	return { name, bundleId, pid, isRunning: true };
}

class FakeLister {
	apps: AppInfo[] = [];
	onCall: ((call: number) => void) | undefined;
	listAppsCalls = 0;
	identityCalls = 0;

	async listApps(): Promise<AppInfo[]> {
		this.listAppsCalls += 1;
		this.onCall?.(this.identityCalls + this.listAppsCalls);
		return [...this.apps];
	}

	async listAppIdentities(): Promise<AppInfo[]> {
		this.identityCalls += 1;
		this.onCall?.(this.identityCalls);
		return [...this.apps];
	}
}

function recordingLauncher(): { readonly launcher: AppOpenLauncher; readonly targets: string[] } {
	const targets: string[] = [];
	return {
		targets,
		launcher: {
			async launch(target: string): Promise<void> {
				targets.push(target);
			},
		},
	};
}

describe("#given an app that is already running #when opened #then it is activated without waiting for it to appear", () => {
	it("activates by bundle id and answers immediately", async () => {
		const lister = new FakeLister();
		lister.apps = [app("Finder", "com.apple.finder", 1234)];
		const { launcher, targets } = recordingLauncher();

		const result = await openApplication(lister, "finder", { launcher: { ...launcher, background: false } });

		expect(result).toEqual({
			name: "Finder",
			bundleId: "com.apple.finder",
			pid: 1234,
			launched: false,
			activated: true,
		});
		expect(targets).toEqual(["com.apple.finder"]);
		expect(lister.identityCalls).toBe(1);
		expect(lister.listAppsCalls).toBe(0);
	});

	it("uses identity-only inventory when the lister supports it", async () => {
		const lister = new FakeLister();
		lister.apps = [app("Finder", "com.apple.finder", 1234)];

		await openApplication(lister, "Finder", {
			launcher: { ...recordingLauncher().launcher, background: true },
		});

		expect(lister.identityCalls).toBe(1);
		expect(lister.listAppsCalls).toBe(0);
	});

	it("falls back to enriched inventory when identity inventory is unavailable", async () => {
		const lister: AppLister = {
			listApps: async () => [app("Finder", "com.apple.finder", 1234)],
		};

		const result = await openApplication(lister, "Finder", {
			launcher: { ...recordingLauncher().launcher, background: true },
		});

		expect(result.pid).toBe(1234);
	});
});

describe("#given the default launcher #when launching an app #then it stays in the background", () => {
	it("builds background open arguments by default, never hidden (-j), so its windows sit behind the person's app", () => {
		expect(openArguments("Finder")).toEqual(["-g", "-a", "Finder"]);
	});

	it("#given a background launcher #when opening a running app #then leaves its windows alone", async () => {
		const lister = new FakeLister();
		lister.apps = [app("Finder", "com.apple.finder", 1234)];
		const { launcher, targets } = recordingLauncher();

		await openApplication(lister, "Finder", { launcher: { ...launcher, background: true } });

		expect(targets).toEqual([]);
	});
});

describe("#given an app that is not running #when opening it makes it appear on a later poll #then the answer waits and reports the launch", () => {
	it("polls until the app shows up and answers with its pid", async () => {
		const lister = new FakeLister();
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [app("Safari", "com.apple.Safari", 4321)];
			}
		};
		const { launcher, targets } = recordingLauncher();

		const result = await openApplication(lister, "Safari", { launcher, timeoutMs: 1_000, pollIntervalMs: 1 });

		expect(result).toEqual({
			name: "Safari",
			bundleId: "com.apple.Safari",
			pid: 4321,
			launched: true,
			activated: false,
		});
		expect(targets).toEqual(["Safari"]);
		expect(lister.identityCalls).toBeGreaterThanOrEqual(2);
	});
});

describe("#given a launch that never becomes observable #when the deadline passes #then the answer is a bounded, honest error", () => {
	it("stops polling and reports what was not seen", async () => {
		const lister = new FakeLister();
		const { launcher } = recordingLauncher();

		await expect(
			openApplication(lister, "Ghost App", { launcher, timeoutMs: 60, pollIntervalMs: 10 }),
		).rejects.toThrow(/Ghost App.*did not appear/);
	});
});

describe("#given a launcher that refuses #when opening #then the refusal surfaces and nothing is polled", () => {
	it("propagates the launcher error with the app still unobserved", async () => {
		const lister = new FakeLister();
		const launcher: AppOpenLauncher = {
			async launch(): Promise<void> {
				throw new Error('The application "No Such" can\'t be opened.');
			},
		};

		await expect(openApplication(lister, "No Such", { launcher, timeoutMs: 100 })).rejects.toThrow(/can't be opened/);
		expect(lister.identityCalls).toBe(1);
	});
});

describe("#given a bundle id and an app name #when the open arguments are built #then a bundle id goes to -b and a name to -a", () => {
	it("picks the flag that matches the target shape", () => {
		expect(openArguments("com.apple.Safari")).toEqual(["-g", "-b", "com.apple.Safari"]);
		expect(openArguments("Finder")).toEqual(["-g", "-a", "Finder"]);
		expect(openArguments("Visual Studio Code")).toEqual(["-g", "-a", "Visual Studio Code"]);
		expect(openArguments("Finder", true)).toEqual(["-g", "-a", "Finder"]);
		expect(openArguments("Finder", false)).toEqual(["-a", "Finder"]);
		expect(openArguments("com.apple.Safari", false)).toEqual(["-b", "com.apple.Safari"]);
	});
});

describe("#given a background open #when the opened app takes the foreground anyway #then the person's front app is put back", () => {
	function frontLauncher(restored: number[], result = true): AppOpenLauncher {
		return {
			background: true,
			async launch(): Promise<void> {},
			restoreFrontmost(pid: number): boolean {
				restored.push(pid);
				return result;
			},
		};
	}

	it("reactivates the previous front app when a launched app stole the foreground", async () => {
		const lister = new FakeLister();
		const editor = { ...app("Editor", "com.example.editor", 10), isFrontmost: true };
		lister.apps = [editor];
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [
					{ ...editor, isFrontmost: false },
					{ ...app("Safari", "com.apple.Safari", 20), isFrontmost: true },
				];
			}
		};
		const restored: number[] = [];

		const result = await openApplication(lister, "Safari", { launcher: frontLauncher(restored), pollIntervalMs: 1 });

		expect(result.frontmostRestored).toBe(true);
		expect(restored).toEqual([10]);
	});

	it("leaves the foreground alone when the launched app stayed behind", async () => {
		const lister = new FakeLister();
		const editor = { ...app("Editor", "com.example.editor", 10), isFrontmost: true };
		lister.apps = [editor];
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [editor, app("Safari", "com.apple.Safari", 20)];
			}
		};
		const restored: number[] = [];

		const result = await openApplication(lister, "Safari", { launcher: frontLauncher(restored), pollIntervalMs: 1 });

		expect(result.frontmostRestored).toBeUndefined();
		expect(restored).toEqual([]);
	});

	it("never restores for an attended open, which may bring the app forward on purpose", async () => {
		const lister = new FakeLister();
		lister.apps = [
			{ ...app("Editor", "com.example.editor", 10), isFrontmost: false },
			{ ...app("Safari", "com.apple.Safari", 20), isFrontmost: true },
		];
		const restored: number[] = [];

		const result = await openApplication(lister, "Safari", {
			launcher: { ...frontLauncher(restored), background: false },
		});

		expect(result.frontmostRestored).toBeUndefined();
		expect(restored).toEqual([]);
	});

	it("reports an honest false when the previous app refuses to come back", async () => {
		const lister = new FakeLister();
		const editor = { ...app("Editor", "com.example.editor", 10), isFrontmost: true };
		lister.apps = [editor];
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [
					{ ...editor, isFrontmost: false },
					{ ...app("Safari", "com.apple.Safari", 20), isFrontmost: true },
				];
			}
		};
		const restored: number[] = [];

		const result = await openApplication(lister, "Safari", {
			launcher: frontLauncher(restored, false),
			pollIntervalMs: 1,
		});

		expect(result.frontmostRestored).toBe(false);
		expect(result.launched).toBe(true);
	});

	it("leaves the front app alone when the target was already running, because nothing was launched", async () => {
		const lister = new FakeLister();
		const editor = { ...app("Editor", "com.example.editor", 10), isFrontmost: true };
		lister.apps = [editor, app("Safari", "com.apple.Safari", 20)];
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [
					{ ...editor, isFrontmost: false },
					{ ...app("Safari", "com.apple.Safari", 20), isFrontmost: true },
				];
			}
		};
		const restored: number[] = [];

		const result = await openApplication(lister, "Safari", { launcher: frontLauncher(restored) });

		expect(result.frontmostRestored).toBeUndefined();
		expect(restored).toEqual([]);
	});
});

describe("#given a running app with no window #when opened in the background #then it is reopened for one", () => {
	function reopeningLauncher(windows: boolean): { readonly launcher: AppOpenLauncher; readonly reopened: string[] } {
		const reopened: string[] = [];
		return {
			reopened,
			launcher: {
				...recordingLauncher().launcher,
				background: true,
				hasWindows: () => windows,
				reopen: async (target) => {
					reopened.push(target);
				},
			},
		};
	}

	it("reopens a windowless app by bundle id", async () => {
		const lister = new FakeLister();
		lister.apps = [app("Messages", "com.apple.MobileSMS", 9227)];
		const { launcher, reopened } = reopeningLauncher(false);

		const result = await openApplication(lister, "Messages", { launcher });

		expect(result.reopened).toBe(true);
		expect(reopened).toEqual(["com.apple.MobileSMS"]);
	});

	it("leaves an app that has a window alone", async () => {
		const lister = new FakeLister();
		lister.apps = [app("Messages", "com.apple.MobileSMS", 9227)];
		const { launcher, reopened } = reopeningLauncher(true);

		const result = await openApplication(lister, "Messages", { launcher });

		expect(result.reopened).toBeUndefined();
		expect(reopened).toEqual([]);
	});
});

describe("#given a Chromium browser #when launched in the background #then covered windows keep rendering", () => {
	it("adds the occlusion switches for Chrome by name and by bundle id", () => {
		expect(openArguments("Google Chrome")).toContain("--disable-backgrounding-occluded-windows");
		expect(openArguments("com.google.Chrome")).toContain("--disable-features=CalculateNativeWinOcclusion");
	});

	it("adds nothing for other apps or foreground opens", () => {
		expect(openArguments("Safari")).toEqual(["-g", "-a", "Safari"]);
		expect(openArguments("Google Chrome", false)).toEqual(["-a", "Google Chrome"]);
	});
});

describe("#given a document path #when opened in an app #then the background open carries the file", () => {
	const DOCUMENT = import.meta.path;

	function fileLauncher(): { readonly launcher: AppOpenLauncher; readonly opens: [string, string | undefined][] } {
		const opens: [string, string | undefined][] = [];
		return {
			opens,
			launcher: {
				background: true,
				async launch(target: string, file?: string): Promise<void> {
					opens.push([target, file]);
				},
				hasWindows: () => false,
				reopen: async () => {
					throw new Error("a document open must not reopen");
				},
			},
		};
	}

	it("puts the file after the app and before any launch switches, without hiding the window it opens", () => {
		expect(openArguments("Preview", true, "/Users/me/a.pdf")).toEqual(["-g", "-a", "Preview", "/Users/me/a.pdf"]);
		expect(openArguments("Google Chrome", true, "/Users/me/a.html").slice(0, 4)).toEqual([
			"-g",
			"-a",
			"Google Chrome",
			"/Users/me/a.html",
		]);
		expect(openArguments("Preview", false, "/Users/me/a.pdf")).toEqual(["-a", "Preview", "/Users/me/a.pdf"]);
	});

	it("launches an app that is not running with the file", async () => {
		const lister = new FakeLister();
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [app("Preview", "com.apple.Preview", 77)];
			}
		};
		const { launcher, opens } = fileLauncher();

		const result = await openApplication(lister, "Preview", {
			launcher,
			file: DOCUMENT,
			timeoutMs: 30,
			pollIntervalMs: 1,
		});

		expect(opens).toEqual([["Preview", DOCUMENT]]);
		expect(result).toMatchObject({ pid: 77, launched: true, activated: false });
	});

	it("opens the file in a running app in the background instead of leaving it untouched", async () => {
		const lister = new FakeLister();
		lister.apps = [app("Preview", "com.apple.Preview", 77)];
		const { launcher, opens } = fileLauncher();
		const touched: number[] = [];

		const result = await openApplication(lister, "Preview", {
			launcher: { ...launcher, opened: (pid) => touched.push(pid) },
			file: DOCUMENT,
		});

		expect(opens).toEqual([["com.apple.Preview", DOCUMENT]]);
		expect(touched).toEqual([77]);
		expect(result).toMatchObject({ pid: 77, launched: false, activated: false });
		expect(result.reopened).toBeUndefined();
	});

	it.each([
		["a relative path", "a.pdf", /absolute/],
		["a missing file", join(import.meta.dir, "no-such-document.pdf"), /no file/],
		["a directory", import.meta.dir, /not a file/],
	])("refuses %s before anything is opened", async (_case, file, message) => {
		const lister = new FakeLister();
		lister.apps = [app("Preview", "com.apple.Preview", 77)];
		const { launcher, opens } = fileLauncher();

		await expect(openApplication(lister, "Preview", { launcher, file })).rejects.toThrow(message);
		expect(opens).toEqual([]);
	});
});

describe("#given a background launch whose first window comes later #when opened #then the call waits for it", () => {
	it("returns once the app shows a window, saying so", async () => {
		const lister = new FakeLister();
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [app("Google Chrome", "com.google.Chrome", 4321)];
			}
		};
		let checks = 0;
		const launcher: AppOpenLauncher = {
			...recordingLauncher().launcher,
			background: true,
			hasWindows: () => {
				checks += 1;
				return checks >= 3;
			},
		};

		const result = await openApplication(lister, "Google Chrome", { launcher, timeoutMs: 1_000, pollIntervalMs: 1 });

		expect(result.windowReady).toBe(true);
		expect(checks).toBe(3);
	});

	it("reports windowReady false when no window comes before the deadline", async () => {
		const lister = new FakeLister();
		lister.apps = [];
		lister.onCall = (call) => {
			if (call >= 2) {
				lister.apps = [app("Google Chrome", "com.google.Chrome", 4321)];
			}
		};
		const launcher: AppOpenLauncher = { ...recordingLauncher().launcher, background: true, hasWindows: () => false };

		const result = await openApplication(lister, "Google Chrome", { launcher, timeoutMs: 30, pollIntervalMs: 1 });

		expect(result.windowReady).toBe(false);
	});
});

describe("#given an absolute .app path #when opened #then the launched bundle is matched by its path (issue #85)", () => {
	const samplePath = "/Users/me/Build/Sample Editor.app";
	const sample: AppInfo = {
		name: "Sample Editor",
		bundleId: "org.example.sample-editor",
		pid: 4321,
		isRunning: true,
		path: samplePath,
	};
	const otherInstall: AppInfo = { ...sample, pid: 9999, path: "/Applications/Sample Editor.app" };

	for (const target of [
		"Sample Editor",
		"org.example.sample-editor",
		"Sample Editor.app",
		samplePath,
		`${sample.path}/`,
	]) {
		it(`answers with the launched pid for ${JSON.stringify(target)}, even with a zero timeout`, async () => {
			const lister = new FakeLister();
			const { launcher, targets } = recordingLauncher();
			const launching: AppOpenLauncher = {
				async launch(name: string): Promise<void> {
					await launcher.launch(name);
					lister.apps = [sample];
				},
			};

			const result = await openApplication(lister, target, { launcher: launching, timeoutMs: 0 });

			expect(result.pid).toBe(4321);
			expect(result.launched).toBe(true);
			expect(targets).toEqual([target]);
		});
	}

	it("does not take another installation with the same bundle file name for the requested one", async () => {
		const lister = new FakeLister();
		lister.apps = [otherInstall];
		const { launcher, targets } = recordingLauncher();
		const launching: AppOpenLauncher = {
			async launch(name: string): Promise<void> {
				await launcher.launch(name);
				lister.apps = [otherInstall, sample];
			},
		};

		const result = await openApplication(lister, samplePath, { launcher: launching, timeoutMs: 0 });

		expect(targets).toEqual([samplePath]);
		expect(result.pid).toBe(4321);
	});

	it("finds the requested installation already running without launching it again", async () => {
		const lister = new FakeLister();
		lister.apps = [otherInstall, sample];
		const { launcher, targets } = recordingLauncher();

		const result = await openApplication(lister, samplePath, { launcher: { ...launcher, background: true } });

		expect(result).toMatchObject({ pid: 4321, launched: false });
		expect(targets).toEqual([]);
	});
});
