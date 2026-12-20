#!/usr/bin/env node
// Discovery is local. Only an explicit registered name plus --check-session can run a remote read.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function inventory(program, args) {
	try {
		return JSON.parse(
			execFileSync(program, args, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				timeout: 5000,
				maxBuffer: 8 * 1024 * 1024,
			}),
		);
	} catch {
		return undefined;
	}
}

function key(name) {
	return name?.toLowerCase().replace(/\.$/, "");
}

function aliases(machine) {
	const target = machine.via ? undefined : machine.target?.split("@").at(-1)?.replace(/:\d+$/, "");
	return [machine.name, machine.host, target].filter(Boolean).map(key);
}

export function discoverWindowsHost(requested, registry, network) {
	const name = key(requested);
	const peers = Object.values(network?.Peer ?? {}).filter((peer) => peer.OS === "windows");
	const rows = peers.map((peer) => ({
		host: peer.HostName,
		online: peer.Online,
		names: [peer.HostName, peer.DNSName, peer.DNSName?.split(".")[0], ...(peer.TailscaleIPs ?? [])]
			.filter(Boolean)
			.map(key),
	}));
	const machines = registry?.machines ?? [];
	const matches = machines.filter((machine) => name && aliases(machine).includes(name));
	const candidates = rows.filter(
		(row) =>
			!name ||
			row.names.includes(name) ||
			matches.some((m) => aliases(m).some((alias) => row.names.includes(alias))),
	);
	const registered = machines.filter(
		(machine) =>
			matches.includes(machine) ||
			candidates.some((row) => aliases(machine).some((alias) => row.names.includes(alias))),
	);
	const result = {
		requested,
		hc_available: Array.isArray(registry?.machines),
		tailscale_available: network?.BackendState === "Running",
		windows: candidates.map(({ host, online }) => ({ host, online })),
		registered: registered.map(({ name, host, state, temporary }) => ({ name, host, state, temporary })),
	};
	if (!result.hc_available) return { ...result, status: "hc-unavailable" };
	if (registered.length > 1 || candidates.length > 1) return { ...result, status: "ambiguous" };
	if (!result.tailscale_available) return { ...result, status: "network-unknown" };
	if (!candidates.length) return { ...result, status: registered.length ? "windows-unverified" : "not-found" };
	if (!candidates[0].online) return { ...result, status: "offline" };
	const session = registered[0];
	if (session) {
		return session.state === "connected"
			? { ...result, status: "connected", machine: session.name }
			: { ...result, status: "registered-disconnected", next: "hc machine login <registered-name>" };
	}
	return { ...result, status: "online-unregistered", next: "hc machine add <user>@<host>" };
}

const sessionQuery = [
	"$ErrorActionPreference='Stop'",
	"$s=[Diagnostics.Process]::GetCurrentProcess().SessionId",
	"$shell=@(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $s)",
	"[pscustomobject]@{host=$env:COMPUTERNAME;session_id=$s;interactive=[Environment]::UserInteractive;explorer=($shell.Count -gt 0)} | ConvertTo-Json -Compress",
].join("; ");

export function verifyWindowsHost(args, run = inventory) {
	const [name, option] = args;
	if (args.length > 2 || name?.startsWith("-") || (args.length === 2 && option !== "--check-session")) {
		return { status: "usage", next: "verify-windows-host.mjs [registered-name [--check-session]]" };
	}
	const result = discoverWindowsHost(
		name,
		run("hc", ["machine", "ls", "--json"]),
		run("tailscale", ["status", "--json"]),
	);
	if (!option || result.status !== "connected") return result;
	const registration = result.registered[0];
	if (!name || name !== result.machine || !registration.host) {
		return {
			...result,
			status: "session-unverified",
			next: "Specify the exact registered hc name and verify its host",
		};
	}
	const info = run("hc", [
		"exec",
		"--on",
		name,
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		sessionQuery,
	]);
	if (
		typeof info?.host !== "string" ||
		key(info.host) !== key(registration.host) ||
		!Number.isSafeInteger(info.session_id) ||
		info.session_id < 0 ||
		typeof info.interactive !== "boolean" ||
		typeof info.explorer !== "boolean"
	) {
		return { ...result, status: "session-unverified" };
	}
	const { host, session_id, interactive, explorer } = info;
	return {
		...result,
		status: session_id > 0 && interactive && explorer ? "interactive" : "noninteractive",
		session: { host, session_id, interactive, explorer },
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const result = verifyWindowsHost(process.argv.slice(2));
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	if (result.status !== "connected" && result.status !== "interactive") process.exitCode = 1;
}
