import { expect, test } from "bun:test";
import { verifyWindowsHost } from "../../../scripts/verify-windows-host.mjs";

const machine = { name: "lab", host: "desktop-home", state: "connected" };
const session = { host: "DESKTOP-HOME", session_id: 1, interactive: true, explorer: true };

function probe(args, reply, machines = [machine]) {
	const remote = [];
	const result = verifyWindowsHost(args, (command, argv) => {
		if (command === "hc" && argv[0] === "machine") return { machines };
		if (command === "tailscale") {
			return { BackendState: "Running", Peer: { pc: { OS: "windows", HostName: "lab", Online: true } } };
		}
		remote.push([command, ...argv.slice(0, 4)]);
		return reply;
	});
	return { result, remote };
}

test("discovery is local unless an exact connected hc registration is explicitly selected", () => {
	for (const args of [[], ["lab"], ["--check-session"], ["desktop-home", "--check-session"], ["lab", "--typo"]]) {
		const { remote, result } = probe(args, session);
		expect(remote).toEqual([]);
		expect(result.status === "connected").toBe(args.length === 0 || args.join() === "lab");
	}
	for (const rows of [
		[],
		[machine, { ...machine, name: "second", host: "lab" }],
		[{ ...machine, state: "offline" }],
	]) {
		expect(probe(["lab", "--check-session"], session, rows).remote).toEqual([]);
	}
});

test("a successful login alone cannot qualify a service session for desktop tests", () => {
	const args = ["lab", "--check-session"];
	const { result, remote } = probe(args, session);
	expect(remote).toEqual([["hc", "exec", "--on", "lab", "powershell.exe"]]);
	expect(result.status).toBe("interactive");
	for (const delta of [{ session_id: 0 }, { explorer: false }, { interactive: false }]) {
		expect(probe(args, { ...session, ...delta }).result.status).toBe("noninteractive");
	}
	for (const reply of [undefined, {}, { ...session, host: "other" }, { ...session, interactive: "false" }]) {
		expect(probe(args, reply).result.status).toBe("session-unverified");
	}
});
