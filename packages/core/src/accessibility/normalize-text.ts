/**
 * Text as it is compared: typographic quotes, dashes and no-break spaces as their plain forms (TextEdit's smart
 * quotes), whitespace collapsed, letter case dropped.
 */
export function normalizeText(value: string | null | undefined): string {
	if (!value) return "";
	// Printable ASCII with single spaces needs none of the typography or whitespace replacements.
	if (!/[^ -~]| {2}/.test(value)) return value.trim().toLowerCase();
	return value
		.replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}
