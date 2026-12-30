import {
	AspectHierarchySnapshot,
	type EffectiveAspectProperty,
} from "domain/aspects/aspect_hierarchy.ts";
import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";

/** Values of one validationList shown before the rest is summarised. */
const MAX_LIST_VALUES = 30;
/** Aliases shown before the rest is summarised. */
const MAX_ALIASES = 10;
/** Maximum length (in Unicode code points) of a description or scopeNote entry in the catalog. */
const MAX_DESCRIPTION_CHARS = 160;
/** The catalog stops adding aspects past this size, about 3000 tokens. */
const MAX_CATALOG_CHARS = 12_000;

const HEADER = [
	"## Aspect catalog",
	'Aspects classify nodes. Select an aspect with ["aspects","contains","<uuid>"] (which includes subtypes) and filter its properties as "<uuid>:<property>" (inherited properties use the defining aspect\'s key, e.g. "document:date"). Listed values are the only valid ones; use them exactly.',
].join("\n");

/**
 * A compact description of the aspects for a system prompt: `uuid (title) extends … — description [aliases: …] [scope: …]`
 * followed by one line per property, `name "title": type<arrayType> [allowed values] (required) — description [aliases: …]`.
 * Inherited properties show their full defining key and origin (`inherited from <aspect>`).
 * The title is shown only when it says more than the name.
 */
export function formatAspectCatalog(aspects: readonly AspectData[]): string {
	if (aspects.length === 0) return `${HEADER}\nNo aspects are defined.`;

	const hierarchy = new AspectHierarchySnapshot(aspects);
	const lines = [HEADER];
	let size = HEADER.length;
	for (const [index, aspect] of aspects.entries()) {
		const block = formatAspect(aspect, hierarchy);
		if (size + block.length > MAX_CATALOG_CHARS) {
			lines.push(`(${aspects.length - index} more aspects not listed)`);
			break;
		}
		lines.push(block);
		size += block.length + 1;
	}
	return lines.join("\n");
}

function formatAspect(aspect: AspectData, hierarchy: AspectHierarchySnapshot): string {
	const parts = [
		`- ${aspect.uuid}${aspect.title && aspect.title !== aspect.uuid ? ` (${aspect.title})` : ""}`,
	];
	if (aspect.extends?.length) parts.push(`extends ${aspect.extends.join(", ")}`);
	const description = truncateText(aspect.description);
	if (description) parts.push(`— ${description}`);
	const aliases = formatAliases(aspect.aliases);
	if (aliases) parts.push(aliases);
	const scopeNote = truncateText(aspect.scopeNote);
	if (scopeNote) parts.push(`[scope: ${scopeNote}]`);

	const head = parts.join(" ");
	const effective = hierarchy.effectivePropertiesOf(aspect.uuid);
	return [head, ...effective.map((entry) => `  - ${formatEffectiveProperty(entry)}`)]
		.join("\n");
}

function formatEffectiveProperty(entry: EffectiveAspectProperty): string {
	const property = entry.property;
	const displayName = entry.inherited ? entry.key : property.name;
	const title = saysMoreThanName(property) ? ` "${property.title}"` : "";
	const type = property.type === "array" && property.arrayType
		? `array<${property.arrayType}>`
		: property.type;
	const values = property.validationList?.length
		? ` ${formatValues(property.validationList)}`
		: "";

	const flags: string[] = [];
	if (property.required) flags.push("required");
	if (entry.inherited) flags.push(`inherited from ${entry.definedBy}`);
	if (entry.refined) flags.push("refined");
	const flagsPart = flags.length ? ` (${flags.join(", ")})` : "";

	const description = truncateText(property.description);
	const descPart = description ? ` — ${description}` : "";
	const aliases = formatAliases(property.aliases);
	const aliasesPart = aliases ? ` ${aliases}` : "";
	return `${displayName}${title}: ${type}${values}${flagsPart}${descPart}${aliasesPart}`;
}

function formatAliases(aliases: readonly string[] | undefined): string | undefined {
	if (!aliases?.length) return undefined;
	const normalized = aliases
		.map((alias) => alias.trim().replace(/\s+/g, " "))
		.filter((alias) => alias.length > 0);
	if (normalized.length === 0) return undefined;

	const shown = normalized.slice(0, MAX_ALIASES);
	const rest = normalized.length - shown.length;
	return `[aliases: ${shown.join(", ")}${rest > 0 ? `, …${rest} more` : ""}]`;
}

function truncateText(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const normalized = text.trim().replace(/\s+/g, " ");
	if (normalized.length === 0) return undefined;
	const codePoints = Array.from(normalized);
	if (codePoints.length <= MAX_DESCRIPTION_CHARS) return normalized;
	return `${codePoints.slice(0, MAX_DESCRIPTION_CHARS - 1).join("").trimEnd()}…`;
}

function formatValues(values: readonly (string | number)[]): string {
	const shown = values.slice(0, MAX_LIST_VALUES).map((value) => JSON.stringify(value));
	const rest = values.length - shown.length;
	return `[${shown.join(", ")}${rest > 0 ? `, …${rest} more` : ""}]`;
}

function saysMoreThanName(property: AspectProperty): boolean {
	const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
	return !!property.title && normalize(property.title) !== normalize(property.name);
}
