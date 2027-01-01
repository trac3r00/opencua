import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const overlayMock = vi.hoisted(() => ({
	createCursorOverlay: vi.fn(() => ({
		set: vi.fn(),
		highlight: vi.fn(),
		setMode: vi.fn(),
		hide: vi.fn(),
		close: vi.fn(),
	})),
}));

const actualCursorOverlay = { ...(await import("./macos-ffi/cursor-overlay.js")) };
vi.mock("./macos-ffi/cursor-overlay.js", () => ({
	...actualCursorOverlay,
	createCursorOverlay: overlayMock.createCursorOverlay,
}));

describe("#given host cursor overlay policy", () => {
	const previousCursor = process.env["OPENCUA_CURSOR"];
	beforeEach(() => {
		overlayMock.createCursorOverlay.mockClear();
		// The suite runs with the drawn cursor off; these cases read the product default, with the overlay mocked.
		Reflect.deleteProperty(process.env, "OPENCUA_CURSOR");
	});
	afterEach(() => {
		if (previousCursor === undefined) Reflect.deleteProperty(process.env, "OPENCUA_CURSOR");
		else process.env["OPENCUA_CURSOR"] = previousCursor;
	});

	it("#when background delivery runs with default options #then the agent's drawn cursor is created", async () => {
		const { MacOSHostComputer } = await import("./macos.js");

		const host = new MacOSHostComputer({ delivery: "background" });

		expect(overlayMock.createCursorOverlay).toHaveBeenCalledOnce();
		await host.close();
	});

	it("#when background delivery has background cues disabled #then it does not create a default overlay", async () => {
		const { MacOSHostComputer } = await import("./macos.js");
		const previous = process.env["OPENCUA_CURSOR_BACKGROUND_CUES"];
		process.env["OPENCUA_CURSOR_BACKGROUND_CUES"] = "off";
		try {
			const host = new MacOSHostComputer({ delivery: "background" });

			expect(overlayMock.createCursorOverlay).not.toHaveBeenCalled();
			await host.close();
		} finally {
			if (previous === undefined) {
				Reflect.deleteProperty(process.env, "OPENCUA_CURSOR_BACKGROUND_CUES");
			} else {
				process.env["OPENCUA_CURSOR_BACKGROUND_CUES"] = previous;
			}
		}
	});

	it("#when attended delivery is requested #then it creates the drawn cursor too", async () => {
		const { MacOSHostComputer } = await import("./macos.js");
		const { setAttendedHostDelivery } = await import("../computer/host-interaction-policy.js");
		try {
			const host = new MacOSHostComputer({ delivery: "attended" });

			expect(overlayMock.createCursorOverlay).toHaveBeenCalledOnce();
			await host.close();
		} finally {
			setAttendedHostDelivery(false);
		}
	});

	it("#when an overlay is injected #then background delivery uses it instead of creating one", async () => {
		const { MacOSHostComputer } = await import("./macos.js");
		const overlay = {
			state: vi.fn(async () => null),
			set: vi.fn(),
			highlight: vi.fn(),
			setMode: vi.fn(),
			hide: vi.fn(),
			close: vi.fn(),
		};

		new MacOSHostComputer({ delivery: "background", overlay });
		expect(overlayMock.createCursorOverlay).not.toHaveBeenCalled();
	});

	it("#when the host closes #then it resolves only after the overlay delivered the hides its close queued", async () => {
		const { MacOSHostComputer } = await import("./macos.js");
		const calls: string[] = [];
		let delivered: (() => void) | undefined;
		const overlay = {
			set: vi.fn(),
			highlight: vi.fn(),
			setMode: vi.fn(),
			hide: vi.fn(),
			close: vi.fn(() => calls.push("close")),
			flush: vi.fn((deadlineMs: number) => {
				calls.push(`flush ${deadlineMs > 0 && deadlineMs <= 2_000}`);
				return new Promise<void>((resolve) => {
					delivered = resolve;
				});
			}),
		};
		const host = new MacOSHostComputer({ delivery: "background", overlay });
		let closed = false;

		const closing = host.close().then(() => {
			closed = true;
		});
		await Promise.resolve();

		expect(calls).toEqual(["close", "flush true"]);
		expect(closed).toBe(false);
		delivered?.();
		await closing;
		expect(closed).toBe(true);
	});
});
