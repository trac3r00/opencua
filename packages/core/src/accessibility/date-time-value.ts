import type { AXTreeElement } from "./types.js";

/**
 * The value of a control that holds a date, a time or both (AppKit's date picker, a web page's date field). Such a
 * control holds an instant, not text, so it is read as one fixed form whatever the person's locale shows
 * (`2027-01-15`, `09:00`, `2027-01-15 09:00`: the Gregorian calendar and the 24-hour clock, on the local time zone),
 * and it is written from any of the forms an agent writes a date in. A form that can be read two ways is refused
 * with the reason instead of guessed: a wrong date set without a word is worse than a write that has to be repeated.
 */

const DATE_TIME_PICKER_ROLES: ReadonlySet<string> = new Set(["AXDateTimeArea", "AXDateField", "AXTimeField"]);

export function isDateTimePickerRole(role: string): boolean {
	return DATE_TIME_PICKER_ROLES.has(role);
}

/** The forms a date or time may be written in, as a refusal names them. */
export const DATE_TIME_FORMS =
	"a date as 2027-01-15 or 15 January 2027, a time as 09:00 or 9:00 AM, or both as 2027-01-15 09:00";

/** The components named by a date, a time or both. A date names its year and month, a time its hour and minute. */
export interface DateTimeFields {
	readonly year?: number;
	readonly month?: number;
	readonly day?: number;
	readonly hour?: number;
	readonly minute?: number;
	readonly second?: number;
}

/** Which components a picker shows: the only ones it is read as, and the only ones that can be set through it. */
export interface DateTimeShape {
	readonly date: "none" | "year-month" | "year-month-day";
	readonly time: "none" | "hour-minute" | "hour-minute-second";
}

const EVERY_COMPONENT: DateTimeShape = { date: "year-month-day", time: "hour-minute-second" };

/** AppKit's NSDatePickerElementFlags, which a picker reports as its AXDateTimeComponents. */
const HOUR_MINUTE = 0x0c;
const HOUR_MINUTE_SECOND = 0x0e;
const YEAR_MONTH = 0xc0;
const YEAR_MONTH_DAY = 0xe0;

/** What a picker shows, from its AXDateTimeComponents. One that reports none is read whole, so nothing is hidden. */
export function shapeFromPickerElements(flags: number | undefined): DateTimeShape {
	const bits = flags === undefined || !Number.isFinite(flags) ? 0 : Math.trunc(flags);
	const shows = (mask: number): boolean => (bits & mask) === mask;
	const date = shows(YEAR_MONTH_DAY) ? "year-month-day" : shows(YEAR_MONTH) ? "year-month" : "none";
	const time = shows(HOUR_MINUTE_SECOND) ? "hour-minute-second" : shows(HOUR_MINUTE) ? "hour-minute" : "none";
	return date === "none" && time === "none" ? EVERY_COMPONENT : { date, time };
}

function pad(value: number, width = 2): string {
	return String(value).padStart(width, "0");
}

function fieldsText(fields: DateTimeFields): string {
	const parts: string[] = [];
	if (fields.year !== undefined && fields.month !== undefined) {
		parts.push(`${pad(fields.year, 4)}-${pad(fields.month)}${fields.day === undefined ? "" : `-${pad(fields.day)}`}`);
	}
	if (fields.hour !== undefined && fields.minute !== undefined) {
		parts.push(
			`${pad(fields.hour)}:${pad(fields.minute)}${fields.second === undefined ? "" : `:${pad(fields.second)}`}`,
		);
	}
	return parts.join(" ");
}

/** The components of an instant (epoch milliseconds) that a picker of this shape shows, on the local clock. */
export function shownDateTimeFields(instant: number, shape: DateTimeShape): DateTimeFields {
	const at = new Date(instant);
	return {
		...(shape.date === "none" ? {} : { year: at.getFullYear(), month: at.getMonth() + 1 }),
		...(shape.date === "year-month-day" ? { day: at.getDate() } : {}),
		...(shape.time === "none" ? {} : { hour: at.getHours(), minute: at.getMinutes() }),
		...(shape.time === "hour-minute-second" ? { second: at.getSeconds() } : {}),
	};
}

/** A picker's instant (epoch milliseconds) as the text an observation shows for it. */
export function formatDateTime(instant: number, shape: DateTimeShape): string {
	return fieldsText(shownDateTimeFields(instant, shape));
}

export type ParsedDateTime = { readonly fields: DateTimeFields } | { readonly problem: string };

const NOT_A_DATE_OR_TIME = `not a date or time: write ${DATE_TIME_FORMS}`;
const MONTHS = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
];

const TIME = String.raw`(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(a\.?m\.?|p\.?m\.?)?`;
const TIME_ONLY = new RegExp(`^${TIME}$`, "i");
/** A date, then "T", a space, a comma or "at", then a time. The date is matched lazily, so the time is the last one. */
const DATE_THEN_TIME = new RegExp(`^(.+?)(?:t|,?\\s+(?:at\\s+)?)${TIME}$`, "i");
/** An instant with its own time zone (RFC 3339): it names one moment, which is read on the local clock. */
const ZONED = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(z|[+-]\d{2}(?::?\d{2})?)$/i;
const YEAR_FIRST = /^(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?$/;
const YEAR_LAST = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/;
const TWO_DIGIT_YEAR = /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2}$/;
const WEEKDAY = /^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i;
const DAY_MONTH_YEAR = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})$/i;
const MONTH_DAY_YEAR = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i;
const MONTH_YEAR = /^([a-z]+)\.?,?\s+(\d{4})$/i;

function monthNamed(name: string | undefined): number | undefined {
	const lower = (name ?? "").toLowerCase();
	if (lower.length < 3) {
		return undefined;
	}
	const index = MONTHS.findIndex((month) => month.startsWith(lower));
	return index === -1 ? undefined : index + 1;
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) {
		return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
	}
	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function checkedDate(year: number, month: number, day: number | undefined): ParsedDateTime {
	if (!(month >= 1 && month <= 12)) {
		return { problem: `there is no month ${month}` };
	}
	if (!(year >= 1)) {
		return { problem: `there is no year ${year}` };
	}
	if (day !== undefined && !(day >= 1 && day <= daysInMonth(year, month))) {
		return { problem: `${MONTHS[month - 1]} ${year} has no day ${day}` };
	}
	return { fields: { year, month, ...(day === undefined ? {} : { day }) } };
}

function parseDate(text: string): ParsedDateTime {
	const yearFirst = YEAR_FIRST.exec(text);
	if (yearFirst !== null) {
		return checkedDate(
			Number(yearFirst[1]),
			Number(yearFirst[2]),
			yearFirst[3] === undefined ? undefined : Number(yearFirst[3]),
		);
	}
	const yearLast = YEAR_LAST.exec(text);
	if (yearLast !== null) {
		const [first, second, year] = [Number(yearLast[1]), Number(yearLast[2]), Number(yearLast[3])];
		// Month first or day first is told only by a number too large to be a month.
		if (first <= 12 && second <= 12 && first !== second) {
			return {
				problem: `${text} is ambiguous (${first} and ${second} can each be the month): write it as ${year}-MM-DD`,
			};
		}
		return first > 12 ? checkedDate(year, second, first) : checkedDate(year, first, second);
	}
	if (TWO_DIGIT_YEAR.test(text)) {
		return { problem: `${text} needs a four-digit year: write it as 2027-01-15` };
	}
	const named = text.replace(WEEKDAY, "");
	const dayFirst = DAY_MONTH_YEAR.exec(named);
	const monthFirst = dayFirst === null ? MONTH_DAY_YEAR.exec(named) : null;
	const monthOnly = dayFirst === null && monthFirst === null ? MONTH_YEAR.exec(named) : null;
	const month = monthNamed(dayFirst?.[2] ?? monthFirst?.[1] ?? monthOnly?.[1]);
	if (month === undefined) {
		return { problem: NOT_A_DATE_OR_TIME };
	}
	if (monthOnly !== null) {
		return checkedDate(Number(monthOnly[2]), month, undefined);
	}
	return checkedDate(Number(dayFirst?.[3] ?? monthFirst?.[3]), month, Number(dayFirst?.[1] ?? monthFirst?.[2]));
}

function parseTime(
	hourText: string | undefined,
	minuteText: string | undefined,
	secondText: string | undefined,
	meridiemText: string | undefined,
): ParsedDateTime {
	// A bare number is no time: it has to say its minutes or its half of the day.
	if (hourText === undefined || (minuteText === undefined && meridiemText === undefined)) {
		return { problem: NOT_A_DATE_OR_TIME };
	}
	const hour = Number(hourText);
	const minute = minuteText === undefined ? 0 : Number(minuteText);
	const second = secondText === undefined ? undefined : Number(secondText);
	if (meridiemText === undefined ? hour > 23 : hour < 1 || hour > 12) {
		return { problem: `there is no hour ${hourText}${meridiemText === undefined ? "" : ` ${meridiemText}`}` };
	}
	if (minute > 59) {
		return { problem: `there is no minute ${minute}` };
	}
	if (second !== undefined && second > 59) {
		return { problem: `there is no second ${second}` };
	}
	const afternoon = meridiemText?.toLowerCase().startsWith("p") === true;
	return {
		fields: {
			hour: meridiemText === undefined ? hour : (hour % 12) + (afternoon ? 12 : 0),
			minute,
			...(second === undefined ? {} : { second }),
		},
	};
}

function parseZoned(match: RegExpExecArray): ParsedDateTime {
	const date = checkedDate(Number(match[1]), Number(match[2]), Number(match[3]));
	const time = parseTime(match[4], match[5], match[6], undefined);
	if ("problem" in date) {
		return date;
	}
	if ("problem" in time) {
		return time;
	}
	const zone = (match[7] ?? "z").toLowerCase();
	const offset =
		zone === "z"
			? 0
			: (zone.startsWith("-") ? -1 : 1) *
				(Number(zone.slice(1, 3)) * 60 + Number(zone.replace(":", "").slice(3, 5)));
	const at = new Date(
		Date.UTC(
			date.fields.year ?? 0,
			(date.fields.month ?? 1) - 1,
			date.fields.day,
			time.fields.hour,
			time.fields.minute,
			time.fields.second ?? 0,
		) -
			offset * 60_000,
	);
	return {
		fields: {
			year: at.getFullYear(),
			month: at.getMonth() + 1,
			day: at.getDate(),
			hour: at.getHours(),
			minute: at.getMinutes(),
			...(time.fields.second === undefined ? {} : { second: at.getSeconds() }),
		},
	};
}

/** The components a date, a time or both names, or why the text is none of them. */
export function parseDateTimeText(raw: string): ParsedDateTime {
	const text = raw.trim().replace(/\s+/g, " ");
	const zoned = ZONED.exec(text);
	if (zoned !== null) {
		return parseZoned(zoned);
	}
	const time = TIME_ONLY.exec(text);
	if (time !== null) {
		return parseTime(time[1], time[2], time[3], time[4]);
	}
	const both = DATE_THEN_TIME.exec(text);
	if (both === null) {
		return parseDate(text);
	}
	const date = parseDate(both[1] ?? "");
	if ("problem" in date) {
		return date;
	}
	const clock = parseTime(both[2], both[3], both[4], both[5]);
	return "problem" in clock ? clock : { fields: { ...date.fields, ...clock.fields } };
}

/**
 * The instant (epoch milliseconds) a picker holds once `fields` are set on it. Only what the picker shows can be set
 * through it, as for a person at it: the time of day behind a date picker and the day behind a time picker are kept,
 * and a request that names a component the picker does not show is refused with what it does show.
 */
export function resolveDateTime(
	current: number,
	fields: DateTimeFields,
	shape: DateTimeShape,
): { readonly instant: number } | { readonly problem: string } {
	const { year, month, hour, minute } = fields;
	if (year !== undefined && month !== undefined) {
		if (shape.date === "none") {
			return { problem: "the picker shows no date, only a time: write the time alone, as 09:00" };
		}
		if (fields.day !== undefined && shape.date === "year-month") {
			return { problem: "the picker shows no day, only a year and a month: write it as 2027-01" };
		}
		if (fields.day === undefined && shape.date === "year-month-day") {
			return { problem: "the picker shows a full date: give the day too, as 2027-01-15" };
		}
	}
	if (hour !== undefined && minute !== undefined) {
		if (shape.time === "none") {
			return { problem: "the picker shows no time, only a date: write the date alone, as 2027-01-15" };
		}
		if (shape.time === "hour-minute" && (fields.second ?? 0) !== 0) {
			return { problem: "the picker shows no seconds: write the time as 09:00" };
		}
	}
	const at = new Date(current);
	if (year !== undefined && month !== undefined) {
		at.setFullYear(year, month - 1, fields.day ?? Math.min(at.getDate(), daysInMonth(year, month)));
	}
	if (hour !== undefined && minute !== undefined) {
		at.setHours(hour, minute, shape.time === "hour-minute-second" ? (fields.second ?? 0) : at.getSeconds());
		if (at.getHours() !== hour || at.getMinutes() !== minute) {
			return { problem: "that time does not exist on that day in the local time zone (the clocks change)" };
		}
	}
	return { instant: at.getTime() };
}

const COMPONENTS = ["year", "month", "day", "hour", "minute", "second"] as const;

/**
 * Whether a picker's value, read back as an observation shows it, is what `requested` asked for, in whatever form it
 * was written. Every component the request names must be shown and equal; seconds of zero match a picker that shows
 * none.
 */
export function dateTimeValueMatches(observed: string | null, requested: string): boolean {
	if (observed === null) {
		return false;
	}
	const shown = parseDateTimeText(observed);
	const asked = parseDateTimeText(requested);
	if ("problem" in shown || "problem" in asked) {
		return false;
	}
	return COMPONENTS.every((component) => {
		const wanted = asked.fields[component];
		const held = shown.fields[component];
		return wanted === undefined || wanted === held || (component === "second" && wanted === 0 && held === undefined);
	});
}

/** One field of a picker that is made of a field per component. */
export type DateTimeComponent = (typeof COMPONENTS)[number] | "meridiem";

const COMPONENT_LABELS: readonly (readonly [DateTimeComponent, RegExp])[] = [
	["meridiem", /\bam\s*\/\s*pm\b|\bmeridiem\b/i],
	["year", /\byears?\b/i],
	["month", /\bmonths?\b/i],
	["day", /\bdays?\b/i],
	["hour", /\bhours?\b/i],
	["minute", /\bminutes?\b/i],
	["second", /\bseconds?\b/i],
];

/** The component a field holds, told by its label; undefined for anything else (a weekday is not a day to set). */
export function dateTimeComponentOf(label: string | null | undefined): DateTimeComponent | undefined {
	if (label === null || label === undefined || /\bweek/i.test(label)) {
		return undefined;
	}
	return COMPONENT_LABELS.find(([, pattern]) => pattern.test(label))?.[0];
}

/**
 * What each component field is written for `fields`. With a meridiem field the hour goes on the 12-hour clock and the
 * half of the day into that field.
 */
export function dateTimeComponentTexts(
	fields: DateTimeFields,
	meridiemField: boolean,
): ReadonlyMap<DateTimeComponent, string> {
	const texts = new Map<DateTimeComponent, string>();
	if (fields.year !== undefined && fields.month !== undefined) {
		texts.set("year", String(fields.year));
		texts.set("month", String(fields.month));
		if (fields.day !== undefined) {
			texts.set("day", String(fields.day));
		}
	}
	if (fields.hour !== undefined && fields.minute !== undefined) {
		texts.set("hour", String(meridiemField ? fields.hour % 12 || 12 : fields.hour));
		texts.set("minute", pad(fields.minute));
		if (fields.second !== undefined) {
			texts.set("second", pad(fields.second));
		}
		if (meridiemField) {
			texts.set("meridiem", fields.hour < 12 ? "AM" : "PM");
		}
	}
	return texts;
}

/** The value the component fields of a picker spell, or null when they hold neither a whole date nor a whole time. */
export function composeDateTimeValue(parts: ReadonlyMap<string, string>): string | null {
	const numberOf = (component: DateTimeComponent): number | undefined => {
		const text = parts.get(component)?.trim();
		return text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined;
	};
	const year = numberOf("year");
	const month = numberOf("month") ?? monthNamed(parts.get("month")?.trim());
	const date = year === undefined || month === undefined ? undefined : checkedDate(year, month, numberOf("day"));
	const meridiem = parts.get("meridiem")?.trim().toLowerCase();
	const hour = numberOf("hour");
	const minute = numberOf("minute");
	const second = numberOf("second");
	const time =
		hour === undefined || minute === undefined
			? undefined
			: parseTime(
					String(hour),
					String(minute),
					second === undefined ? undefined : String(second),
					meridiem?.startsWith("a") === true || meridiem?.startsWith("p") === true ? meridiem : undefined,
				);
	const text = fieldsText({
		...(date !== undefined && "fields" in date ? date.fields : {}),
		...(time !== undefined && "fields" in time ? time.fields : {}),
	});
	return text === "" ? null : text;
}

/** How far under a picker its component fields are looked for: the picker's children, or one group below them. */
export const COMPONENT_FIELD_DEPTH = 2;

function collectComponentValues(
	elements: readonly AXTreeElement[],
	ids: readonly number[],
	parts: Map<DateTimeComponent, string>,
	depth: number,
): void {
	for (const id of ids) {
		const child = elements[id];
		if (child === undefined) {
			continue;
		}
		const component = dateTimeComponentOf(child.label);
		if (component === undefined) {
			if (depth > 1) {
				collectComponentValues(elements, child.children, parts, depth - 1);
			}
		} else if (child.value !== null && !parts.has(component)) {
			parts.set(component, child.value);
		}
	}
}

/**
 * Give each picker that has no value of its own, and is made of a field per component, the value its fields spell,
 * so it is read like any other picker. `elements` is one walk, where an element's id is its position.
 */
export function composePickerValues(elements: AXTreeElement[]): void {
	for (const element of elements) {
		if (element.value !== null || !isDateTimePickerRole(element.role)) {
			continue;
		}
		const parts = new Map<DateTimeComponent, string>();
		collectComponentValues(elements, element.children, parts, COMPONENT_FIELD_DEPTH);
		const value = composeDateTimeValue(parts);
		if (value !== null) {
			element.value = value;
		}
	}
}

/**
 * The keys a person types into a picker to enter `fields`: each component in the order of the locale's own date and
 * time, in plain digits, with the locale's separator between them (a picker moves to its next component on one), and
 * the first letter of the half of the day where the locale's clock has one.
 */
export function dateTimeKeyboardText(fields: DateTimeFields, locale?: string): string {
	const at = new Date(2000, 0, 1);
	at.setFullYear(fields.year ?? 2000, (fields.month ?? 1) - 1, fields.day ?? 1);
	at.setHours(fields.hour ?? 0, fields.minute ?? 0, fields.second ?? 0);
	const typed = (options: Intl.DateTimeFormatOptions): string => {
		const parts = new Intl.DateTimeFormat(locale, { ...options, numberingSystem: "latn" }).formatToParts(at);
		// A literal after the last component (the full stop that ends a Korean date) is not typed.
		const components = parts.map((part) => part.type !== "literal").lastIndexOf(true) + 1;
		return parts
			.slice(0, components)
			.map((part) => {
				if (part.type === "literal") {
					return part.value.trim().charAt(0) || " ";
				}
				if (part.type === "dayPeriod") {
					return (fields.hour ?? 0) < 12 ? "A" : "P";
				}
				const digits = Number.parseInt(part.value, 10);
				return part.type === "minute" || part.type === "second" ? pad(digits) : String(digits);
			})
			.join("");
	};
	const texts: string[] = [];
	if (fields.year !== undefined && fields.month !== undefined) {
		texts.push(typed({ year: "numeric", month: "numeric", ...(fields.day === undefined ? {} : { day: "numeric" }) }));
	}
	if (fields.hour !== undefined && fields.minute !== undefined) {
		texts.push(
			typed({ hour: "numeric", minute: "2-digit", ...(fields.second === undefined ? {} : { second: "2-digit" }) }),
		);
	}
	return texts.join(" ");
}
