import { expect, it } from "bun:test";
import { readBrowserPages } from "./browser-commands.js";

const brave = { instance_id: "br", label: "Brave", extension_version: "0.5.0", unresponsive: false };

it("refuses ambiguous profiles or non-web destinations before starting any session", async () => {
	const requests: string[][] = [];
	const invoke = async (args: string[]) => {
		requests.push(args);
		return [brave, { ...brave, instance_id: "other" }];
	};
	await expect(readBrowserPages(["https://example.test"], { browser: "Brave" }, invoke)).rejects.toThrow("profile");
	await expect(readBrowserPages(["file:///tmp/example"], {}, invoke)).rejects.toThrow("HTTP");
	expect(requests.some((args) => args.includes("open"))).toBe(false);
});

it("isolates concurrent tabs, rejects a wrong-tab reply and cleans up both scopes", async () => {
	const scopes = new Map<string, number>();
	const closed = new Set<string>();
	let release: () => void = () => {
		throw new Error("missing barrier");
	};
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	const results = await readBrowserPages(["https://a.test", "https://b.test"], {}, async (args) => {
		if (args[0] === "browsers") return [brave];
		const scope = args[1];
		if (args[0] !== "--scope" || !scope) throw new Error("missing scope");
		if (args.includes("open")) {
			if (!args.includes("--no-focus") || !args.includes("br")) throw new Error("unexpected profile or focus");
			const id = scopes.size + 1;
			scopes.set(scope, id);
			if (scopes.size === 2) release();
			await ready;
			return { tab_id: id, session_id: scope };
		}
		if (args.includes("close")) {
			closed.add(scope);
			return {};
		}
		const id = scopes.get(scope);
		if (args[args.indexOf("--tab-id") + 1] !== String(id)) throw new Error("wrong target");
		return { tab_id: 1, page_url: "https://a.test/", items: [{ values: { text: "Alpha" } }] };
	});
	expect(results).toMatchObject([{ ok: true, tab: 1, text: ["Alpha"] }, { ok: false }]);
	expect(closed).toEqual(new Set(scopes.keys()));
});

it("keeps each read's own outcome when its session fails to close, and reports the cleanup beside it", async () => {
	const urls = ["https://read.test/", "https://broken.test/", "https://clean.test/"];
	const opened = new Map<string, string>();
	const results = await readBrowserPages(urls, {}, async (args) => {
		if (args[0] === "browsers") return [brave];
		const scope = args[1] ?? "";
		if (args.includes("open")) {
			opened.set(scope, args.at(-1) ?? "");
			return { tab_id: 1 };
		}
		const url = opened.get(scope);
		if (args.includes("close")) {
			if (url !== "https://clean.test/") throw new Error(`close failed for ${url}`);
			return {};
		}
		if (url === "https://broken.test/") throw new Error("read failed");
		return { tab_id: 1, page_url: url, items: [{ values: { text: "Alpha" } }] };
	});

	const read = { ok: true, browser: "br", tab: 1, text: ["Alpha"], truncated: false };
	expect(results).toEqual([
		{ ...read, url: "https://read.test/", cleanupError: "Error: close failed for https://read.test/" },
		{
			ok: false,
			browser: "br",
			target: "https://broken.test/",
			error: "Error: read failed",
			cleanupError: "Error: close failed for https://broken.test/",
		},
		{ ...read, url: "https://clean.test/" },
	]);
});
