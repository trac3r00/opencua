import { normalizeText } from "../accessibility/normalize-text.js";
import type { AppState } from "../accessibility/types.js";
import { isBrowserBundle } from "../permission/url-blocklist.js";
import type { Rect } from "../types/index.js";
import { type Placed, captionsOf, writtenOn } from "./captions.js";

/**
 * The hard privacy filter of the knowledge store. A label is kept only when it reads as the app's own wording for a
 * control; anything that can be a person's content is refused, and a refusal is never an error: the control is simply
 * not learned. The rules lean toward refusing, so a real control with an unusual name (one holding a slash, a dotted
 * word, a long number) is lost rather than a file name kept.
 */

const MAX_LABEL_LENGTH = 48;
const MAX_LABEL_WORDS = 6;
const MAX_TITLE_LENGTH = 32;
const MAX_TITLE_WORDS = 4;

/** A typed literal this short refuses only a label equal to it: "ok" must not refuse "Look Up". */
const MIN_CONTAINED_LITERAL = 3;
/** A label this short is not taken for a cut-off piece of a longer literal or title: "Save" in "Save the date". */
const MIN_FRAGMENT = 6;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
/** Any slash or backslash: a path, a URL, a date. A control named "Play/Pause" is lost with them. */
const PATH_SEPARATORS = /[/\\]/;
/** A word joined to a word of two or more letters by a dot: a file name, a host, a version tag. Not "Save As...". */
const DOTTED_NAME = /[\p{L}\p{N}]\.\p{L}{2,}/u;
const LONG_NUMBER = /\d{4,}/;
/** Two digit groups joined by a colon, dot or dash: a time, a date, an amount, a phone number. */
const NUMBER_PAIR = /\d[:.\-]\d/;
const MAX_DIGITS = 4;
/** Double quotes of any kind, or a pair of curly single quotes: an alert quoting a document's name. */
const QUOTED = /["\u201c\u201d\u00ab\u00bb]|\u2018[^\u2019]*\u2019/;

const SECRET_WORDS =
	/pass[\s_-]?(?:word|wd|code|phrase)|secret|(?<![a-z])(?:(?:atm|sim|sms|2fa|mfa|vpn)?(?:pin|otp)|totp|cvv|cvc|ssn|pwd)(?![a-z])|(?<!\bs)pin[\s_-]?code|one[\s_-]?time.{0,24}(?:code|key|pass(?!enger)|pin(?![a-z]))|token(?!i[sz])|tokeni[sz]ation[\s_-]?key|credential|(?:verification|security)[\s_-]?code|(?:api|private|access)[\s_-]?key|암호|비밀\s?번호|(?:인증|보안)\s?(?:번호|코드)|패스워드|密码|验证码|パスワード/iu;

/** Whether a caption names a secret, also when its words are joined by case alone ("cardPinCode", "ATMPinCode"). */
export function namesSecret(caption: string): boolean {
	return (
		SECRET_WORDS.test(caption) ||
		SECRET_WORDS.test(caption.replace(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu, " "))
	);
}

const TEXT_ENTRY_ROLES: ReadonlySet<string> = new Set(["AXTextField", "AXSearchField", "AXComboBox", "AXTextArea"]);

const CONTROL_ROLES: ReadonlySet<string> = new Set([
	"AXButton",
	"AXCheckBox",
	"AXRadioButton",
	"AXPopUpButton",
	"AXMenuButton",
	"AXComboBox",
	"AXTextField",
	"AXSearchField",
	"AXSlider",
	"AXIncrementor",
	"AXStepper",
	"AXDisclosureTriangle",
	"AXColorWell",
	"AXSwitch",
	"AXToggle",
	"AXDateField",
	"AXTimeField",
]);

/**
 * Roles whose descendants are what a person keeps in the app, not the app's controls: rows and cells, lists, a web
 * page, a text body, a canvas. A button inside one is named after the row it is in as often as not.
 */
const CONTENT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
	"AXRow",
	"AXCell",
	"AXColumn",
	"AXTable",
	"AXOutline",
	"AXList",
	"AXBrowser",
	"AXGrid",
	"AXCollection",
	"AXWebArea",
	"AXTextArea",
	"AXLayoutArea",
	"AXLayoutItem",
	"AXMenu",
]);

/** Menus that list a person's documents, pages or windows beside their commands: nothing under them is kept. */
const CONTENT_MENUS =
	/recent|history|bookmark|favorite|favourite|reading list|^window$|^tabs?$|^go$|^profiles?$|\uCD5C\uADFC|\uBC29\uBB38 \uAE30\uB85D|\uCC45\uAC08\uD53C|^\uC708\uB3C4\uC6B0$/i;

/** Bundle ids of browsers beyond the ones whose URL OpenCUA reads: their tabs and bookmark bars are a person's too. */
const BROWSER_BUNDLE = /safari|chrome|chromium|firefox|edgemac|brave|opera|vivaldi|browser|orion|duckduckgo|librewolf/i;

export function looksLikeBrowser(bundleId: string): boolean {
	return isBrowserBundle(bundleId) || BROWSER_BUNDLE.test(bundleId);
}

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function wordCount(text: string): number {
	return text.split(" ").length;
}

/** The label as it may be stored, or undefined when it can be a person's content. No context is needed to decide. */
export function chromeLabel(label: string | null | undefined): string | undefined {
	if (typeof label !== "string" || CONTROL_CHARACTERS.test(label.trim())) {
		return undefined;
	}
	const text = collapse(label);
	if (
		text.length === 0 ||
		text.length > MAX_LABEL_LENGTH ||
		wordCount(text) > MAX_LABEL_WORDS ||
		PATH_SEPARATORS.test(text) ||
		text.includes("@") ||
		DOTTED_NAME.test(text) ||
		LONG_NUMBER.test(text) ||
		NUMBER_PAIR.test(text) ||
		(text.match(/\d/g)?.length ?? 0) > MAX_DIGITS ||
		QUOTED.test(text)
	) {
		return undefined;
	}
	return text;
}

/** A sheet's, dialog's or panel's title as it may be stored: a chrome label that is short enough to be a title. */
export function chromeTitle(title: string | null | undefined): string | undefined {
	const text = chromeLabel(title);
	return text === undefined || text.length > MAX_TITLE_LENGTH || wordCount(text) > MAX_TITLE_WORDS ? undefined : text;
}

export function isControlRole(role: string): boolean {
	return CONTROL_ROLES.has(role);
}

export function isContentContainerRole(role: string): boolean {
	return CONTENT_CONTAINER_ROLES.has(role);
}

/**
 * A field that holds a secret: the walk said so, its role says so, or it is a text entry whose caption does (a web
 * form's password input is a plain text field to accessibility). Nothing about one is kept, its caption included.
 */
export function isSecureElement(element: {
	readonly role: string;
	readonly label: string | null;
	readonly secure?: true;
}): boolean {
	return (
		element.secure === true ||
		element.role.includes("Secure") ||
		(TEXT_ENTRY_ROLES.has(element.role) && element.label !== null && namesSecret(element.label))
	);
}

/** What a reply shows in place of a secret field's text. An empty field still reads as empty. */
export const HIDDEN_SECRET = "(hidden: credential field)";

/**
 * The element as a reply may show it: a secret field keeps its caption and place but not what it holds. A text inside
 * one (a web field repeats its value as a static text) hides its label too, since that label is the text. Checks and
 * write read-backs compare the element itself, never this copy.
 */
export function withoutSecret<T extends { role: string; label: string | null; value: string | null; secure?: true }>(
	element: T,
): T {
	if (!isSecureElement(element)) return element;
	const hide = (text: string | null): string | null => (text ? HIDDEN_SECRET : text);
	const namesItself =
		TEXT_ENTRY_ROLES.has(element.role) || element.role.includes("Secure") || OWN_LABEL_ROLE.test(element.role);
	return { ...element, label: namesItself ? element.label : hide(element.label), value: hide(element.value) };
}

/** A control inside a secret field (Show, Clear) names itself, not the secret, so its label is shown. */
const OWN_LABEL_ROLE = /Button|Image|Menu/;

type Entry = Placed & { readonly id: number; readonly children: readonly number[]; readonly secure?: true };

/** A text on one of these is what pressing it does ("Forgot password?"), not the name of a field near it. */
const PRESSED_ROLES: ReadonlySet<string> = new Set([
	"AXLink",
	"AXButton",
	"AXCheckBox",
	"AXRadioButton",
	"AXPopUpButton",
]);

function within(elements: readonly Entry[], roots: readonly Entry[]): ReadonlySet<number> {
	const inside = new Set<number>();
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const pending = roots.flatMap((element) => element.children);
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		if (inside.has(id)) continue;
		inside.add(id);
		pending.push(...(byId.get(id)?.children ?? []));
	}
	return inside;
}

function isEntryRole(role: string): boolean {
	return TEXT_ENTRY_ROLES.has(role) || role.includes("Secure");
}

function captionTexts(elements: readonly Entry[]): Entry[] {
	const held = within(
		elements,
		elements.filter(({ role }) => isEntryRole(role) || PRESSED_ROLES.has(role)),
	);
	return elements.filter(
		(element) => element.role === "AXStaticText" && !held.has(element.id) && /\p{L}/u.test(writtenOn(element)),
	);
}

/** What the marked fields of an earlier read stood under or beside: a heading among it is no new name for one of them. */
function captionsOfMarked(before: readonly Entry[]): ReadonlySet<string> {
	const captions = captionsOf(
		before.filter(({ role }) => isEntryRole(role)),
		captionTexts(before),
	);
	return new Set(
		[...captions].flatMap(([field, { texts }]) =>
			field.secure ? texts.map((text) => normalizeText(writtenOn(text))) : [],
		),
	);
}

/**
 * The ids of fields without a label that go by a caption naming a secret. One keeps what `earlier` made of it when this
 * read does not show its caption, or shows only a hint or a text it was marked beside.
 */
function captionedSecrets(
	elements: readonly Entry[],
	earlier: { readonly wasHidden: (id: number) => boolean; readonly before: readonly Entry[] } | undefined,
): ReadonlySet<number> {
	const entries = elements.filter(({ role }) => isEntryRole(role));
	const fields = entries.filter(({ role, label }) => TEXT_ENTRY_ROLES.has(role) && normalizeText(label) === "");
	if (fields.length === 0) return new Set();
	const texts = captionTexts(elements);
	if (earlier === undefined && !texts.some((text) => namesSecret(writtenOn(text))) && !entries.some(isSecureElement)) {
		return new Set();
	}
	const captions = captionsOf(entries, texts);
	const known = earlier === undefined ? undefined : captionsOfMarked(earlier.before);
	const isSecret = (field: Entry): boolean => {
		const caption = captions.get(field);
		if (caption?.texts.some((text) => isSecureElement(text) || namesSecret(writtenOn(text)))) return true;
		if (earlier?.wasHidden(field.id) !== true) return false;
		return caption?.certain !== true || caption.texts.every((text) => known?.has(normalizeText(writtenOn(text))));
	};
	return new Set(fields.filter(isSecret).map(({ id }) => id));
}

/**
 * The same tree with every field captioned as a secret, and everything inside a secret field, marked secure, so its text
 * is hidden wherever it is shown. For a read of one part of a window, `chosen` is the element it was read from, in the
 * read `before`: a part of a secret field is secret, as is one `before` no longer tells of, and a field whose caption lies outside the
 * part keeps its mark. When
 * ids do not carry over between reads (`sameIds` false), one marked field under `chosen` marks every such field.
 */
export function markSecretContents<T extends Entry>(
	elements: T[],
	part?: { readonly before: readonly Entry[]; readonly chosen: number; readonly sameIds: boolean },
): T[] {
	const root = part?.before.find(({ id }) => id === part.chosen);
	const inside = part !== undefined && (root === undefined || isSecureElement(root));
	const marked = new Set(part?.before.filter(({ secure }) => secure === true).map(({ id }) => id));
	const anyMarked =
		part !== undefined && root !== undefined && [...within(part.before, [root])].some((id) => marked.has(id));
	const wasHidden = (id: number): boolean => (part?.sameIds ? marked.has(id) : anyMarked);
	const captioned = captionedSecrets(
		elements,
		part === undefined || marked.size === 0 ? undefined : { wasHidden, before: part.before },
	);
	const contents = within(
		elements,
		elements.filter((element) => isSecureElement(element) || captioned.has(element.id)),
	);
	if (!inside && captioned.size === 0 && contents.size === 0) return elements;
	return elements.map((element) =>
		inside || captioned.has(element.id) || contents.has(element.id) ? { ...element, secure: true as const } : element,
	);
}

/** Where the tree, already marked, draws the text of secret fields: what an image of it must not show. */
export function secretFrames(elements: readonly (Placed & { readonly secure?: true })[]): Rect[] {
	return elements.flatMap((element) => {
		const { role, value, frame } = element;
		const written = TEXT_ENTRY_ROLES.has(role) || role.includes("Secure") ? value !== "" : role === "AXStaticText";
		const drawn = frame !== undefined && frame.width > 0 && frame.height > 0;
		return written && drawn && isSecureElement(element) ? [{ ...frame }] : [];
	});
}

interface SeenText {
	readonly text: string;
	/** Where it is drawn, in the space of the element frames. */
	readonly box: Rect;
}

/** Whether accessibility tells of any text or field in the window, rather than of its frame and buttons alone. */
export function tellsOfContent(elements: readonly Placed[]): boolean {
	return elements.some(
		(element) => TEXT_ENTRY_ROLES.has(element.role) || (element.role === "AXStaticText" && writtenOn(element) !== ""),
	);
}

/** Points along a line of text at which it is looked up among the elements. */
const LINE_SAMPLES = 20;

/**
 * The texts an image shows that no element of the window accounts for: less than half the line lies on a text, a field
 * or a control. A window, a page or a group is no account of what is drawn in it.
 */
export function unreadTexts<S extends SeenText>(seen: readonly S[], elements: readonly Placed[]): S[] {
	const read = elements.flatMap((element) => {
		const { role, frame } = element;
		const isContent = role === "AXStaticText" || TEXT_ENTRY_ROLES.has(role) || isControlRole(role);
		return isContent && frame !== undefined && writtenOn(element) !== "" ? [frame] : [];
	});
	const title = normalizeText(elements.find(({ role }) => role === "AXWindow")?.label);
	return seen.filter(({ text, box }) => {
		if (normalizeText(text) === title) return false;
		const y = box.y + box.height / 2;
		const accounted = Array.from(
			{ length: LINE_SAMPLES },
			(_, index) => box.x + ((index + 0.5) * box.width) / LINE_SAMPLES,
		);
		const found = accounted.filter((x) =>
			read.some(
				(frame) => x >= frame.x && x <= frame.x + frame.width && y >= frame.y && y <= frame.y + frame.height,
			),
		);
		return found.length * 2 < LINE_SAMPLES;
	});
}

/** The state as a reply may show it: the text of secret fields is hidden in the tree and in every diff entry. */
export function withoutSecrets<T extends Pick<AppState, "elements" | "axChanges">>(state: T): T {
	const { axChanges } = state;
	return {
		...state,
		elements: state.elements.map(withoutSecret),
		...(axChanges === undefined
			? {}
			: {
					axChanges: {
						added: axChanges.added.map(withoutSecret),
						removed: axChanges.removed.map(withoutSecret),
						changed: axChanges.changed.map((entry) => ({
							...entry,
							before: withoutSecret(entry.before),
							after: withoutSecret(entry.after),
						})),
					},
				}),
	};
}

/**
 * The menu path as it may be stored, or undefined: every title must be a chrome label, and no title above the last may
 * name a menu that lists a person's things (Open Recent, History, Window).
 */
export function safeMenuPath(path: readonly string[]): string[] | undefined {
	if (path.length === 0) {
		return undefined;
	}
	const titles: string[] = [];
	for (const [depth, title] of path.entries()) {
		const text = chromeLabel(title);
		if (text === undefined || (depth < path.length - 1 && CONTENT_MENUS.test(text))) {
			return undefined;
		}
		titles.push(text);
	}
	return titles;
}

function withoutEllipsis(text: string): string {
	return text.replace(/(?:\u2026|\.{3})$/, "").trim();
}

/** Whether `label` is `literal`, holds it, or is a cut-off piece of it. Both are already normalized. */
function carries(label: string, literal: string): boolean {
	if (label === literal) {
		return true;
	}
	if (literal.length >= MIN_CONTAINED_LITERAL && label.includes(literal)) {
		return true;
	}
	return label.length >= MIN_FRAGMENT && literal.includes(label);
}

/**
 * What the agent typed, wrote, pasted or named in this session. A label that carries any of it is refused from then
 * on: text typed into a field comes back as a window title, a tab, a row, and must not come back as knowledge.
 */
export class Taint {
	private readonly literals = new Set<string>();

	add(text: string | null | undefined): void {
		const literal = normalizeText(text);
		if (literal.length > 0) {
			this.literals.add(literal);
		}
	}

	/** A file path: the whole path, its last name and that name without its extension. */
	addPath(path: string | null | undefined): void {
		if (typeof path !== "string") {
			return;
		}
		this.add(path);
		const name = path
			.split(/[/\\]/)
			.filter((part) => part.length > 0)
			.at(-1);
		this.add(name);
		this.add(name?.replace(/\.[^.]+$/, ""));
	}

	covers(label: string): boolean {
		const text = withoutEllipsis(normalizeText(label));
		if (text.length === 0) {
			return false;
		}
		for (const literal of this.literals) {
			if (carries(text, literal)) {
				return true;
			}
		}
		return false;
	}
}

/** What a label is checked against beyond its own wording: the titles on screen and what the agent typed. */
export interface PrivacyScope {
	readonly appName: string;
	/** Titles of the app's windows now. One that is only the app's name is no document's title. */
	readonly titles: readonly string[];
	readonly taint: Taint;
}

/**
 * The label as it may be stored for a control read in `scope`, or undefined. On top of {@link chromeLabel}: it must not
 * repeat a window title (a tab or a Window menu item carries the document's name), the control's own value (a popup
 * titled with its selection), or anything the agent typed.
 */
export function scopedLabel(
	label: string | null | undefined,
	scope: PrivacyScope,
	ownValue?: string | null,
): string | undefined {
	const text = chromeLabel(label);
	if (text === undefined) {
		return undefined;
	}
	const normalized = withoutEllipsis(normalizeText(text));
	if (normalized.length === 0 || normalized === normalizeText(ownValue) || scope.taint.covers(text)) {
		return undefined;
	}
	const appName = normalizeText(scope.appName);
	for (const title of scope.titles) {
		const windowTitle = normalizeText(title);
		if (windowTitle.length < MIN_CONTAINED_LITERAL || windowTitle === appName) {
			continue;
		}
		if (carries(normalized, windowTitle)) {
			return undefined;
		}
	}
	return text;
}
