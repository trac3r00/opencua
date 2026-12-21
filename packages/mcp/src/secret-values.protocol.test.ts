import { afterEach, describe, expect, it } from "bun:test";
import type { AXTreeElement } from "@opencua/core";
import { HIDDEN_SECRET } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

const SECRET = "sk-live-93fd";
type Harness = Awaited<ReturnType<typeof createHarness>>;
const open: Harness[] = [];

afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close();
});

function field(id: number, label: string, value: string, extra: Partial<AXTreeElement> = {}): AXTreeElement {
	return {
		id,
		role: "AXTextField",
		label,
		value,
		frame: { x: 10, y: 60 + id, width: 120, height: 24 },
		actions: ["AXSetValue"],
		children: [],
		...extra,
	};
}

async function start(replies: "compact" | "verbose" = "verbose") {
	const computer = new FakeGuardedComputer();
	computer.extraElements.push(field(90, "API Key", SECRET), field(91, "City", "Seoul"));
	const harness = await createHarness(computer, undefined, undefined, { serverOptions: { toolset: "full", replies } });
	open.push(harness);
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = await harness.client.callTool({ name, arguments: { app: "Finder", ...args } });
		return { text: JSON.stringify(result), payload: jsonPayload(result) };
	};
	return { computer, harness, call };
}

describe("credential fields #given a plain text field named for a secret #when any reply shows it #then its text is hidden", () => {
	for (const replies of ["compact", "verbose"] as const) {
		for (const args of [
			{ profile: "fast" },
			{ profile: "full" },
			{ element_format: "json" },
			{ element_format: "table", max_elements: 500 },
		]) {
			it(`in get_app_state ${JSON.stringify(args)} (${replies}), leaving other fields readable`, async () => {
				const { call } = await start(replies);
				const { text } = await call("get_app_state", args);
				expect(text).not.toContain(SECRET);
				expect(text).toContain("API Key");
				expect(text).toContain("Seoul");
			});
		}
	}

	it("in find_elements and verify_state", async () => {
		const { harness, call } = await start();
		const found = await call("find_elements", { query: { label: "API Key" } });
		expect(found.text).toContain(HIDDEN_SECRET);
		expect(found.text).not.toContain(SECRET);

		const token = await observe(harness);
		const checked = await call("verify_state", {
			observation_token: token,
			checks: [{ target: { label: "API Key" }, value: "guess" }],
		});
		expect(checked.payload["verified"]).toBe(false);
		expect(checked.text).not.toContain(SECRET);
	});

	it("in the diff of a value that changed, and in a script that reads the field", async () => {
		const { computer, harness, call } = await start();
		const token = await observe(harness);
		computer.onStateCall = () => {
			computer.extraElements[0] = field(90, "API Key", `${SECRET}-2`);
		};
		const wrote = await call("set_value", { observation_token: token, element_index: "20", value: "x" });
		expect(wrote.text).toContain(HIDDEN_SECRET);
		expect(wrote.text).not.toContain(SECRET);

		const script = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: 'const app = await apple.app("Finder"); return JSON.stringify(await app.find({ label: "API Key" }));',
			},
		});
		expect(JSON.stringify(script)).toContain(HIDDEN_SECRET);
		expect(JSON.stringify(script)).not.toContain(SECRET);
	});

	it("in the refusal and the resolved name of a text nested in the field", async () => {
		const { computer, harness, call } = await start();
		computer.extraElements.push(
			field(92, SECRET, SECRET, { role: "AXStaticText", secure: true, actions: ["AXPress"] }),
		);
		const steps = async (step: Record<string, unknown>) =>
			call("run_steps", { observation_token: await observe(harness), steps: [step] });
		const refused = await steps({ type: "set_value", element_index: "92", value: "x" });
		expect(refused.text).toContain("holds no editable value");
		expect(refused.text).not.toContain(SECRET);
		const pressed = await steps({ type: "click", target: { role: "AXStaticText" } });
		expect(pressed.text).toContain("resolved_element");
		expect(pressed.text).not.toContain(SECRET);
	});

	it("while a write to it is still verified against the real text", async () => {
		const { computer, harness, call } = await start();
		const key = computer.extraElements[0];
		computer.onStateCall = () => {
			const written = computer.fieldValues.get(90);
			if (key !== undefined && written !== undefined) key.value = written;
		};
		const written = await call("set_value", {
			observation_token: await observe(harness),
			element_index: "90",
			value: "sk-new",
		});
		expect(written.payload["setValue"]).toMatchObject({ verified: true });
		computer.valueWriteEffect = "ignore";
		const ignored = await call("set_value", {
			observation_token: await observe(harness),
			element_index: "90",
			value: "sk-other",
		});
		expect(ignored.payload["setValue"]).toMatchObject({ verified: false });
		expect(ignored.text).not.toContain("sk-new");
	});
});
