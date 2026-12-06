import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnowledgeStore } from "./store.js";
import {
	type KnownControl,
	type KnownRoute,
	MAX_CONTROLS,
	MAX_RECORD_BYTES,
	MAX_ROUTES,
	TEXT_SLOT,
	controlKey,
} from "./types.js";

const root = mkdtempSync(join(tmpdir(), "knowledge-store-"));

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

const NOTES = { bundleId: "com.example.notes", app: "Notes", version: "1.0" } as const;

function freshStore(now: () => number = () => 1_000): { store: KnowledgeStore; dir: string } {
	const dir = mkdtempSync(join(root, "case-"));
	return { store: new KnowledgeStore({ stateDir: dir, now }), dir };
}

function control(label: string, extra: Partial<KnownControl> = {}): KnownControl {
	return {
		role: "AXButton",
		label,
		in: "document",
		path: "Toolbar",
		at: [0.5, 0.05],
		actions: ["AXPress"],
		seen: 1,
		lastSeen: 1_000,
		uses: 0,
		misses: 0,
		effects: {},
		...extra,
	};
}

function route(id: string, extra: Partial<KnownRoute> = {}): KnownRoute {
	return {
		id,
		steps: [
			{ type: "invoke_menu", path: ["File", "Export…"] },
			{ type: "click", control: "Export" },
		],
		ends: "closes:dialog",
		ok: 1,
		fail: 0,
		streak: 0,
		lastUsed: 1_000,
		...extra,
	};
}

function put(record: { controls: Record<string, KnownControl> }, entry: KnownControl): void {
	record.controls[controlKey(entry)] = entry;
}

/** A distinct label of letters only for each index: "Tool a", "Tool b", ... "Tool ba". */
function toolName(index: number): string {
	const letters = [...index.toString(26)].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 26)));
	return `Tool ${letters.join("")}`;
}

describe("KnowledgeStore #given an app's first facts #when written #then they land in one private file under the state dir", () => {
	it("writes <state>/knowledge/<bundle id>.json with mode 0600 in a 0700 directory and leaves no lock", () => {
		const { store, dir } = freshStore();

		store.update(NOTES, (record) => put(record, control("Share")));

		const file = join(dir, "knowledge", "com.example.notes.json");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "knowledge")).mode & 0o777).toBe(0o700);
		expect(readdirSync(join(dir, "knowledge"))).toEqual(["com.example.notes.json"]);
		expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
			schema: 1,
			bundleId: "com.example.notes",
			app: "Notes",
			version: "1.0",
			updatedAt: 1_000,
			controls: { "document|AXButton|Share": { label: "Share", seen: 1 } },
		});
	});

	it("keeps a bundle id that reaches for another directory inside the knowledge directory", () => {
		const { store, dir } = freshStore();

		store.update({ bundleId: "../../outside", app: "Odd", version: "1" }, (record) => put(record, control("Go")));

		expect(existsSync(join(dir, "..", "outside.json"))).toBe(false);
		expect(readdirSync(join(dir, "knowledge"))).toHaveLength(1);
		expect(store.read("../../outside")?.controls["document|AXButton|Go"]?.label).toBe("Go");
	});
});

describe("KnowledgeStore #given two writers of one app #when each adds a fact #then neither drops the other's", () => {
	it("applies an update to what is on disk now, not to what the writer read earlier", () => {
		const { store, dir } = freshStore();
		const other = new KnowledgeStore({ stateDir: dir, now: () => 2_000 });

		store.update(NOTES, (record) => put(record, control("Share")));
		other.update(NOTES, (record) => put(record, control("Add Note")));
		store.update(NOTES, (record) => put(record, control("Delete")));

		expect(Object.keys(store.read(NOTES.bundleId)?.controls ?? {}).sort()).toEqual([
			"document|AXButton|Add Note",
			"document|AXButton|Delete",
			"document|AXButton|Share",
		]);
	});
});

describe("KnowledgeStore #given more facts than its bounds #when written #then the least useful go first", () => {
	it("keeps at most MAX_CONTROLS controls and never evicts a used one for a merely seen one", () => {
		const { store } = freshStore();

		store.update(NOTES, (record) => {
			put(record, control("Proven", { uses: 5, effects: { "opens:sheet": 5 }, lastSeen: 1 }));
			for (let index = 0; index < MAX_CONTROLS + 150; index += 1) {
				put(record, control(toolName(index), { lastSeen: 2_000 + index }));
			}
		});

		const controls = store.read(NOTES.bundleId)?.controls ?? {};
		expect(Object.keys(controls).length).toBeLessThanOrEqual(MAX_CONTROLS);
		expect(controls["document|AXButton|Proven"]?.uses).toBe(5);
	});

	it("keeps at most MAX_ROUTES routes, the ones that worked most", () => {
		const { store } = freshStore();

		store.update(NOTES, (record) => {
			for (let index = 0; index < MAX_ROUTES + 10; index += 1) {
				record.routes.push(route(`r${index}`, { ok: index }));
			}
		});

		const routes = store.read(NOTES.bundleId)?.routes ?? [];
		expect(routes).toHaveLength(MAX_ROUTES);
		expect(routes.some((kept) => kept.id === "r0")).toBe(false);
		expect(routes.some((kept) => kept.id === `r${MAX_ROUTES + 9}`)).toBe(true);
	});

	it("keeps the file within MAX_RECORD_BYTES", () => {
		const { store, dir } = freshStore();

		store.update(NOTES, (record) => {
			for (let index = 0; index < MAX_CONTROLS; index += 1) {
				put(
					record,
					control(`${toolName(index)} ${"z".repeat(36)}`, {
						in: "sheet:Export Options For Sharing",
						path: "Toolbar>Group>Group>Group",
						effects: { "opens:sheet:Export Options": 1, "closes:dialog": 2, changes: 3, sets_value: 4 },
					}),
				);
			}
		});

		expect(statSync(join(dir, "knowledge", "com.example.notes.json")).size).toBeLessThanOrEqual(MAX_RECORD_BYTES);
	});
});

describe("KnowledgeStore #given a writer that hands it something private #when written #then the store itself refuses it", () => {
	it("drops a control, a menu path, a window title and an effect title that fail the label filter", () => {
		const { store, dir } = freshStore();

		store.update(NOTES, (record) => {
			put(record, control("Share"));
			put(record, control("/Users/kim/secret-plan.txt"));
			put(record, control("kim@example.com"));
			put(record, control("Export", { effects: { "opens:sheet:Q4 plan.numbers": 1, "opens:sheet:Save": 2 } }));
			record.menus["File > Open Recent > Q4 plan.numbers"] = {
				path: ["File", "Open Recent", "Q4 plan.numbers"],
				uses: 1,
				lastUsed: 1,
				effects: {},
			};
			record.menus["File > Export…"] = {
				path: ["File", "Export…"],
				keys: "cmd+e",
				uses: 1,
				lastUsed: 1,
				effects: {},
			};
			record.windows["sheet:Q4 plan.numbers"] = {
				kind: "sheet",
				role: "AXSheet",
				title: "Q4 plan.numbers",
				seen: 1,
				lastSeen: 1,
			};
			record.windows["sheet:Save"] = { kind: "sheet", role: "AXSheet", title: "Save", seen: 1, lastSeen: 1 };
		});

		const text = readFileSync(join(dir, "knowledge", "com.example.notes.json"), "utf8");
		expect(text).not.toContain("secret-plan");
		expect(text).not.toContain("kim@example.com");
		expect(text).not.toContain("Q4 plan");
		const record = store.read(NOTES.bundleId);
		expect(Object.keys(record?.controls ?? {}).sort()).toEqual([
			"document|AXButton|Export",
			"document|AXButton|Share",
		]);
		expect(record?.controls["document|AXButton|Export"]?.effects).toEqual({ "opens:sheet:Save": 2 });
		expect(Object.keys(record?.menus ?? {})).toEqual(["File > Export…"]);
		expect(Object.keys(record?.windows ?? {})).toEqual(["sheet:Save"]);
	});

	it("drops a route that carries typed text instead of a slot", () => {
		const { store, dir } = freshStore();

		store.update(NOTES, (record) => {
			record.routes.push(
				route("leaky", {
					steps: [
						{ type: "set_value", control: "Save As", value: "Operation Bluebird" as typeof TEXT_SLOT },
						{ type: "click", control: "Save" },
					],
				}),
				route("typed", {
					steps: [
						{ type: "type_text", text: "hunter2" as typeof TEXT_SLOT },
						{ type: "press_keys", keys: ["return"] },
					],
				}),
				route("clean", {
					steps: [
						{ type: "set_value", control: "Save As", value: TEXT_SLOT },
						{ type: "click", control: "Save" },
					],
				}),
			);
		});

		const text = readFileSync(join(dir, "knowledge", "com.example.notes.json"), "utf8");
		expect(text).not.toContain("Bluebird");
		expect(text).not.toContain("hunter2");
		expect(store.read(NOTES.bundleId)?.routes.map((kept) => kept.id)).toEqual(["clean"]);
	});
});

describe("KnowledgeStore #given the app was updated #when its knowledge is next used #then what a new version can break is dropped", () => {
	it("drops routes, menus and timings, and holds controls back until they are seen again", () => {
		const { store } = freshStore();
		store.update(NOTES, (record) => {
			put(record, control("Share", { seen: 4, uses: 2, effects: { "opens:sheet": 2 } }));
			record.routes.push(route("r1"));
			record.menus["File > Export…"] = { path: ["File", "Export…"], uses: 1, lastUsed: 1, effects: {} };
			record.windows["sheet"] = {
				kind: "sheet",
				role: "AXSheet",
				seen: 2,
				lastSeen: 1,
				appearMs: { n: 2, avg: 200, max: 250 },
			};
		});

		const read = store.read(NOTES.bundleId, "2.0");

		expect(read?.version).toBe("2.0");
		expect(read?.routes).toEqual([]);
		expect(read?.menus).toEqual({});
		expect(read?.windows["sheet"]?.appearMs).toBeUndefined();
		expect(read?.controls["document|AXButton|Share"]).toMatchObject({ seen: 0, uses: 2 });
	});

	it("writes the new version on the next update and keeps the same version's facts as they are", () => {
		const { store } = freshStore();
		store.update(NOTES, (record) => {
			put(record, control("Share", { seen: 4 }));
			record.routes.push(route("r1"));
		});

		expect(store.read(NOTES.bundleId, "1.0")?.routes).toHaveLength(1);
		store.update({ ...NOTES, version: "2.0" }, (record) => put(record, control("Send")));

		const read = store.read(NOTES.bundleId);
		expect(read?.version).toBe("2.0");
		expect(read?.routes).toEqual([]);
		expect(read?.controls["document|AXButton|Share"]?.seen).toBe(0);
		expect(read?.controls["document|AXButton|Send"]?.seen).toBe(1);
	});
});

describe("KnowledgeStore #given a file that is not knowledge #when read #then it counts as none and the next write starts over", () => {
	it("reads undefined from malformed JSON and from another schema", () => {
		const { store, dir } = freshStore();
		store.update(NOTES, (record) => put(record, control("Share")));
		const file = join(dir, "knowledge", "com.example.notes.json");

		writeFileSync(file, "{ not json");
		expect(store.read(NOTES.bundleId)).toBeUndefined();
		writeFileSync(file, JSON.stringify({ schema: 99, bundleId: NOTES.bundleId, controls: {} }));
		expect(store.read(NOTES.bundleId)).toBeUndefined();

		store.update(NOTES, (record) => put(record, control("Add Note")));
		expect(Object.keys(store.read(NOTES.bundleId)?.controls ?? {})).toEqual(["document|AXButton|Add Note"]);
	});

	it("reads undefined for an app nothing was learned about", () => {
		expect(freshStore().store.read("com.example.unknown")).toBeUndefined();
	});
});

describe("KnowledgeStore #given learned apps #when listed and forgotten #then the files say what is known and go when asked", () => {
	it("lists each app with its counts, finds one by name or bundle id, and forgets one or all", () => {
		const { store, dir } = freshStore();
		store.update(NOTES, (record) => {
			put(record, control("Share"));
			record.routes.push(route("r1"));
		});
		store.update({ bundleId: "com.example.mail", app: "Mail", version: "3" }, (record) =>
			put(record, control("Send")),
		);

		expect(store.list().map((entry) => [entry.bundleId, entry.app, entry.controls, entry.routes])).toEqual([
			["com.example.mail", "Mail", 1, 0],
			["com.example.notes", "Notes", 1, 1],
		]);
		expect(store.find("notes")?.bundleId).toBe("com.example.notes");
		expect(store.find("com.example.mail")?.app).toBe("Mail");
		expect(store.find("Pages")).toBeUndefined();

		expect(store.forget("com.example.notes")).toBe(true);
		expect(store.forget("com.example.notes")).toBe(false);
		expect(store.list().map((entry) => entry.bundleId)).toEqual(["com.example.mail"]);
		expect(store.forgetAll()).toBe(1);
		expect(readdirSync(join(dir, "knowledge"))).toEqual([]);
	});

	it("lists nothing before anything was learned", () => {
		expect(freshStore().store.list()).toEqual([]);
	});
});
