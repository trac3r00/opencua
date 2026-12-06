import {
	type AppKnowledgeRecord,
	type KnowledgeListing,
	KnowledgeStore,
	describeEffect,
	learningEnabled,
} from "@opencua/core/light";
import type { Command } from "commander";

export interface KnowledgeCommandDeps {
	readonly isJsonOutput: () => boolean;
	readonly store?: () => KnowledgeStore;
}

function effectsLine(effects: Readonly<Record<string, number>>): string {
	return Object.entries(effects)
		.sort((left, right) => right[1] - left[1])
		.map(([effect, times]) => `${describeEffect(effect)} x${times}`)
		.join(", ");
}

function stepLine(step: AppKnowledgeRecord["routes"][number]["steps"][number]): string {
	switch (step.type) {
		case "invoke_menu":
			return step.path.join(" > ");
		case "set_value":
			return `set ${step.control} = ${step.value}`;
		case "click":
			return `${step.mouse_button === undefined ? "click" : `${step.mouse_button}-click`} ${step.control}`;
		case "perform_secondary_action":
			return `${step.action} ${step.control}`;
		case "press_keys":
			return `press ${step.keys.join(" ")}`;
		case "type_text":
			return `type ${step.text}`;
		case "clipboard_write":
			return `copy ${step.text}`;
	}
}

function listingLine(entry: KnowledgeListing): string {
	return `${entry.app} (${entry.bundleId})${entry.version === undefined ? "" : ` ${entry.version}`}: ${entry.controls} controls, ${entry.menus} menus, ${entry.routes} routes, ${entry.bytes} bytes`;
}

function recordText(record: AppKnowledgeRecord): string {
	const lines = [
		`${record.app} (${record.bundleId})${record.version === undefined ? "" : ` ${record.version}`}, updated ${new Date(record.updatedAt).toISOString()}`,
		"windows:",
		...Object.entries(record.windows).map(
			([key, kind]) => `  ${key}${kind.appearMs === undefined ? "" : ` (shows in ~${kind.appearMs.avg} ms)`}`,
		),
		"controls:",
		...Object.values(record.controls).map((control) => {
			const effects = effectsLine(control.effects);
			const role = control.role.replace(/^AX/, "").toLowerCase();
			return `  ${control.label} [${role}] in ${control.in}${effects === "" ? "" : `: ${effects}`}${control.seen === 0 ? " (not seen in this version yet)" : ""}`;
		}),
		"menus:",
		...Object.values(record.menus).map((menu) => {
			const effects = effectsLine(menu.effects);
			return `  ${menu.path.join(" > ")}${menu.keys === undefined ? "" : ` (${menu.keys})`}${effects === "" ? "" : `: ${effects}`}`;
		}),
		"routes:",
		...record.routes.map(
			(route) => `  ok ${route.ok}, failed ${route.fail}: ${route.steps.map(stepLine).join(" -> ")}`,
		),
	];
	return lines.join("\n");
}

/**
 * `opencua knowledge`: what OpenCUA has learned about each app (its controls, what using them did, menu paths and
 * proven routes), and the way to make it forget. Nothing a person typed, opened or named is in it.
 */
export function registerKnowledgeCommands(program: Command, deps: KnowledgeCommandDeps): void {
	const store = deps.store ?? (() => new KnowledgeStore());
	const emit = (value: unknown, text: string): void => {
		process.stdout.write(deps.isJsonOutput() ? `${JSON.stringify(value)}\n` : `${text}\n`);
	};
	const known = (app: string): KnowledgeListing => {
		const found = store().find(app);
		if (found === undefined) {
			throw new Error(`nothing is known about "${app}"; opencua knowledge list names the apps that were learned`);
		}
		return found;
	};
	const knowledge = program
		.command("knowledge")
		.description(
			"What OpenCUA learned about apps (controls, menus, routes); OPENCUA_LEARNING=off turns learning off",
		);

	knowledge
		.command("list")
		.description("The apps something was learned about")
		.action(() => {
			const listed = store().list();
			const off = learningEnabled() ? "" : " (learning is off: OPENCUA_LEARNING)";
			emit(
				listed,
				listed.length === 0 ? `nothing learned yet${off}` : `${listed.map(listingLine).join("\n")}${off}`,
			);
		});

	knowledge
		.command("show")
		.description("Everything stored about one app")
		.argument("<app>", "app name or bundle id")
		.action((app: string) => {
			const found = known(app);
			const record = store().read(found.bundleId);
			if (record === undefined) {
				throw new Error(`nothing is known about "${app}"`);
			}
			emit(record, recordText(record));
		});

	knowledge
		.command("forget")
		.description("Delete what was learned about one app, or about every app with --all")
		.argument("[app]", "app name or bundle id")
		.option("--all", "forget every app")
		.action((app: string | undefined, options: { readonly all?: boolean }) => {
			if ((app === undefined) === (options.all !== true)) {
				throw new Error("forget takes an app or --all, one of them");
			}
			const targets = app === undefined ? store().list() : [known(app)];
			const forgotten = targets.filter((entry) => store().forget(entry.bundleId)).map((entry) => entry.bundleId);
			emit({ forgotten }, forgotten.length === 0 ? "nothing to forget" : `forgot ${forgotten.join(", ")}`);
		});
}
