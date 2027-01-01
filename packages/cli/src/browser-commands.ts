import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { Command } from "commander";

type Extension = (args: string[]) => Promise<unknown>;
interface ReadOptions {
	readonly browser?: string;
	readonly selector?: string;
}

const run = promisify(execFile);

async function invokeExtension(args: string[]): Promise<unknown> {
	const { stdout } = await run("bsk", [...args, "--json"], {
		env: { ...process.env, BSK_AUTO_UPDATE: "off" },
		timeout: 35_000,
		maxBuffer: 2_000_000,
	});
	return JSON.parse(stdout);
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function selectProfile(list: unknown, requested: string | undefined): string {
	if (!Array.isArray(list)) throw new Error("Invalid OpenCUA Browser connection list");
	const matches = list
		.filter(record)
		.filter(
			(row) =>
				row["unresponsive"] !== true &&
				typeof row["extension_version"] === "string" &&
				(requested === undefined || row["label"] === requested || row["instance_id"] === requested),
		);
	const instance = matches[0]?.["instance_id"];
	if (matches.length !== 1 || typeof instance !== "string" || !instance) {
		throw new Error("Choose one connected OpenCUA Browser profile with --browser (see bsk browsers)");
	}
	return instance;
}

function extractPage(reply: unknown, tab: number) {
	if (!record(reply) || reply["tab_id"] !== tab || !Array.isArray(reply["items"])) {
		throw new Error("OpenCUA Browser returned a different tab or an invalid read");
	}
	const text = reply["items"].filter(record).flatMap((item) => {
		const values = item["values"];
		return record(values) && typeof values["text"] === "string" ? [values["text"]] : [];
	});
	if (!text.length) throw new Error("No readable element matched the selector");
	return { tab, url: reply["page_url"], text, truncated: reply["truncated"] === true };
}

export async function readBrowserPages(urls: string[], options: ReadOptions, invoke: Extension = invokeExtension) {
	if (!urls.length || urls.length > 4) throw new Error("Provide one to four URLs");
	const targets = urls.map((input) => {
		const url = new URL(input);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
			throw new Error("Only HTTP(S) URLs without embedded credentials are supported");
		}
		return url.href;
	});
	const browser = selectProfile(await invoke(["browsers"]), options.browser);
	const sessions = targets.map(async (target) => {
		const scope = `opencua-${randomUUID()}`;
		const call = (...args: string[]) => invoke(["--scope", scope, ...args]);
		const read = async () => {
			try {
				const opened = await call("open", "--browser", browser, "--no-focus", "--max-tokens", "300", target);
				const tab = record(opened) ? opened["tab_id"] : undefined;
				if (typeof tab !== "number" || !Number.isSafeInteger(tab)) throw new Error("No agent tab was opened");
				const reply = await call("read", "--tab-id", String(tab), "--selector", options.selector ?? "h1");
				return { ok: true, browser, ...extractPage(reply, tab) };
			} catch (error) {
				return { ok: false, browser, target, error: String(error) };
			}
		};
		const page = await read();
		try {
			await call("close");
			return page;
		} catch (error) {
			return { ...page, cleanupError: String(error) };
		}
	});
	return await Promise.all(sessions);
}

export function registerBrowserCommands(program: Command): void {
	program
		.command("browser")
		.description("Read pages in independent OpenCUA Browser extension sessions")
		.command("read <urls...>")
		.option("--browser <profile>", "Connected browser label or instance ID")
		.option("--selector <css>", "Read matching text", "h1")
		.action(async (urls: string[], options: ReadOptions) => {
			const pages = await readBrowserPages(urls, options);
			process.stdout.write(`${JSON.stringify({ engine: "opencua-browser", pages })}\n`);
			if (pages.some((page) => !page.ok)) process.exitCode = 1;
		});
}
