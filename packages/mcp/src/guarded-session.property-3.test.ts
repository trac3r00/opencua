import { describe, expect, it } from "bun:test";
import type { GuardedComputerInterface } from "@opencua/core";
import { forAll, gen } from "@opencua/test-support";
import { GuardedSession } from "./guarded-session.js";

interface ReportView {
	readonly report: { readonly chunks?: readonly { readonly vision?: { readonly image_index?: number } }[] };
	readonly images: readonly { readonly type: string; readonly data?: string }[];
}

interface SessionView {
	handsReport(hands: unknown, run: unknown, request: unknown, firstImageIndex: number | undefined): ReportView;
	runChecks(pid: number, state: unknown, request: unknown): Promise<{ readonly verified: boolean }>;
}

function makeView(): SessionView {
	const computer = {} as unknown as GuardedComputerInterface;
	return new GuardedSession(computer) as unknown as SessionView;
}

type VisionKind = "none" | "image" | "noimage" | "fail";

describe("guarded-session properties", () => {
	it("#given chunks with vision lanes that capture, miss or fail #when handsReport builds the report #then image indices are contiguous and only set for captured images (invariant inv-1316)", () => {
		const view = makeView();
		const run = forAll(
			gen.tuple(
				gen.array(gen.pick<VisionKind>(["none", "image", "noimage", "fail"]), { min: 2, max: 4 }),
				gen.pick([0, 1]),
			),
			([kinds, first]) => {
				const tasks: unknown[] = [];
				const taskChunk: number[] = [];
				const lanes: unknown[] = [];
				const chunks = kinds.map((kind, chunkIndex) => {
					if (kind !== "none") {
						const index = tasks.length;
						tasks.push({ hand: "vision", resources: ["capture"], run: async () => undefined });
						taskChunk.push(chunkIndex);
						const base = {
							hand: "vision",
							index,
							aborted: false,
							startedMs: 0,
							finishedMs: 1,
							waitMs: 0,
							durationMs: 1,
						};
						if (kind === "fail") {
							lanes.push({ ...base, ok: false, value: undefined, error: new Error("vision failed") });
						} else {
							const image =
								kind === "image"
									? {
											base64: Buffer.from(`c${chunkIndex}`).toString("base64"),
											mimeType: "image/png",
											width: 2,
											height: 2,
										}
									: undefined;
							lanes.push({ ...base, ok: true, value: { image, durationMs: 1, hot: false } });
						}
					}
					return kind === "none" ? { keyboard: [], pointer: [] } : { keyboard: [], pointer: [], vision: {} };
				});
				const hands = {
					policy: "always",
					aborted: false,
					lanes,
					notStarted: [],
					overlapMs: 0,
					sequentialEstimateMs: 0,
				};
				const state = { tasks, taskChunk, runs: [], checks: new Map(), started: kinds.length };
				const { report, images } = view.handsReport(hands, state, { chunks }, first);
				const expectedImages = kinds.filter((kind) => kind === "image").length;
				expect(images.length).toBe(expectedImages);
				let k = 0;
				kinds.forEach((kind, chunkIndex) => {
					const reported = report.chunks?.[chunkIndex]?.vision?.image_index;
					if (kind === "image") {
						expect(reported).toBe(first + k);
						expect(images[k]?.data).toBe(Buffer.from(`c${chunkIndex}`).toString("base64"));
						k += 1;
					} else {
						expect(reported).toBeUndefined();
					}
				});
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});
});
