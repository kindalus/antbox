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
// Turtle IRIREF forbids U+0000..U+0020 and <>"{}|^`\
// oxlint-disable-next-line no-control-regex
const FORBIDDEN_IRI_CHARS = /[\u0000-\u0020<>"{}|^`\\]/;
const JS_ONLY_REGEX_SYNTAX = /\(\?<|\(\?[=!]|\\[bBk]|\\p\{/;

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
	const exportedUuids = new Set(aspects.map((a) => a.uuid));

	const blocks: string[] = [
		[
			"@prefix owl: <http://www.w3.org/2002/07/owl#> .",
			"@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
			"@prefix skos: <http://www.w3.org/2004/02/skos/core#> .",
			"@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .",
		].join("\n"),
		`${turtleIri(options.baseIri ?? "urn:antbox:ontology")} a owl:Ontology .`,
		[
			"skos:prefLabel a owl:AnnotationProperty .",
			"skos:altLabel a owl:AnnotationProperty .",
			"skos:scopeNote a owl:AnnotationProperty .",
		].join("\n"),
	];

	const referencedExternal = new Set<string>();
	for (const aspect of aspects) {
		blocks.push(renderOwlClass(aspect, iris));
		for (const parent of aspect.extends ?? []) {
			if (!exportedUuids.has(parent)) {
				referencedExternal.add(parent);
			}
		}

		for (const property of aspect.properties) {
			blocks.push(renderOwlProperty(aspect, property, iris));
			if (isObjectProperty(property)) {
				for (const target of normalizeTargets(property.target)) {
					if (!exportedUuids.has(target)) {
						referencedExternal.add(target);
					}
				}
			}
		}
	}

	const sortedExternal = Array.from(referencedExternal).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
	for (const uuid of sortedExternal) {
		blocks.push(renderOwlClassStub(uuid, hierarchy.get(uuid), iris));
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

function renderOwlClassStub(
	uuid: string,
	aspect: AspectData | undefined,
	iris: IriBuilder,
): string {
	const predicates = ["a owl:Class"];
	if (aspect) {
		const labels = formatLabels(aspect.title, aspect.labels);
		predicates.push(`rdfs:label ${labels.join(" , ")}`);
	}
	return formatSubjectBlock(turtleIri(iris.aspect(uuid)), predicates);
}

function renderShaclShape(
	aspect: AspectData,
	effectiveProperties: readonly EffectiveAspectProperty[],
	iris: IriBuilder,
): string {
	const warnings: string[] = [];
	const predicates: string[] = [
		"a sh:NodeShape",
		`sh:targetClass ${turtleIri(iris.aspect(aspect.uuid))}`,
	];

	for (const entry of effectiveProperties) {
		const regexes = collectPropertyRegexes(entry);
		if (regexes.some((r) => JS_ONLY_REGEX_SYNTAX.test(r))) {
			warnings.push(`# warning: JS-only regex syntax in ${entry.key}`);
		}
		predicates.push(renderShaclProperty(entry, iris, regexes));
	}

	const shapeBlock = formatSubjectBlock(turtleIri(iris.shape(aspect.uuid)), predicates);
	return warnings.length > 0 ? `${warnings.join("\n")}\n${shapeBlock}` : shapeBlock;
}

function collectPropertyRegexes(entry: EffectiveAspectProperty): string[] {
	return [
		...(entry.property.validationRegex ? [entry.property.validationRegex] : []),
		...entry.extraValidationRegexes,
	];
}

function renderShaclProperty(
	entry: EffectiveAspectProperty,
	iris: IriBuilder,
	regexes: readonly string[],
): string {
	const prop = entry.property;
	const lines: string[] = [
		`sh:path ${turtleIri(iris.property(entry.definedBy, prop.name))}`,
	];

	const names = formatLabels(prop.title, prop.labels);
	lines.push(`sh:name ${names.join(" , ")}`);

	if (prop.description) {
		lines.push(`sh:description ${turtleString(prop.description)}`);
	}

	const isObject = isObjectProperty(prop);
	if (isObject) {
		lines.push("sh:nodeKind sh:IRI");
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
		const dts = shaclDatatypesOf(prop);
		if (dts.length === 1) {
			lines.push(`sh:datatype ${dts[0]}`);
		} else if (dts.length > 1) {
			lines.push(`sh:or ( ${dts.map((d) => `[ sh:datatype ${d} ]`).join(" ")} )`);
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

	if (!isObject && prop.validationList?.length) {
		const items = prop.validationList.map((v) =>
			typeof v === "number" ? turtleNumber(v) : turtleString(v)
		).join(" ");
		lines.push(`sh:in ( ${items} )`);
	}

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
 * Maps Antbox scalar/array types to XSD/RDFS datatypes for OWL (`xsd:date` is not in the
 * OWL 2 datatype map, so `date` maps to `xsd:dateTime`).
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

function shaclDatatypesOf(p: AspectProperty): string[] {
	const base = p.type === "array" ? p.arrayType : p.type;
	if (base === "date") return ["xsd:date", "xsd:dateTime"];
	if (base === "number") return ["xsd:decimal", "xsd:integer", "xsd:double"];
	const dt = datatypeOf(p);
	return dt === "rdfs:Literal" ? [] : [dt];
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
