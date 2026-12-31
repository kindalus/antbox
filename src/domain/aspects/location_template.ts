import type { AspectProperty } from "domain/configuration/aspect_data.ts";
import { uuid as nodeUuidSchema } from "domain/validation_schemas.ts";
import { type Either, left, right } from "shared/either.ts";
import type { AspectHierarchySnapshot } from "./aspect_hierarchy.ts";

export type LocationFieldRef =
	| { readonly kind: "node"; readonly field: string; readonly isParent: boolean }
	| {
		readonly kind: "aspect";
		readonly aspectUuid: string;
		readonly propName: string;
		readonly isParent: boolean;
	}
	| {
		readonly kind: "related";
		readonly aspectUuid: string;
		readonly propName: string;
		readonly targetField:
			| { readonly kind: "node"; readonly field: string }
			| { readonly kind: "aspect"; readonly aspectUuid: string; readonly propName: string };
	};

export type DateToken =
	| { readonly kind: "literal"; readonly text: string }
	| {
		readonly kind: "token";
		readonly token:
			| "yyyy"
			| "yy"
			| "MMMM"
			| "MMM"
			| "MM"
			| "M"
			| "dd"
			| "d"
			| "HH"
			| "H"
			| "mm"
			| "m"
			| "ss"
			| "s";
	};

export interface PrintfSpecifier {
	readonly leftAlign: boolean;
	readonly zeroPad: boolean;
	readonly width?: number;
	readonly precision?: number;
	readonly specifier: "s" | "d" | "f";
}

export type PrintfPart =
	| { readonly kind: "literal"; readonly text: string }
	| { readonly kind: "spec"; readonly spec: PrintfSpecifier };

export type LocationFormat =
	| { readonly kind: "date"; readonly raw: string; readonly tokens: DateToken[] }
	| {
		readonly kind: "printf";
		readonly raw: string;
		readonly parts: PrintfPart[];
		readonly valueSpecifier?: "s" | "d" | "f";
	};

export type LocationPart =
	| { readonly kind: "literal"; readonly text: string }
	| {
		readonly kind: "field";
		readonly rawRef: string;
		readonly ref: LocationFieldRef;
		readonly format?: LocationFormat;
	};

export type LocationAnchor =
	| { readonly kind: "literal"; readonly uuid: string }
	| {
		readonly kind: "property";
		readonly aspectUuid: string;
		readonly propName: string;
		readonly rawRef: string;
	};

export interface ParsedLocationTemplate {
	readonly raw: string;
	readonly anchor?: LocationAnchor;
	readonly folderOnly: boolean;
	readonly folderSegments: LocationPart[][];
	readonly titleSegment?: LocationPart[];
}

export type ScalarFieldType = "string" | "number" | "boolean" | "date" | "uuid";

const ANCHOR_PREFIX = "$uuid=";
const LITERAL_ANCHOR_UUID_SCHEMA = nodeUuidSchema();
const FORBIDDEN_LITERAL_CHARS = /[\\:*?"<>|\x00-\x1f\x7f]/;
const SANITIZE_VALUE_CHARS = /[/\\:*?"<>|\x00-\x1f\x7f]/g;
const SYSTEM_SEGMENT_PATTERN = /^--[a-z0-9-]+--$/i;
const MIN_NODE_TITLE_LENGTH = 3;

const NON_IDEMPOTENT_NODE_FIELDS: ReadonlySet<string> = new Set([
	"title",
	"fid",
	"parent",
	"modifiedTime",
]);

const NODE_SCALAR_FIELD_TYPES: Readonly<Record<string, ScalarFieldType>> = {
	uuid: "uuid",
	fid: "string",
	title: "string",
	description: "string",
	mimetype: "string",
	parent: "uuid",
	createdTime: "date",
	modifiedTime: "date",
	owner: "string",
	locked: "boolean",
	lockedBy: "string",
	workflowInstanceUuid: "uuid",
	workflowState: "string",
	size: "number",
	cdnUrl: "string",
	group: "string",
	articleAuthor: "string",
	articleBodyContentType: "string",
};

const NODE_NON_SCALAR_FIELDS: ReadonlySet<string> = new Set([
	"tags",
	"aspects",
	"related",
	"properties",
	"unlockAuthorizedGroups",
	"permissions",
	"onCreate",
	"onUpdate",
	"onDelete",
	"onEmbeddingsCreated",
	"onEmbeddingsUpdated",
	"extractProperties",
	"propertiesExtraction",
	"filters",
	"articleProperties",
]);

const PT_MONTH_LONG = new Intl.DateTimeFormat("pt-PT", { month: "long", timeZone: "UTC" });
const PT_MONTH_SHORT = new Intl.DateTimeFormat("pt-PT", { month: "short", timeZone: "UTC" });

const LDML_TOKENS = [
	"yyyy",
	"yy",
	"MMMM",
	"MMM",
	"MM",
	"M",
	"dd",
	"d",
	"HH",
	"H",
	"mm",
	"m",
	"ss",
	"s",
] as const;

/**
 * Parses a location template string into an optional `$uuid=` anchor, validated folder segments,
 * and an optional title segment.
 */
export function parseLocationTemplate(raw: string): Either<string, ParsedLocationTemplate> {
	if (typeof raw !== "string" || raw.length === 0) {
		return left("Location template cannot be empty");
	}

	let anchor: LocationAnchor | undefined;
	let relativeRaw: string;

	if (raw.startsWith(ANCHOR_PREFIX)) {
		const slashIdx = raw.indexOf("/");
		if (slashIdx < 0) {
			return left(`Location '${raw}': '$uuid=' anchor must be followed by '/'`);
		}
		const anchorBody = raw.slice(ANCHOR_PREFIX.length, slashIdx);
		const anchorOrErr = parseLocationAnchor(anchorBody);
		if (anchorOrErr.isLeft()) {
			return left(`Location '${raw}': ${anchorOrErr.value}`);
		}
		anchor = anchorOrErr.value;
		relativeRaw = raw.slice(slashIdx + 1);
	} else if (raw.startsWith("/")) {
		relativeRaw = raw.slice(1);
	} else {
		return left(`Location '${raw}' must start with '/' or '$uuid='`);
	}

	const folderOnly = relativeRaw.length === 0 || relativeRaw.endsWith("/");
	const inner = relativeRaw.endsWith("/") ? relativeRaw.slice(0, -1) : relativeRaw;

	if (!anchor && inner.length === 0) {
		return left(`Location '${raw}' must contain at least one path segment`);
	}

	if (anchor && relativeRaw.length === 0) {
		return right({
			raw,
			anchor,
			folderOnly: true,
			folderSegments: [],
			titleSegment: undefined,
		});
	}

	if (inner.length === 0) {
		return left(`Location '${raw}' contains an empty path segment`);
	}

	const rawSegments = splitTemplateSegments(inner);
	if (rawSegments.isLeft()) {
		return left(`Location '${raw}': ${rawSegments.value}`);
	}

	const parsedSegments: LocationPart[][] = [];
	for (const [index, rawSeg] of rawSegments.value.entries()) {
		if (rawSeg.length === 0) {
			return left(`Location '${raw}' contains an empty path segment`);
		}
		if (rawSeg.startsWith(ANCHOR_PREFIX)) {
			return left(`Location '${raw}': '$uuid=' anchor is only allowed as the first segment`);
		}
		const isTitleSegment = !folderOnly && index === rawSegments.value.length - 1;
		const segOrErr = parseSegment(rawSeg, isTitleSegment);
		if (segOrErr.isLeft()) {
			return left(`Location '${raw}': ${segOrErr.value}`);
		}
		parsedSegments.push(segOrErr.value);
	}

	const folderSegments = folderOnly ? parsedSegments : parsedSegments.slice(0, -1);
	const titleSegment = folderOnly ? undefined : parsedSegments[parsedSegments.length - 1];

	// Reject paths targeting system folders such as /--root--/...
	if (
		folderSegments.length > 0 && folderSegments[0].length === 1 &&
		folderSegments[0][0].kind === "literal"
	) {
		const first = folderSegments[0][0].text.trim();
		if (SYSTEM_SEGMENT_PATTERN.test(first)) {
			return left(`Location '${raw}' cannot target system folder '${first}'`);
		}
	}

	return right({
		raw,
		...(anchor ? { anchor } : {}),
		folderOnly,
		folderSegments,
		titleSegment,
	});
}

function parseLocationAnchor(anchorBody: string): Either<string, LocationAnchor> {
	if (anchorBody.length === 0) {
		return left("empty '$uuid=' anchor");
	}

	if (anchorBody.includes("{") || anchorBody.includes("}")) {
		if (!anchorBody.startsWith("{") || !anchorBody.endsWith("}")) {
			return left(
				"'$uuid=' anchor placeholder cannot have surrounding text (use '$uuid={aspect:prop}/')",
			);
		}
		const inner = anchorBody.slice(1, -1);
		if (inner.length === 0) {
			return left("empty field reference in '$uuid={}'");
		}
		if (inner.includes("{") || inner.includes("}")) {
			return left("'$uuid=' anchor must contain a single '{aspect:prop}' placeholder");
		}
		if (inner.includes(",")) {
			return left("'$uuid=' anchor placeholder cannot specify a format");
		}
		if (/\s/.test(inner)) {
			return left(`invalid '$uuid=' anchor field '${inner}'`);
		}
		if (inner.startsWith("@")) {
			return left("'$uuid=' anchor placeholder cannot use '@'");
		}
		if (inner.includes(".")) {
			return left("'$uuid=' anchor placeholder cannot use dot-navigation");
		}
		const colonIdx = inner.indexOf(":");
		if (colonIdx < 0) {
			return left(
				`'$uuid=' anchor placeholder '${inner}' must reference an aspect property ('aspect:prop')`,
			);
		}
		const aspectUuid = inner.slice(0, colonIdx);
		const propName = inner.slice(colonIdx + 1);
		if (!aspectUuid || !propName || propName.includes(":")) {
			return left(`invalid '$uuid=' anchor property '${inner}'`);
		}
		return right({
			kind: "property",
			aspectUuid,
			propName,
			rawRef: inner,
		});
	}

	if (SYSTEM_SEGMENT_PATTERN.test(anchorBody)) {
		return left(`anchor cannot target system folder '${anchorBody}'`);
	}
	if (!LITERAL_ANCHOR_UUID_SCHEMA.safeParse(anchorBody).success) {
		return left(
			`invalid literal anchor uuid '${anchorBody}' (must match node UUID format: at least 4 characters of letters, digits, '-' or '_')`,
		);
	}

	return right({
		kind: "literal",
		uuid: anchorBody,
	});
}

function splitTemplateSegments(inner: string): Either<string, string[]> {
	const segments: string[] = [];
	let current = "";
	let inField = false;

	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (!inField) {
			if (ch === "{") {
				if (inner[i + 1] === "{") {
					current += "{{";
					i++;
				} else {
					inField = true;
					current += ch;
				}
			} else if (ch === "}") {
				if (inner[i + 1] === "}") {
					current += "}}";
					i++;
				} else {
					return left("unmatched '}'");
				}
			} else if (ch === "/") {
				segments.push(current);
				current = "";
			} else {
				current += ch;
			}
		} else {
			if (ch === "}") {
				inField = false;
				current += ch;
			} else if (ch === "{") {
				return left("nested '{' inside placeholder");
			} else {
				current += ch;
			}
		}
	}

	if (inField) {
		return left("unclosed '{'");
	}

	segments.push(current);
	return right(segments);
}

function parseSegment(rawSeg: string, allowParentRef: boolean): Either<string, LocationPart[]> {
	const parts: LocationPart[] = [];
	let literal = "";

	const flushLiteral = (): Either<string, void> => {
		if (literal.length === 0) return right(undefined);
		if (FORBIDDEN_LITERAL_CHARS.test(literal)) {
			return left(`literal '${literal}' contains forbidden path characters`);
		}
		parts.push({ kind: "literal", text: literal });
		literal = "";
		return right(undefined);
	};

	for (let i = 0; i < rawSeg.length; i++) {
		const ch = rawSeg[i];
		if (ch === "{") {
			if (rawSeg[i + 1] === "{") {
				literal += "{";
				i++;
				continue;
			}

			const flushed = flushLiteral();
			if (flushed.isLeft()) return left(flushed.value);

			const closeIdx = rawSeg.indexOf("}", i + 1);
			if (closeIdx < 0) return left("unclosed '{'");

			const body = rawSeg.slice(i + 1, closeIdx);
			const fieldOrErr = parseFieldPlaceholder(body, allowParentRef);
			if (fieldOrErr.isLeft()) return left(fieldOrErr.value);
			parts.push(fieldOrErr.value);
			i = closeIdx;
		} else if (ch === "}") {
			if (rawSeg[i + 1] === "}") {
				literal += "}";
				i++;
				continue;
			}
			return left("unmatched '}'");
		} else {
			literal += ch;
		}
	}

	const flushed = flushLiteral();
	if (flushed.isLeft()) return left(flushed.value);

	if (parts.length === 0) {
		return left("empty segment");
	}

	if (parts.every((p) => p.kind === "literal")) {
		const text = parts.map((p) => p.text).join("").trim();
		if (text.length === 0 || text === "." || text === "..") {
			return left(`invalid segment '${rawSeg}'`);
		}
		if (Array.from(text).length < MIN_NODE_TITLE_LENGTH) {
			return left(
				`segment '${text}' must be at least ${MIN_NODE_TITLE_LENGTH} characters long`,
			);
		}
	}

	return right(parts);
}

function parseFieldPlaceholder(
	body: string,
	allowParentRef: boolean,
): Either<string, Extract<LocationPart, { kind: "field" }>> {
	const commaIdx = body.indexOf(",");
	const rawRef = (commaIdx >= 0 ? body.slice(0, commaIdx) : body).trim();
	const rawFormat = commaIdx >= 0 ? body.slice(commaIdx + 1).trim() : undefined;

	if (rawRef.length === 0) {
		return left("empty field reference in '{}'");
	}
	if (commaIdx >= 0 && (!rawFormat || rawFormat.length === 0)) {
		return left(`empty format for field '${rawRef}'`);
	}

	const refOrErr = parseFieldRef(rawRef, allowParentRef);
	if (refOrErr.isLeft()) return left(refOrErr.value);

	let format: LocationFormat | undefined;
	if (rawFormat !== undefined) {
		const fmtOrErr = parseFormat(rawFormat);
		if (fmtOrErr.isLeft()) {
			return left(`invalid format '${rawFormat}' for field '${rawRef}': ${fmtOrErr.value}`);
		}
		format = fmtOrErr.value;
	}

	return right({
		kind: "field",
		rawRef,
		ref: refOrErr.value,
		...(format ? { format } : {}),
	});
}

function parseFieldRef(rawRef: string, allowParentRef: boolean): Either<string, LocationFieldRef> {
	if (/\s/.test(rawRef)) {
		return left(`invalid field reference '${rawRef}'`);
	}

	if (rawRef.startsWith("@")) {
		if (!allowParentRef) {
			return left(`'@${rawRef.slice(1)}' is only allowed in the title segment`);
		}
		const rest = rawRef.slice(1);
		if (rest.length === 0 || rest.includes(".")) {
			return left(`invalid parent field reference '${rawRef}'`);
		}
		const colonIdx = rest.indexOf(":");
		if (colonIdx >= 0) {
			const aspectUuid = rest.slice(0, colonIdx);
			const propName = rest.slice(colonIdx + 1);
			if (!aspectUuid || !propName || propName.includes(":")) {
				return left(`invalid parent aspect property reference '${rawRef}'`);
			}
			return right({ kind: "aspect", aspectUuid, propName, isParent: true });
		}
		return right({ kind: "node", field: rest, isParent: true });
	}

	const colonIdx = rawRef.indexOf(":");
	if (colonIdx < 0) {
		if (rawRef.includes(".")) {
			return left(`invalid field reference '${rawRef}'`);
		}
		if (NON_IDEMPOTENT_NODE_FIELDS.has(rawRef)) {
			return left(
				`node field '${rawRef}' cannot be used in locations because filing modifies it (use '@${rawRef}' or a related field instead)`,
			);
		}
		return right({ kind: "node", field: rawRef, isParent: false });
	}

	const aspectUuid = rawRef.slice(0, colonIdx);
	const afterColon = rawRef.slice(colonIdx + 1);
	if (!aspectUuid || !afterColon) {
		return left(`invalid aspect property reference '${rawRef}'`);
	}

	const dotIdx = afterColon.indexOf(".");
	if (dotIdx < 0) {
		if (afterColon.includes(":")) {
			return left(`invalid aspect property reference '${rawRef}'`);
		}
		return right({ kind: "aspect", aspectUuid, propName: afterColon, isParent: false });
	}

	const propName = afterColon.slice(0, dotIdx);
	const targetRest = afterColon.slice(dotIdx + 1);
	if (!propName || !targetRest || targetRest.includes(".")) {
		return left(`invalid related field reference '${rawRef}' (only one level is supported)`);
	}

	const targetColonIdx = targetRest.indexOf(":");
	if (targetColonIdx >= 0) {
		const targetAspect = targetRest.slice(0, targetColonIdx);
		const targetProp = targetRest.slice(targetColonIdx + 1);
		if (!targetAspect || !targetProp || targetProp.includes(":")) {
			return left(`invalid related property reference '${rawRef}'`);
		}
		return right({
			kind: "related",
			aspectUuid,
			propName,
			targetField: { kind: "aspect", aspectUuid: targetAspect, propName: targetProp },
		});
	}

	return right({
		kind: "related",
		aspectUuid,
		propName,
		targetField: { kind: "node", field: targetRest },
	});
}

function parseFormat(raw: string): Either<string, LocationFormat> {
	if (raw.includes("%")) {
		return parsePrintfFormat(raw);
	}
	return parseDateFormat(raw);
}

function parsePrintfFormat(raw: string): Either<string, LocationFormat> {
	const parts: PrintfPart[] = [];
	let valueSpecifier: "s" | "d" | "f" | undefined;
	let i = 0;
	let literal = "";

	const flush = () => {
		if (literal.length > 0) {
			parts.push({ kind: "literal", text: literal });
			literal = "";
		}
	};

	while (i < raw.length) {
		if (raw[i] !== "%") {
			literal += raw[i];
			i++;
			continue;
		}

		if (raw[i + 1] === "%") {
			literal += "%";
			i += 2;
			continue;
		}

		const slice = raw.slice(i);
		const match = /^%(-)?(0)?(\d+)?(?:\.(\d+))?([sdf])/.exec(slice);
		if (!match) {
			return left(`unsupported printf specifier at '${slice}'`);
		}

		if (valueSpecifier !== undefined) {
			return left("at most one printf value specifier is allowed");
		}

		flush();
		const spec = match[5] as "s" | "d" | "f";
		valueSpecifier = spec;
		parts.push({
			kind: "spec",
			spec: {
				leftAlign: match[1] === "-",
				zeroPad: match[2] === "0",
				width: match[3] !== undefined ? Number(match[3]) : undefined,
				precision: match[4] !== undefined ? Number(match[4]) : undefined,
				specifier: spec,
			},
		});
		i += match[0].length;
	}

	flush();
	return right({ kind: "printf", raw, parts, valueSpecifier });
}

function parseDateFormat(raw: string): Either<string, LocationFormat> {
	const tokens: DateToken[] = [];
	let hasToken = false;
	let i = 0;

	while (i < raw.length) {
		const ch = raw[i];
		if (ch === "'") {
			let text = "";
			i++;
			let closed = false;
			while (i < raw.length) {
				if (raw[i] === "'") {
					if (raw[i + 1] === "'") {
						text += "'";
						i += 2;
					} else {
						closed = true;
						i++;
						break;
					}
				} else {
					text += raw[i];
					i++;
				}
			}
			if (!closed) {
				return left("unclosed single quote in date format");
			}
			if (text.length > 0) {
				tokens.push({ kind: "literal", text });
			}
			continue;
		}

		if (/[A-Za-z]/.test(ch)) {
			let end = i + 1;
			while (end < raw.length && raw[end] === ch) {
				end++;
			}
			const run = raw.slice(i, end);
			if ((LDML_TOKENS as readonly string[]).includes(run)) {
				tokens.push({ kind: "token", token: run as (typeof LDML_TOKENS)[number] });
				hasToken = true;
				i = end;
			} else {
				return left(`unsupported date token '${run}'`);
			}
			continue;
		}

		let literal = ch;
		i++;
		while (i < raw.length && raw[i] !== "'" && !/[A-Za-z]/.test(raw[i])) {
			literal += raw[i];
			i++;
		}
		tokens.push({ kind: "literal", text: literal });
	}

	if (!hasToken) {
		return left("date format must contain at least one date token (e.g. yyyy, MM, dd)");
	}

	return right({ kind: "date", raw, tokens });
}

/**
 * Formats and sanitizes a resolved field value according to `format`.
 * Returns `undefined` when the value is absent, incompatible, or sanitizes to empty.
 */
export function formatLocationValue(
	value: unknown,
	format?: LocationFormat,
): string | undefined {
	if (
		value === undefined || value === null || value === "" ||
		(Array.isArray(value) && value.length === 0)
	) {
		return undefined;
	}

	let formatted: string | undefined;
	if (!format) {
		if (typeof value === "object") return undefined;
		formatted = String(value);
	} else if (format.kind === "date") {
		formatted = formatDateUtc(value, format.tokens);
	} else {
		formatted = formatPrintf(value, format.parts);
	}

	if (formatted === undefined) return undefined;
	const sanitized = sanitizeLocationValue(formatted);
	return sanitized.length === 0 ? undefined : sanitized;
}

export function sanitizeLocationValue(text: string): string {
	return text.replace(SANITIZE_VALUE_CHARS, "-").trim().normalize("NFC");
}

export function sanitizeSegment(text: string): string | undefined {
	const normalized = text.trim().normalize("NFC");
	if (normalized.length === 0 || normalized === "." || normalized === "..") {
		return undefined;
	}
	return normalized;
}

function parseUtcDate(value: unknown): Date | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;

	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	if (dateOnly) {
		const year = Number(dateOnly[1]);
		const month = Number(dateOnly[2]);
		const day = Number(dateOnly[3]);
		const date = new Date(Date.UTC(year, month - 1, day));
		if (
			Number.isNaN(date.getTime()) ||
			date.getUTCFullYear() !== year ||
			date.getUTCMonth() + 1 !== month ||
			date.getUTCDate() !== day
		) {
			return undefined;
		}
		return date;
	}

	const dateTime =
		/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/i
			.exec(trimmed);
	if (!dateTime) return undefined;

	const year = Number(dateTime[1]);
	const month = Number(dateTime[2]);
	const day = Number(dateTime[3]);
	const hour = Number(dateTime[4]);
	const minute = Number(dateTime[5]);
	const second = dateTime[6] !== undefined ? Number(dateTime[6]) : 0;
	if (hour > 23 || minute > 59 || second > 59) return undefined;

	const calCheck = new Date(Date.UTC(year, month - 1, day));
	if (
		Number.isNaN(calCheck.getTime()) ||
		calCheck.getUTCFullYear() !== year ||
		calCheck.getUTCMonth() + 1 !== month ||
		calCheck.getUTCDate() !== day
	) {
		return undefined;
	}

	const hasZone = dateTime[7] !== undefined;
	const iso = hasZone ? trimmed : `${trimmed}Z`;
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? undefined : date;
}

function formatDateUtc(value: unknown, tokens: readonly DateToken[]): string | undefined {
	const date = parseUtcDate(value);
	if (!date) return undefined;

	const year = date.getUTCFullYear();
	const month = date.getUTCMonth() + 1;
	const day = date.getUTCDate();
	const hours = date.getUTCHours();
	const minutes = date.getUTCMinutes();
	const seconds = date.getUTCSeconds();

	let out = "";
	for (const part of tokens) {
		if (part.kind === "literal") {
			out += part.text;
			continue;
		}
		switch (part.token) {
			case "yyyy":
				out += String(year).padStart(4, "0");
				break;
			case "yy":
				out += String(year % 100).padStart(2, "0");
				break;
			case "MMMM":
				out += PT_MONTH_LONG.format(date).toLowerCase();
				break;
			case "MMM":
				out += PT_MONTH_SHORT.format(date).replace(/\.$/, "").toLowerCase();
				break;
			case "MM":
				out += String(month).padStart(2, "0");
				break;
			case "M":
				out += String(month);
				break;
			case "dd":
				out += String(day).padStart(2, "0");
				break;
			case "d":
				out += String(day);
				break;
			case "HH":
				out += String(hours).padStart(2, "0");
				break;
			case "H":
				out += String(hours);
				break;
			case "mm":
				out += String(minutes).padStart(2, "0");
				break;
			case "m":
				out += String(minutes);
				break;
			case "ss":
				out += String(seconds).padStart(2, "0");
				break;
			case "s":
				out += String(seconds);
				break;
		}
	}

	return out;
}

function formatPrintf(value: unknown, parts: readonly PrintfPart[]): string | undefined {
	let out = "";

	for (const part of parts) {
		if (part.kind === "literal") {
			out += part.text;
			continue;
		}

		const { leftAlign, zeroPad, width, precision, specifier } = part.spec;
		let rendered: string;

		if (specifier === "s") {
			if (typeof value === "object") return undefined;
			let str = String(value);
			if (precision !== undefined) {
				str = Array.from(str).slice(0, precision).join("");
			}
			rendered = padString(str, width, leftAlign, " ");
		} else if (specifier === "d") {
			if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
			const intVal = Math.trunc(value);
			const negative = intVal < 0;
			const digits = String(Math.abs(intVal));
			rendered = padNumber(negative, digits, width, leftAlign, zeroPad);
		} else {
			if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
			const fixed = Math.abs(value).toFixed(precision ?? 6);
			const negative = value < 0;
			rendered = padNumber(negative, fixed, width, leftAlign, zeroPad);
		}

		out += rendered;
	}

	return out;
}

function padString(
	str: string,
	width: number | undefined,
	leftAlign: boolean,
	fill: string,
): string {
	if (width === undefined) return str;
	const len = Array.from(str).length;
	if (len >= width) return str;
	const pad = fill.repeat(width - len);
	return leftAlign ? `${str}${pad}` : `${pad}${str}`;
}

function padNumber(
	negative: boolean,
	digits: string,
	width: number | undefined,
	leftAlign: boolean,
	zeroPad: boolean,
): string {
	const sign = negative ? "-" : "";
	if (width === undefined) return `${sign}${digits}`;
	const totalLen = sign.length + digits.length;
	if (totalLen >= width) return `${sign}${digits}`;
	const padLen = width - totalLen;
	if (leftAlign) return `${sign}${digits}${" ".repeat(padLen)}`;
	if (zeroPad) return `${sign}${"0".repeat(padLen)}${digits}`;
	return `${" ".repeat(padLen)}${sign}${digits}`;
}

/**
 * Validates all field references, optional `$uuid=` anchor property, and format compatibility of a
 * parsed location template against `hierarchy`. When `ownerAspectUuid` is provided, dynamic anchor
 * properties are verified against that aspect's effective properties (including inherited ones and
 * refinements). Returns blocking upload `errors` and non-blocking `warnings`.
 */
export function validateLocationTemplateAgainstHierarchy(
	template: ParsedLocationTemplate,
	hierarchy: AspectHierarchySnapshot,
	ownerAspectUuid?: string,
): { errors: string[]; warnings: string[] } {
	const errors: string[] = [];
	const warnings: string[] = [];

	if (template.anchor?.kind === "property") {
		const { aspectUuid, propName, rawRef } = template.anchor;
		const resolved = resolveAspectProperty(aspectUuid, propName, hierarchy);
		if (resolved.kind === "ambiguous") {
			errors.push(
				`Ambiguous location anchor '${rawRef}': use ${resolved.candidates.join(" or ")}`,
			);
		} else if (resolved.kind === "unknown") {
			errors.push(
				`Location '${template.raw}': anchor property '${rawRef}' does not exist`,
			);
		} else {
			const effectiveEntry = ownerAspectUuid
				? hierarchy.effectivePropertyOf(ownerAspectUuid, resolved.key)
				: undefined;
			if (ownerAspectUuid && !effectiveEntry) {
				errors.push(
					`Location '${template.raw}': anchor property '${rawRef}' is not in the effective properties of aspect '${ownerAspectUuid}'`,
				);
			} else {
				const prop = effectiveEntry?.property ?? resolved.property;
				if (prop.type !== "uuid") {
					errors.push(
						`Location '${template.raw}': anchor property '${rawRef}' must be a single 'uuid' property (got '${prop.type}')`,
					);
				} else if (!prop.required) {
					warnings.push(
						`Location '${template.raw}': anchor property '${rawRef}' is not required; nodes without a value will skip this location`,
					);
				}
			}
		}
	}

	if (!template.anchor) {
		const firstSegment = template.folderSegments[0] ?? template.titleSegment;
		if (firstSegment && !firstSegment.every((p) => p.kind === "literal")) {
			warnings.push(
				`Location '${template.raw}': first path segment is not a literal folder name; consider prefixing with a fixed top-level folder`,
			);
		}
	}

	const allSegments = [
		...template.folderSegments,
		...(template.titleSegment ? [template.titleSegment] : []),
	];

	for (const segment of allSegments) {
		let hasField = false;
		for (const part of segment) {
			if (part.kind !== "field") continue;
			hasField = true;
			const checked = validateFieldRefAndFormat(part.ref, part.rawRef, part.format, hierarchy);
			errors.push(...checked.errors);
			warnings.push(...checked.warnings);
		}
		if (hasField && minSegmentLength(segment, hierarchy) < MIN_NODE_TITLE_LENGTH) {
			warnings.push(
				`Location '${template.raw}': segment may evaluate to fewer than ${MIN_NODE_TITLE_LENGTH} characters (Node titles require at least ${MIN_NODE_TITLE_LENGTH} characters)`,
			);
		}
	}

	return { errors, warnings };
}

function minSegmentLength(
	segment: readonly LocationPart[],
	hierarchy: AspectHierarchySnapshot,
): number {
	let total = 0;
	for (let i = 0; i < segment.length; i++) {
		const part = segment[i];
		if (part.kind === "literal") {
			let text = part.text;
			if (i === 0) text = text.trimStart();
			if (i === segment.length - 1) text = text.trimEnd();
			total += Array.from(text).length;
			continue;
		}
		total += minFieldLength(part.ref, part.format, hierarchy);
	}
	return total;
}

function minFieldLength(
	ref: LocationFieldRef,
	format: LocationFormat | undefined,
	hierarchy: AspectHierarchySnapshot,
): number {
	if (format?.kind === "date") {
		let len = 0;
		for (const t of format.tokens) {
			if (t.kind === "literal") {
				len += Array.from(t.text).length;
				continue;
			}
			switch (t.token) {
				case "yyyy":
				case "MMMM":
					len += 4;
					break;
				case "MMM":
					len += 3;
					break;
				case "yy":
				case "MM":
				case "dd":
				case "HH":
				case "mm":
				case "ss":
					len += 2;
					break;
				default:
					len += 1;
					break;
			}
		}
		return len;
	}

	if (format?.kind === "printf") {
		let len = 0;
		for (const part of format.parts) {
			if (part.kind === "literal") {
				len += Array.from(part.text).length;
				continue;
			}
			const { width, precision, specifier } = part.spec;
			const minVal = specifier === "f"
				? 1 + ((precision ?? 6) > 0 ? 1 + (precision ?? 6) : 0)
				: 1;
			len += Math.max(width ?? 0, minVal);
		}
		return len;
	}

	const scalarType = resolveScalarFieldType(ref, hierarchy);
	if (scalarType === "date") return 10;
	if (scalarType === "uuid" || scalarType === "boolean") return 4;
	return 1;
}

function resolveScalarFieldType(
	ref: LocationFieldRef,
	hierarchy: AspectHierarchySnapshot,
): ScalarFieldType | undefined {
	if (ref.kind === "node") {
		return NODE_SCALAR_FIELD_TYPES[ref.field];
	}
	if (ref.kind === "aspect") {
		const res = resolveAspectProperty(ref.aspectUuid, ref.propName, hierarchy);
		if (res.kind !== "found") return undefined;
		if (res.property.type === "array" || res.property.type === "object") return undefined;
		return res.property.type;
	}
	if (ref.targetField.kind === "node") {
		return NODE_SCALAR_FIELD_TYPES[ref.targetField.field];
	}
	const res = resolveAspectProperty(
		ref.targetField.aspectUuid,
		ref.targetField.propName,
		hierarchy,
	);
	if (res.kind !== "found") return undefined;
	if (res.property.type === "array" || res.property.type === "object") return undefined;
	return res.property.type;
}

function validateFieldRefAndFormat(
	ref: LocationFieldRef,
	rawRef: string,
	format: LocationFormat | undefined,
	hierarchy: AspectHierarchySnapshot,
): { errors: string[]; warnings: string[] } {
	const errors: string[] = [];
	const warnings: string[] = [];

	if (ref.kind === "node") {
		if (NODE_NON_SCALAR_FIELDS.has(ref.field)) {
			errors.push(`Location field '${rawRef}' cannot use an array or object field`);
			return { errors, warnings };
		}
		const scalarType = NODE_SCALAR_FIELD_TYPES[ref.field];
		if (!scalarType) {
			warnings.push(`Location field '${rawRef}' references unknown field '${ref.field}'`);
			return { errors, warnings };
		}
		checkFormatForType(rawRef, scalarType, format, errors);
		return { errors, warnings };
	}

	if (ref.kind === "aspect") {
		const resolved = resolveAspectProperty(ref.aspectUuid, ref.propName, hierarchy);
		if (resolved.kind === "ambiguous") {
			errors.push(
				`Ambiguous location field '${rawRef}': use ${resolved.candidates.join(" or ")}`,
			);
			return { errors, warnings };
		}
		if (resolved.kind === "unknown") {
			warnings.push(
				`Location field '${rawRef}' references unknown property '${ref.aspectUuid}:${ref.propName}'`,
			);
			return { errors, warnings };
		}
		if (resolved.property.type === "array" || resolved.property.type === "object") {
			errors.push(
				`Location field '${rawRef}' cannot use ${resolved.property.type} property '${resolved.key}'`,
			);
			return { errors, warnings };
		}
		checkFormatForType(rawRef, resolved.property.type, format, errors);
		return { errors, warnings };
	}

	const resolvedBase = resolveAspectProperty(ref.aspectUuid, ref.propName, hierarchy);
	if (resolvedBase.kind === "ambiguous") {
		errors.push(
			`Ambiguous location field '${rawRef}': use ${resolvedBase.candidates.join(" or ")}`,
		);
		return { errors, warnings };
	}
	if (resolvedBase.kind === "unknown") {
		warnings.push(
			`Location field '${rawRef}' references unknown property '${ref.aspectUuid}:${ref.propName}'`,
		);
		return { errors, warnings };
	}
	if (resolvedBase.property.type !== "uuid") {
		errors.push(
			`Location field '${rawRef}': '.${
				ref.targetField.kind === "node"
					? ref.targetField.field
					: `${ref.targetField.aspectUuid}:${ref.targetField.propName}`
			}' is only allowed on single uuid properties (got '${resolvedBase.property.type}')`,
		);
		return { errors, warnings };
	}

	if (ref.targetField.kind === "node") {
		if (NODE_NON_SCALAR_FIELDS.has(ref.targetField.field)) {
			errors.push(`Location field '${rawRef}' cannot use an array or object field`);
			return { errors, warnings };
		}
		const targetType = NODE_SCALAR_FIELD_TYPES[ref.targetField.field];
		if (!targetType) {
			warnings.push(
				`Location field '${rawRef}' references unknown field '${ref.targetField.field}'`,
			);
			return { errors, warnings };
		}
		checkFormatForType(rawRef, targetType, format, errors);
		return { errors, warnings };
	}

	const resolvedTarget = resolveAspectProperty(
		ref.targetField.aspectUuid,
		ref.targetField.propName,
		hierarchy,
	);
	if (resolvedTarget.kind === "ambiguous") {
		errors.push(
			`Ambiguous location field '${rawRef}': use ${resolvedTarget.candidates.join(" or ")}`,
		);
		return { errors, warnings };
	}
	if (resolvedTarget.kind === "unknown") {
		warnings.push(
			`Location field '${rawRef}' references unknown property '${ref.targetField.aspectUuid}:${ref.targetField.propName}'`,
		);
		return { errors, warnings };
	}
	if (resolvedTarget.property.type === "array" || resolvedTarget.property.type === "object") {
		errors.push(
			`Location field '${rawRef}' cannot use ${resolvedTarget.property.type} property '${resolvedTarget.key}'`,
		);
		return { errors, warnings };
	}
	checkFormatForType(rawRef, resolvedTarget.property.type, format, errors);
	return { errors, warnings };
}

type ResolvedProp =
	| { readonly kind: "found"; readonly key: string; readonly property: AspectProperty }
	| { readonly kind: "ambiguous"; readonly candidates: string[] }
	| { readonly kind: "unknown" };

function resolveAspectProperty(
	aspectUuid: string,
	propName: string,
	hierarchy: AspectHierarchySnapshot,
): ResolvedProp {
	const resolution = hierarchy.resolvePropertyKey(aspectUuid, propName);
	if (resolution.status === "own" || resolution.status === "inherited") {
		const entry = hierarchy.effectivePropertyOf(aspectUuid, resolution.key);
		if (entry) {
			return { kind: "found", key: resolution.key, property: entry.property };
		}
	}
	if (resolution.status === "ambiguous") {
		return { kind: "ambiguous", candidates: resolution.candidates };
	}
	return { kind: "unknown" };
}

function checkFormatForType(
	rawRef: string,
	fieldType: ScalarFieldType,
	format: LocationFormat | undefined,
	errors: string[],
): void {
	if (!format) return;

	if (format.kind === "date") {
		if (fieldType !== "date") {
			errors.push(
				`Location field '${rawRef}': date format '${format.raw}' is only allowed on date fields (got '${fieldType}')`,
			);
		}
		return;
	}

	if (format.valueSpecifier === "d" || format.valueSpecifier === "f") {
		if (fieldType !== "number") {
			errors.push(
				`Location field '${rawRef}': numeric format '${format.raw}' is only allowed on number fields (got '${fieldType}')`,
			);
		}
	}
}
