import { withoutSecret } from "../knowledge/privacy.js";
import type { SystemUiElement } from "./system-ui.js";

interface NotificationAction {
	readonly element_index: string;
	readonly action: string;
}

interface NotificationItem {
	readonly id: number;
	readonly group_id?: number;
	readonly text: readonly string[];
	readonly actions: readonly NotificationAction[];
	readonly ambiguous?: true;
}

interface NotificationGroup {
	readonly id: number;
	readonly label: string | null;
	readonly item_ids: number[];
}

export interface NotificationCenter {
	readonly status: "missing" | "closed" | "partial" | "open";
	readonly widgets: readonly number[];
	readonly groups: readonly NotificationGroup[];
	readonly items: readonly NotificationItem[];
}

// SwiftUI also exposes custom action names. Keep the exact name for AXUIElementPerformAction, never synthesize one.
export function isNotificationDismiss(action: string): boolean {
	return /^(?:AX(?:Close|Dismiss|Clear)|Name:(?:Close|Dismiss|Clear)(?:\nTarget:0x[\da-fA-F]+\nSelector:\(null\))?)$/.test(
		action,
	);
}

/** Labels and message bodies are arbitrary app text, not evidence that a container is one notification. */
function boundary(element: SystemUiElement): "widget" | "group" | "list" | "item" | undefined {
	const names = [element.role, element.subrole, element.identifier].map((name) =>
		name
			?.toLowerCase()
			.replace(/^com\.apple\.notificationcenterui\./, "")
			.replace(/[-_. ]/g, "")
			.replace(/^ax/, ""),
	);
	if (names.some((name) => name?.includes("widget"))) return "widget";
	const has = (pattern: RegExp) => names.some((name) => name !== undefined && pattern.test(name));
	if (has(/^notification(?:center)?(?:group|stack)$/)) return "group";
	if (has(/^notification(?:center)?(?:list|s)$/)) return "list";
	if (has(/^(?:notificationcenter)?notification(?:item|cell|row|alert)?$|^notificationcenter(?:item|alert)$/)) {
		return "item";
	}
	return undefined;
}

/** Only explicit dismiss actions on the item, or a named dismiss button belonging to it. Never press the item. */
function dismissActions(element: SystemUiElement, root: boolean): NotificationAction[] {
	const button = element.role === "AXButton" && /^(Close|Dismiss|Clear)$/i.test(element.label?.trim() ?? "");
	return element.actions
		.filter((action) => (root ? isNotificationDismiss(action) : button && action === "AXPress"))
		.map((action) => ({ element_index: String(element.id), action }));
}

/** Project only the dialog's tree. A collapsed group has no observed item ids, not an implicitly actionable item. */
export function notificationCenter(
	elements: readonly SystemUiElement[],
	available: boolean,
	incomplete: boolean,
): NotificationCenter {
	let partial = incomplete;
	const widgets: number[] = [];
	const groups: NotificationGroup[] = [];
	const items: NotificationItem[] = [];
	let dialogs = 0;
	let listSeen = false;
	const children = (element: SystemUiElement) => element.children.flatMap((id) => elements[id] ?? []);

	function visit(element: SystemUiElement, parentGroup: NotificationGroup | undefined, disabled: boolean): void {
		const kind = boundary(element);
		if (kind === "widget") {
			widgets.push(element.id);
			return;
		}
		if (kind === "list") listSeen = true;
		let group = parentGroup;
		if (kind === "group") {
			group = { id: element.id, label: element.label, item_ids: [] };
			groups.push(group);
		}
		if (kind !== "item") {
			const count = groups.length + items.length;
			for (const child of children(element)) visit(child, group, disabled || element.disabled === true);
			if (kind === "list" && element.children.length && count === groups.length + items.length) partial = true;
			return;
		}

		const text = new Set<string>();
		const actions: NotificationAction[] = [];
		function collect(node: SystemUiElement, blocked: boolean): void {
			const root = node === element;
			if (!root && boundary(node) !== undefined) {
				// Conflicting boundaries: do not mistake a stack's close control for a single-item action.
				partial = true;
				return;
			}
			if (root || node.role === "AXStaticText") {
				const shown = withoutSecret(node);
				for (const value of [shown.label, shown.value]) {
					if (value?.trim()) text.add(value.trim());
				}
			}
			const inactive = blocked || node.disabled === true;
			if (!inactive) actions.push(...dismissActions(node, root));
			for (const child of children(node)) collect(child, inactive);
		}
		collect(element, disabled);
		if (text.size === 0) partial = true;
		group?.item_ids.push(element.id);
		items.push({
			id: element.id,
			...(group === undefined ? {} : { group_id: group.id }),
			text: [...text],
			actions,
		});
	}

	for (const element of elements) {
		if (element.parent !== undefined || element.role !== "AXWindow") continue;
		if (element.subrole !== "AXSystemDialog" || boundary(element) === "widget") {
			widgets.push(element.id);
			continue;
		}
		dialogs++;
		visit(element, undefined, false);
	}
	if (dialogs > 1 || (dialogs === 1 && !listSeen && !groups.length && !items.length)) partial = true;
	const status = !available ? "missing" : partial ? "partial" : dialogs === 0 ? "closed" : "open";
	const signatures = items.map((item) => JSON.stringify(item.text));
	return {
		status,
		widgets,
		groups,
		items: items.map((item, index) => {
			const signature = signatures[index];
			if (signature !== undefined && signatures.indexOf(signature) !== signatures.lastIndexOf(signature)) {
				return { ...item, ambiguous: true, actions: [] };
			}
			return status === "open" ? item : { ...item, actions: [] };
		}),
	};
}
