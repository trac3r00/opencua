import { expect, test } from "bun:test";
import { serverModuleName } from "./server.js";

test("Windows skips a stale bundle after an incremental dependency rebuild", () => {
	const bundle = "windows-mcp-server.bundle.js";
	const entry = "windows-mcp-server.js";
	const names = [entry, bundle, "guarded-session.js"];
	const modified = (name: string) => (name === "guarded-session.js" ? 30 : name === bundle ? 20 : 10);
	expect(serverModuleName(names, modified, "win32")).toBe(entry);
	expect(serverModuleName(names, (name) => (name === bundle ? 40 : modified(name)), "win32")).toBe(bundle);
	expect(serverModuleName([entry], modified, "win32")).toBe(entry);
});
