import type {
	AspectHierarchySnapshot,
	EffectiveAspectProperty,
} from "domain/aspects/aspect_hierarchy.ts";
import type { AspectData, AspectProperty } from "domain/configuration/aspect_data.ts";

export type AspectExportFormat = "owl" | "shacl";

export interface AspectExportOptions {
	/** Optional IRI prefix overriding `urn:antbox:aspect:` / `urn:antbox:property:`. */
	readonly baseIri?: string;
	/** When set, exports only the listed aspect UUIDs (still reading inherited rules from `hierarchy`). */
	readonly onlyUuids?: readonly string[];
}

const VALID_IRI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const FORBIDDEN_IRI_CHARS = /[\s<>"{}|^`\\]/;

/**
 * Validates an optional `baseIri` override. Returns an error message when invalid, or `undefined`
 * when valid.
 */
export function validateBaseIri(baseIri: string): string | undefined {
	if (!baseIri || !VALID_IRI_SCHEME.test(baseIri) || FORBIDDEN_IRI_CHARS.test(baseIri)) {
		return `Invalid baseIri '${baseIri}': must be an absolute IRI without whitespace or illegal characters`;
	}
	return undefined;
}

/**
 * Exports aspects from `hierarchy` as lightweight RDFS + OWL in Turtle syntax.
 * Deterministic ordering: aspects sorted by ASCII `uuid`, language tags sorted alphabetically.
 */
export function exportAspectsAsOwl(
	hierarchy: AspectHierarchySnapshot,
	options: AspectExportOptions = {},
): string {
	const iris = createIriBuilder(options.baseIri);
	const aspects = selectSortedAspects(hierarchy, options.onlyUuids);

	const blocks: string[] = [
		[
			"@prefix owl: <http://www.w3.org/2002/07/owl#> .",
			"@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
			"@prefix skos: <http://www.w3.org/2004/02/skos/core#> .",
			"@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .",
		].join("\n"),
	];

	for (const aspect of aspects) {
		blocks.push(renderOwlClass(aspect, iris));

		for (const property of aspect.properties) {
			blocks.push(renderOwlProperty(aspect, property, iris));
		}
	}

	return `${blocks.join("\n\n")}\n`;
}

/**
 * Exports aspects from `hierarchy` as SHACL NodeShapes in Turtle syntax.
 * Each aspect gets one `sh:NodeShape` containing one `sh:property` per effective property
 * (own + inherited, with accumulated refinements already applied).
 */
export function exportAspectsAsShacl(
	hierarchy: AspectHierarchySnapshot,
	options: AspectExportOptions = {},
): string {
	const iris = createIriBuilder(options.baseIri);
	const aspects = selectSortedAspects(hierarchy, options.onlyUuids);

	const blocks: string[] = [
		[
			"@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
			"@prefix sh: <http://www.w3.org/ns/shacl#> .",
			"@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .",
		].join("\n"),
	];

	for (const aspect of aspects) {
		const effective = hierarchy.effectivePropertiesOf(aspect.uuid);
		blocks.push(renderShaclShape(aspect, effective, iris));
	}

	return `${blocks.join("\n\n")}\n`;
}

interface IriBuilder {
	aspect(uuid: string): string;
	property(definingAspectUuid: string, propertyName: string): string;
	shape(uuid: string): string;
}

function createIriBuilder(baseIri?: string): IriBuilder {
	if (!baseIri) {
		return {
			aspect: (uuid) => `urn:antbox:aspect:${uuid}`,
			property: (aspectUuid, propName) => `urn:antbox:property:${aspectUuid}/${propName}`,
			shape: (uuid) => `urn:antbox:shape:${uuid}`,
		};
	}

	const normalized = baseIri.endsWith("/") || baseIri.endsWith("#") ? baseIri : `${baseIri}/`;
	return {
		aspect: (uuid) => `${normalized}aspect/${uuid}`,
		property: (aspectUuid, propName) => `${normalized}property/${aspectUuid}/${propName}`,
		shape: (uuid) => `${normalized}shape/${uuid}`,
	};
}

function selectSortedAspects(
	hierarchy: AspectHierarchySnapshot,
	onlyUuids?: readonly string[],
): AspectData[] {
	const filterSet = onlyUuids ? new Set(onlyUuids) : undefined;
	return hierarchy
		.all()
		.filter((aspect) => !filterSet || filterSet.has(aspect.uuid))
		.sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
}

function renderOwlClass(aspect: AspectData, iris: IriBuilder): string {
	const predicates: string[] = [];
	predicates.push("a owl:Class");

	const labels = formatLabels(aspect.title, aspect.labels);
	predicates.push(`rdfs:label ${labels.join(" , ")}`);
	predicates.push(`skos:prefLabel ${turtleString(aspect.title)}`);

	if (aspect.description) {
		predicates.push(`rdfs:comment ${turtleString(aspect.description)}`);
	}
	if (aspect.scopeNote) {
		predicates.push(`skos:scopeNote ${turtleString(aspect.scopeNote)}`);
	}
	if (aspect.aliases?.length) {
		predicates.push(
			`skos:altLabel ${aspect.aliases.map((alias) => turtleString(alias)).join(" , ")}`,
		);
	}
	if (aspect.extends?.length) {
		predicates.push(
			`rdfs:subClassOf ${
				aspect.extends.map((parent) => turtleIri(iris.aspect(parent))).join(" , ")
			}`,
		);
	}

	return formatSubjectBlock(turtleIri(iris.aspect(aspect.uuid)), predicates);
}

function renderOwlProperty(
	aspect: AspectData,
	property: AspectProperty,
	iris: IriBuilder,
): string {
	const isObject = isObjectProperty(property);
	const predicates: string[] = [];
	predicates.push(isObject ? "a owl:ObjectProperty" : "a owl:DatatypeProperty");

	const labels = formatLabels(property.title, property.labels);
	predicates.push(`rdfs:label ${labels.join(" , ")}`);

	if (property.description) {
		predicates.push(`rdfs:comment ${turtleString(property.description)}`);
	}
	if (property.aliases?.length) {
		predicates.push(
			`skos:altLabel ${property.aliases.map((alias) => turtleString(alias)).join(" , ")}`,
		);
	}

	predicates.push(`rdfs:domain ${turtleIri(iris.aspect(aspect.uuid))}`);

	if (isObject) {
		const targets = normalizeTargets(property.target);
		if (targets.length === 1) {
			predicates.push(`rdfs:range ${turtleIri(iris.aspect(targets[0]))}`);
		} else if (targets.length > 1) {
			const unionItems = targets.map((t) => turtleIri(iris.aspect(t))).join(" ");
			predicates.push(`rdfs:range [ a owl:Class ; owl:unionOf ( ${unionItems} ) ]`);
		}
	} else {
		predicates.push(`rdfs:range ${datatypeOf(property)}`);
	}

	return formatSubjectBlock(turtleIri(iris.property(aspect.uuid, property.name)), predicates);
}

function renderShaclShape(
	aspect: AspectData,
	effectiveProperties: readonly EffectiveAspectProperty[],
	iris: IriBuilder,
): string {
	const predicates: string[] = [
		"a sh:NodeShape",
		`sh:targetClass ${turtleIri(iris.aspect(aspect.uuid))}`,
	];

	for (const entry of effectiveProperties) {
		predicates.push(renderShaclProperty(entry, iris));
	}

	return formatSubjectBlock(turtleIri(iris.shape(aspect.uuid)), predicates);
}

function renderShaclProperty(entry: EffectiveAspectProperty, iris: IriBuilder): string {
	const prop = entry.property;
	const lines: string[] = [
		`sh:path ${turtleIri(iris.property(entry.definedBy, prop.name))}`,
	];

	const names = formatLabels(prop.title, prop.labels);
	lines.push(`sh:name ${names.join(" , ")}`);

	if (prop.description) {
		lines.push(`sh:description ${turtleString(prop.description)}`);
	}

	if (isObjectProperty(prop)) {
		const targets = normalizeTargets(prop.target);
		if (targets.length === 1) {
			lines.push(`sh:class ${turtleIri(iris.aspect(targets[0]))}`);
		} else if (targets.length > 1) {
			const branches = targets
				.map((t) => `[ sh:class ${turtleIri(iris.aspect(t))} ]`)
				.join(" ");
			lines.push(`sh:or ( ${branches} )`);
		}
	} else {
		const dt = datatypeOf(prop);
		if (dt !== "rdfs:Literal") {
			lines.push(`sh:datatype ${dt}`);
		}
	}

	if (prop.type === "array") {
		const minCount = prop.minItems !== undefined ? prop.minItems : prop.required ? 1 : undefined;
		if (minCount !== undefined) {
			lines.push(`sh:minCount ${minCount}`);
		}
		if (prop.maxItems !== undefined) {
			lines.push(`sh:maxCount ${prop.maxItems}`);
		}
	} else {
		if (prop.required) {
			lines.push("sh:minCount 1");
		}
		lines.push("sh:maxCount 1");
	}

	if (prop.validationList?.length) {
		const items = prop.validationList.map((v) =>
			typeof v === "number" ? turtleNumber(v) : turtleString(v)
		).join(" ");
		lines.push(`sh:in ( ${items} )`);
	}

	const regexes = [
		...(prop.validationRegex ? [prop.validationRegex] : []),
		...entry.extraValidationRegexes,
	];
	if (regexes.length === 1) {
		lines.push(`sh:pattern ${turtleString(regexes[0])}`);
	} else if (regexes.length > 1) {
		const branches = regexes.map((r) => `[ sh:pattern ${turtleString(r)} ]`).join(" ");
		lines.push(`sh:and ( ${branches} )`);
	}

	const indented = lines.map((line) => `\t\t${line}`).join(" ;\n");
	return `sh:property [\n${indented}\n\t]`;
}

function isObjectProperty(property: AspectProperty): boolean {
	return property.type === "uuid" ||
		(property.type === "array" && property.arrayType === "uuid");
}

/**
 * Maps Antbox scalar/array types to XSD/RDFS datatypes following `aspects.ts`
 * (`date` accepts both ISO date and ISO date-time, so it maps to `xsd:dateTime`).
 */
function datatypeOf(property: AspectProperty): string {
	const baseType = property.type === "array" ? property.arrayType : property.type;
	switch (baseType) {
		case "string":
			return "xsd:string";
		case "number":
			return "xsd:decimal";
		case "boolean":
			return "xsd:boolean";
		case "date":
			return "xsd:dateTime";
		case "object":
		default:
			return "rdfs:Literal";
	}
}

function normalizeTargets(target: string | string[] | undefined): string[] {
	if (target === undefined) return [];
	return Array.isArray(target) ? target : [target];
}

function formatLabels(title: string, labels?: Record<string, string>): string[] {
	const out = [turtleString(title)];
	if (!labels) return out;

	const langs = Object.keys(labels).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	for (const lang of langs) {
		const value = labels[lang];
		if (value !== undefined && value.length > 0) {
			out.push(turtleString(value, lang));
		}
	}
	return out;
}

function formatSubjectBlock(subject: string, predicates: readonly string[]): string {
	if (predicates.length === 0) return "";
	if (predicates.length === 1) {
		return `${subject} ${predicates[0]} .`;
	}
	const [first, ...rest] = predicates;
	const lines = [
		`${subject} ${first} ;`,
		...rest.map((pred, idx) => `\t${pred} ${idx === rest.length - 1 ? "." : ";"}`),
	];
	return lines.join("\n");
}

function turtleIri(iri: string): string {
	return `<${iri}>`;
}

export function escapeTurtleString(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		const code = value.charCodeAt(i);
		if (ch === "\\") {
			out += "\\\\";
		} else if (ch === '"') {
			out += '\\"';
		} else if (ch === "\n") {
			out += "\\n";
		} else if (ch === "\r") {
			out += "\\r";
		} else if (ch === "\t") {
			out += "\\t";
		} else if (code < 0x20 || code === 0x7f) {
			out += `\\u${code.toString(16).padStart(4, "0")}`;
		} else {
			out += ch;
		}
	}
	return out;
}

function turtleString(value: string, lang?: string): string {
	const escaped = `"${escapeTurtleString(value)}"`;
	return lang ? `${escaped}@${lang}` : escaped;
}

function turtleNumber(value: number): string {
	return Number.isFinite(value) ? String(value) : turtleString(String(value));
}
