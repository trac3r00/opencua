import { afterEach, expect, it, mock } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

class Helper extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly messages: unknown[] = [];
	killed = false;

	constructor(readonly args: string[]) {
		super();
		let pending = "";
		this.stdin.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) this.messages.push(JSON.parse(line));
		});
		this.stdin.once("finish", () => queueMicrotask(() => this.emit("exit", 0)));
	}

	kill() {
		this.killed = true;
		queueMicrotask(() => this.emit("exit", null));
	}
}

const children: Helper[] = [];
mock.module("node:child_process", () => ({
	spawn: (_shell: string, args: string[]) => {
		const helper = new Helper(args);
		children.push(helper);
		return helper;
	},
}));
// A regular file cannot become a state directory: exercise the real in-memory color fallback.
mock.module("../stop-switch.js", () => ({ resolveStateDir: () => import.meta.path }));
const { WindowsCursorOverlay, WINDOWS_CURSOR_OVERLAY_SCRIPT } = await import("./windows-cursor-overlay.js");
const { cursorColor } = await import("../cursor-colors.js");
const position = { x: -123.5, y: 429 };
const target = { pid: 892, windowId: 4294967391 };
let overlay = new WindowsCursorOverlay({ enabled: true });

function helper(): Helper {
	const child = children.at(-1);
	if (!child) throw new Error("No overlay helper was started");
	return child;
}

afterEach(async () => {
	await overlay.close();
	children.length = 0;
	overlay = new WindowsCursorOverlay({ enabled: true });
});

it("sends physical points, exact target and stable identity colors across hides over one UTF-8 pipe", async () => {
	const label = '작업 "A"';
	const first = overlay.showAt(position, true, label, target);
	const child = helper();
	child.stdout.write("OVERLAY_RE");
	child.stdout.write("ADY\r\n");
	await first;
	await overlay.hide(label);
	await overlay.showAt(position, false, "B");
	await overlay.showAt(position, false, label, target);
	await overlay.hide();
	await overlay.close();
	const move = { op: "move", ...position, press: true, label, ...target, color: cursorColor(label) };
	expect(child.messages).toEqual([
		move,
		{ op: "hide", label },
		{ op: "move", ...position, press: false, label: "B", color: cursorColor("B") },
		{ ...move, press: false },
		{ op: "hide", label: "" },
		{ op: "quit" },
	]);
	expect(children).toHaveLength(1);
});

it("cancels a pending label without reviving it after ready or losing another label", async () => {
	const a = overlay.showAt(position, true, "a", target);
	const b = overlay.showAt(position, false, "b", target);
	await overlay.hide("a");
	helper().stdout.write("OVERLAY_READY\n");
	await Promise.all([a, b]);
	expect(helper().messages).toEqual([
		{ op: "move", ...position, press: false, label: "b", ...target, color: cursorColor("b") },
	]);
});

it("cancels all pre-ready moves and accepts a later move for the same label", async () => {
	const old = overlay.showAt(position, true);
	await overlay.hide();
	const current = overlay.showAt({ x: 2, y: 3 }, false);
	helper().stdout.write("OVERLAY_READY\n");
	await Promise.all([old, current]);
	expect(helper().messages).toEqual([
		{ op: "move", x: 2, y: 3, press: false, label: "OpenCUA", color: cursorColor() },
	]);
});

it("settles startup on close and ignores a late ready and every subsequent move", async () => {
	const pending = overlay.showAt(position, true);
	const child = helper();
	const closing = overlay.close();
	child.stdout.write("OVERLAY_READY\n");
	await Promise.all([pending, closing]);
	await overlay.showAt(position, false);
	expect(children).toHaveLength(1);
	expect(child.killed).toBe(true);
	expect(child.messages).toEqual([]);
});

it("restarts after an early exit without replaying obsolete work", async () => {
	const old = overlay.showAt(position, false, "old");
	expect(overlay.status()).toBe("starting");
	helper().emit("exit", 1);
	await old;
	expect(overlay.status()).toBe("unavailable");
	const next = overlay.showAt(position, true, "new");
	helper().stdout.write("OVERLAY_READY\n");
	await next;
	expect(overlay.status()).toBe("ready");
	expect(children).toHaveLength(2);
	expect(helper().messages).toEqual([
		{ op: "move", ...position, press: true, label: "new", color: cursorColor("new") },
	]);
});

it("hides stale artwork rather than treating an invalid HWND as an untargeted move", async () => {
	const first = overlay.showAt(position, false, "a", target);
	helper().stdout.write("OVERLAY_READY\n");
	await first;
	await overlay.showAt(position, false, "a", { ...target, windowId: 0 });
	expect(helper().messages).toEqual([
		{ op: "move", ...position, press: false, label: "a", ...target, color: cursorColor("a") },
		{ op: "hide", label: "a" },
	]);
});

it("does not launch a helper for an idle hide or a disabled overlay", async () => {
	await overlay.hide();
	const disabled = new WindowsCursorOverlay({ enabled: false });
	await disabled.showAt(position, true, "a", target);
	await disabled.close();
	expect(children).toHaveLength(0);
});

it("requires the helper to confirm the requested mode without drawing a cursor", async () => {
	const thinking = new WindowsCursorOverlay({ enabled: true, mode: "thinking" });
	try {
		const pending = thinking.confirmMode();
		helper().stdout.write("OVERLAY_READY scroll\n");
		expect(await pending).toBe(false);
		expect(helper().messages).toEqual([]);
	} finally {
		await thinking.close();
	}
});

it("keeps a one-shot CLI move until the matching helper is ready, then drains before exit", async () => {
	const scroll = new WindowsCursorOverlay({ enabled: true, mode: "scroll" });
	const move = scroll.showAt(position, false, "writer", target);
	const child = helper();
	const close = scroll.close({ finish: true });
	child.stdout.write("OVERLAY_READY scroll\n");
	await Promise.all([move, close]);
	expect(child.killed).toBe(false);
	expect(child.messages).toEqual([
		{ op: "move", ...position, press: false, label: "writer", ...target, color: cursorColor("writer") },
		{ op: "finish" },
	]);
});

it("launches the complete STA helper within the Windows command line limit without creating script files", async () => {
	const pending = overlay.showAt(position, false);
	const { args, stdout } = helper();
	stdout.write("OVERLAY_READY\n");
	await pending;
	expect(args).toContain("-STA");
	expect(args.join(" ").length).toBeLessThan(32_000);
	expect(Buffer.from(args[args.indexOf("-EncodedCommand") + 1] ?? "", "base64").toString("utf16le")).toBe(
		WINDOWS_CURSOR_OVERLAY_SCRIPT,
	);
});
