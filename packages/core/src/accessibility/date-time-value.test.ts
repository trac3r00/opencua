import { describe, expect, it } from "bun:test";
import {
	composeDateTimeValue,
	dateTimeComponentOf,
	dateTimeComponentTexts,
	dateTimeKeyboardText,
	dateTimeValueMatches,
	formatDateTime,
	isDateTimePickerRole,
	parseDateTimeText,
	resolveDateTime,
	shapeFromPickerElements,
} from "./date-time-value.js";

/** A local wall-clock instant, so no assertion depends on the machine's time zone. */
function local(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
	return new Date(year, month - 1, day, hour, minute, second).getTime();
}

const DATE_ONLY = shapeFromPickerElements(224);
const TIME_ONLY = shapeFromPickerElements(12);
const DATE_AND_TIME = shapeFromPickerElements(236);

describe("#given the element flags a picker reports as AXDateTimeComponents", () => {
	it.each([
		[224, { date: "year-month-day", time: "none" }],
		[192, { date: "year-month", time: "none" }],
		[12, { date: "none", time: "hour-minute" }],
		[14, { date: "none", time: "hour-minute-second" }],
		[236, { date: "year-month-day", time: "hour-minute" }],
		[238, { date: "year-month-day", time: "hour-minute-second" }],
	] as const)("#when the flags are %i #then the shape names what the picker shows", (flags, shape) => {
		expect(shapeFromPickerElements(flags)).toEqual(shape);
	});

	it("#when a picker reports no flags #then every component counts as shown, so nothing of its value is hidden", () => {
		expect(shapeFromPickerElements(undefined)).toEqual({ date: "year-month-day", time: "hour-minute-second" });
		expect(shapeFromPickerElements(0)).toEqual({ date: "year-month-day", time: "hour-minute-second" });
	});
});

describe("#given a picker's instant and what it shows", () => {
	const instant = local(2027, 1, 5, 9, 4, 7);

	it.each([
		[224, "2027-01-05"],
		[192, "2027-01"],
		[12, "09:04"],
		[14, "09:04:07"],
		[236, "2027-01-05 09:04"],
		[238, "2027-01-05 09:04:07"],
	])("#when it shows flags %i #then the value reads %s", (flags, text) => {
		expect(formatDateTime(instant, shapeFromPickerElements(flags))).toBe(text);
	});

	it("#when the time is past noon #then it reads on the 24-hour clock", () => {
		expect(formatDateTime(local(2027, 1, 15, 21, 30), TIME_ONLY)).toBe("21:30");
	});
});

describe("#given a date or time as an agent writes it", () => {
	it.each([
		["2027-01-15", { year: 2027, month: 1, day: 15 }],
		["2027/1/5", { year: 2027, month: 1, day: 5 }],
		["2027-01", { year: 2027, month: 1 }],
		["15 January 2027", { year: 2027, month: 1, day: 15 }],
		["January 15, 2027", { year: 2027, month: 1, day: 15 }],
		["Jan 15 2027", { year: 2027, month: 1, day: 15 }],
		["Friday, January 15th, 2027", { year: 2027, month: 1, day: 15 }],
		["January 2027", { year: 2027, month: 1 }],
		["1/15/2027", { year: 2027, month: 1, day: 15 }],
		["15/1/2027", { year: 2027, month: 1, day: 15 }],
		["5/5/2027", { year: 2027, month: 5, day: 5 }],
		["9:00 AM", { hour: 9, minute: 0 }],
		["9:05pm", { hour: 21, minute: 5 }],
		["12:30 a.m.", { hour: 0, minute: 30 }],
		["12 PM", { hour: 12, minute: 0 }],
		["21:15", { hour: 21, minute: 15 }],
		["09:00:30", { hour: 9, minute: 0, second: 30 }],
		["2027-01-15 09:00", { year: 2027, month: 1, day: 15, hour: 9, minute: 0 }],
		["2027-01-15T09:00:30", { year: 2027, month: 1, day: 15, hour: 9, minute: 0, second: 30 }],
		["January 15, 2027 at 9:00 AM", { year: 2027, month: 1, day: 15, hour: 9, minute: 0 }],
		["  15 Jan 2027,  4:45 pm ", { year: 2027, month: 1, day: 15, hour: 16, minute: 45 }],
	])("#when the text is %j #then it names those components", (text, fields) => {
		expect(parseDateTimeText(text)).toEqual({ fields });
	});

	it("#when the text carries a time zone #then it names that instant on the local clock", () => {
		const parsed = parseDateTimeText("2027-01-15T14:00:00Z");
		const instant = new Date(Date.UTC(2027, 0, 15, 14, 0, 0));

		expect(parsed).toEqual({
			fields: {
				year: instant.getFullYear(),
				month: instant.getMonth() + 1,
				day: instant.getDate(),
				hour: instant.getHours(),
				minute: instant.getMinutes(),
				second: instant.getSeconds(),
			},
		});
	});

	it.each([
		["3/4/2027", /ambiguous/],
		["1/15/27", /four-digit year/],
		["2027-02-30", /no day 30/],
		["2027-13-01", /month/],
		["25:00", /hour/],
		["9:75", /minute/],
		["13:00 PM", /hour/],
		["9", /not a date or time/],
		["tomorrow", /not a date or time/],
		["", /not a date or time/],
	])("#when the text is %j #then it is refused with the reason, not guessed", (text, reason) => {
		const parsed = parseDateTimeText(text);

		expect(parsed).toHaveProperty("problem");
		expect("problem" in parsed ? parsed.problem : "").toMatch(reason);
	});
});

describe("#given a picker holding 5 December 2026 at 10:30:20", () => {
	const current = local(2026, 12, 5, 10, 30, 20);
	const fieldsOf = (text: string) => {
		const parsed = parseDateTimeText(text);
		if ("problem" in parsed) throw new Error(parsed.problem);
		return parsed.fields;
	};

	it("#when a date is set on a date picker #then the day changes and the time of day it held is kept", () => {
		expect(resolveDateTime(current, fieldsOf("2027-01-15"), DATE_ONLY)).toEqual({
			instant: local(2027, 1, 15, 10, 30, 20),
		});
	});

	it("#when a time is set on a time picker #then the time changes and the day it held is kept", () => {
		expect(resolveDateTime(current, fieldsOf("9:00 AM"), TIME_ONLY)).toEqual({
			instant: local(2026, 12, 5, 9, 0, 20),
		});
	});

	it("#when only a date is set on a date and time picker #then its time is left as it was", () => {
		expect(resolveDateTime(current, fieldsOf("15 January 2027"), DATE_AND_TIME)).toEqual({
			instant: local(2027, 1, 15, 10, 30, 20),
		});
	});

	it("#when a date and a time are set on a date and time picker #then both change", () => {
		expect(resolveDateTime(current, fieldsOf("2027-01-15 09:00"), DATE_AND_TIME)).toEqual({
			instant: local(2027, 1, 15, 9, 0, 20),
		});
	});

	it("#when a month is set on a month picker whose day the month lacks #then the day is the month's last", () => {
		expect(resolveDateTime(local(2027, 1, 31, 8), fieldsOf("2027-02"), shapeFromPickerElements(192))).toEqual({
			instant: local(2027, 2, 28, 8),
		});
	});

	it.each([
		["2027-01-15 09:00", DATE_ONLY, /shows no time/],
		["2027-01-15", TIME_ONLY, /shows no date/],
		["09:00:30", TIME_ONLY, /shows no seconds/],
		["2027-01", DATE_ONLY, /day/],
		["2027-01-15", shapeFromPickerElements(192), /shows no day/],
	] as const)("#when %j names a component the picker does not show #then it is refused", (text, shape, reason) => {
		const resolved = resolveDateTime(current, fieldsOf(text), shape);

		expect("problem" in resolved ? resolved.problem : "").toMatch(reason);
	});

	it("#when seconds of zero are given to a picker that shows none #then the time is taken without them", () => {
		expect(resolveDateTime(current, fieldsOf("09:00:00"), TIME_ONLY)).toEqual({
			instant: local(2026, 12, 5, 9, 0, 20),
		});
	});
});

describe("#given a value read back from a picker after a write", () => {
	it.each([
		["2027-01-15", "15 January 2027"],
		["2027-01-15", "1/15/2027"],
		["2027-01-15 09:00", "2027-01-15"],
		["2027-01-15 09:00", "January 15, 2027 at 9:00 AM"],
		["09:00", "9:00 AM"],
		["09:00", "09:00:00"],
		["2027-01", "January 2027"],
	])("#when the picker reads %j and %j was asked #then the write is read back", (observed, requested) => {
		expect(dateTimeValueMatches(observed, requested)).toBe(true);
	});

	it.each([
		["2027-01-14", "15 January 2027"],
		["2027-01-15", "2027-01-15 09:00"],
		["09:00", "9:00 PM"],
		["09:00", "09:00:30"],
		["2027-01", "2027-01-15"],
		[null, "2027-01-15"],
		["2027-01-15", "soon"],
		["Friday", "2027-01-15"],
	])("#when the picker reads %j and %j was asked #then the write is not read back", (observed, requested) => {
		expect(dateTimeValueMatches(observed, requested)).toBe(false);
	});
});

describe("#given a picker made of one field per component", () => {
	it.each([
		["Month", "month"],
		["day", "day"],
		["Year", "year"],
		["Hours", "hour"],
		["minutes", "minute"],
		["Seconds", "second"],
		["AM/PM", "meridiem"],
		["Day of week", undefined],
		["Notes", undefined],
		[null, undefined],
	] as const)("#when a field is labelled %j #then it is the %s field", (label, component) => {
		expect(dateTimeComponentOf(label)).toBe(component);
	});

	it("#when a date and time are written with a meridiem field #then the hour is on the 12-hour clock", () => {
		const texts = dateTimeComponentTexts({ year: 2027, month: 1, day: 15, hour: 21, minute: 5 }, true);

		expect(Object.fromEntries(texts)).toEqual({
			year: "2027",
			month: "1",
			day: "15",
			hour: "9",
			minute: "05",
			meridiem: "PM",
		});
	});

	it("#when there is no meridiem field #then the hour is on the 24-hour clock", () => {
		expect(Object.fromEntries(dateTimeComponentTexts({ hour: 21, minute: 5 }, false))).toEqual({
			hour: "21",
			minute: "05",
		});
	});

	it.each([
		[{ month: "1", day: "15", year: "2027" }, "2027-01-15"],
		[{ month: "January", day: "15", year: "2027" }, "2027-01-15"],
		[{ hour: "9", minute: "05", meridiem: "PM" }, "21:05"],
		[{ hour: "12", minute: "00", meridiem: "AM" }, "00:00"],
		[{ hour: "21", minute: "5" }, "21:05"],
		[{ month: "1", day: "15", year: "2027", hour: "9", minute: "0", second: "30" }, "2027-01-15 09:00:30"],
	])("#when its fields read %j #then the picker's value reads %s", (parts, value) => {
		expect(composeDateTimeValue(new Map(Object.entries(parts)))).toBe(value);
	});

	it("#when its fields hold no whole date or time #then the picker has no value to show", () => {
		expect(composeDateTimeValue(new Map([["day", "15"]]))).toBeNull();
		expect(composeDateTimeValue(new Map([["month", "??"]]))).toBeNull();
	});
});

describe("#given a picker that only takes keys", () => {
	it("#when a date is typed #then its components go in the order and with the separators of the locale", () => {
		expect(dateTimeKeyboardText({ year: 2027, month: 1, day: 15 }, "en-US")).toBe("1/15/2027");
		expect(dateTimeKeyboardText({ year: 2027, month: 1, day: 15 }, "en-GB")).toBe("15/1/2027");
		expect(dateTimeKeyboardText({ year: 2027, month: 1, day: 15 }, "de-DE")).toBe("15.1.2027");
	});

	it("#when a time is typed in a 12-hour locale #then the meridiem follows as its first letter", () => {
		expect(dateTimeKeyboardText({ hour: 21, minute: 5 }, "en-US")).toBe("9:05 P");
	});

	it("#when a time is typed in a 24-hour locale #then no meridiem is typed", () => {
		expect(dateTimeKeyboardText({ hour: 21, minute: 5 }, "de-DE")).toBe("21:05");
	});
});

describe("#given the roles a date or time control takes", () => {
	it("#when the role is a picker's #then it is one, and no other control is", () => {
		expect(["AXDateTimeArea", "AXDateField", "AXTimeField"].map(isDateTimePickerRole)).toEqual([true, true, true]);
		expect(["AXTextField", "AXIncrementor", "AXStaticText"].map(isDateTimePickerRole)).toEqual([false, false, false]);
	});
});
