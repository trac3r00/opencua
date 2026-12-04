import { afterAll, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import { readDevLink, readInstallMarker } from "./layout.js";

const root = mkdtempSync(join(tmpdir(), "opencua-layout-prop-"));
afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

type Input = { readonly kind: "dir" } | { readonly kind: "file"; readonly content: string };

const fieldValue: Gen<unknown> = gen.pick<unknown>([
	"",
	"  ",
	"x",
	"/tmp",
	"a\u0000b",
	"한😀",
	1,
	null,
	true,
	[],
	{},
	undefined,
]);

const objectContent: Gen<string> = gen.map(gen.tuple(fieldValue, fieldValue, fieldValue), ([checkout, repo, ref]) =>
	JSON.stringify({ checkout, repo, ref }),
);

const content: Gen<string> = gen.oneOf<string>(
	gen.string(),
	gen.pick(["", "null", "[]", "42", '"s"', "{}", '["checkout"]', '{"checkout":"","repo":"","ref":""}', "{"]),
	objectContent,
	objectContent,
);

const input: Gen<Input> = gen.oneOf<Input>(
	gen.constant<Input>({ kind: "dir" }),
	gen.map(content, (text): Input => ({ kind: "file", content: text })),
	gen.map(content, (text): Input => ({ kind: "file", content: text })),
);

let counter = 0;

it.failing(
	"#given arbitrary file content or a directory #when readDevLink and readInstallMarker read it #then they never throw and a marker has non-empty checkout repo and ref (invariant inv-158)",
	() => {
		const run = forAll(input, (value) => {
			counter += 1;
			const path = join(root, `case-${counter}`);
			if (value.kind === "dir") {
				mkdirSync(path);
			} else {
				writeFileSync(path, value.content);
			}
			const link = readDevLink(path);
			expect(link === undefined || (typeof link === "string" && link !== "")).toBe(true);
			const marker = readInstallMarker(path);
			if (marker !== undefined) {
				expect(typeof marker.checkout).toBe("string");
				expect(typeof marker.repo).toBe("string");
				expect(typeof marker.ref).toBe("string");
				expect(marker.checkout).not.toBe("");
				expect(marker.repo).not.toBe("");
				expect(marker.ref).not.toBe("");
			}
		});
		expect(run.cases).toBe(200);
	},
);
