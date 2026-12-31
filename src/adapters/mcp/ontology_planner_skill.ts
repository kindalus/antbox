import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

export const ONTOLOGY_PLANNER_SKILL_NAME = "ontology-planner";
export const ONTOLOGY_PLANNER_DESCRIPTION =
	"Plan, expand, validate, upload, and export an Antbox aspect ontology in structured phases. Use when the user wants to design, extend, review, or export Antbox aspects, classes, properties, or relations.";

export const ONTOLOGY_PLANNER_SKILL_URI = "skill://ontology-planner/SKILL.md";
export const ONTOLOGY_PLANNER_RULES_URI = "skill://ontology-planner/references/rules.md";
export const ONTOLOGY_PLANNER_ASPECT_REF_URI =
	"skill://ontology-planner/references/aspect-reference.md";

const SKILL_DIR = fileURLToPath(
	new URL("../../application/ai/builtin_skills/ontology-planner", import.meta.url),
);

interface SkillFileSpec {
	readonly uri: string;
	readonly relativePath: string;
	readonly resourceName: string;
	readonly description: string;
}

const ONTOLOGY_PLANNER_FILES: readonly SkillFileSpec[] = [
	{
		uri: ONTOLOGY_PLANNER_SKILL_URI,
		relativePath: "SKILL.md",
		resourceName: ONTOLOGY_PLANNER_SKILL_NAME,
		description: ONTOLOGY_PLANNER_DESCRIPTION,
	},
	{
		uri: ONTOLOGY_PLANNER_RULES_URI,
		relativePath: "references/rules.md",
		resourceName: "ontology-planner-rules",
		description: "Modeling rules, limits, and unsupported constructs of Antbox aspects",
	},
	{
		uri: ONTOLOGY_PLANNER_ASPECT_REF_URI,
		relativePath: "references/aspect-reference.md",
		resourceName: "ontology-planner-aspect-reference",
		description: "Aspect upload JSON schema and a validated multi-aspect example",
	},
];

export interface SkillResourceEntry {
	readonly uri: string;
	readonly name: string;
	readonly description: string;
	readonly mimeType: "text/markdown";
}

export interface SkillResourceDigest {
	readonly uri: string;
	readonly digest: string;
	readonly size: number;
}

export interface SkillDescriptor {
	readonly uri: string;
	readonly frontmatter: Record<string, unknown>;
	readonly resources: SkillResourceDigest[];
}

function stripFrontmatter(markdown: string): string {
	const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
	return (match ? match[1] : markdown).trim();
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
	const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!match) {
		throw new Error("SKILL.md is missing YAML frontmatter");
	}

	const parsed = parseYaml(match[1]);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("SKILL.md YAML frontmatter must be a mapping");
	}

	return parsed as Record<string, unknown>;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const digest = await crypto.subtle.digest("SHA-256", copy);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns the MCP `resources/list` entries for the `ontology-planner` skill under `skill://`.
 */
export async function getOntologyPlannerSkillResources(): Promise<SkillResourceEntry[]> {
	const skillRaw = await fs.readFile(`${SKILL_DIR}/SKILL.md`, "utf-8");
	const frontmatter = parseFrontmatter(skillRaw);
	const skillName = typeof frontmatter.name === "string"
		? frontmatter.name
		: ONTOLOGY_PLANNER_SKILL_NAME;
	const skillDescription = typeof frontmatter.description === "string"
		? frontmatter.description
		: ONTOLOGY_PLANNER_DESCRIPTION;

	return ONTOLOGY_PLANNER_FILES.map((file) => ({
		uri: file.uri,
		name: file.uri === ONTOLOGY_PLANNER_SKILL_URI ? skillName : file.resourceName,
		description: file.uri === ONTOLOGY_PLANNER_SKILL_URI ? skillDescription : file.description,
		mimeType: "text/markdown",
	}));
}

/**
 * Reads one `skill://ontology-planner/...` resource file verbatim (preserving YAML frontmatter
 * in `SKILL.md`). Returns `undefined` when `uri` is not one of the exposed skill files.
 */
export async function readOntologyPlannerSkillFile(
	uri: string,
): Promise<{ uri: string; mimeType: "text/markdown"; text: string } | undefined> {
	const spec = ONTOLOGY_PLANNER_FILES.find((file) => file.uri === uri);
	if (!spec) {
		return undefined;
	}

	const text = await fs.readFile(`${SKILL_DIR}/${spec.relativePath}`, "utf-8");
	return {
		uri: spec.uri,
		mimeType: "text/markdown",
		text,
	};
}

/**
 * Builds the SEP-2640 `skills/list` and `skills/get` descriptor for `ontology-planner`,
 * with exact YAML frontmatter, SHA-256 digests, and UTF-8 byte sizes.
 */
export async function getOntologyPlannerSkillDescriptor(): Promise<SkillDescriptor> {
	const encoder = new TextEncoder();
	const loaded = await Promise.all(
		ONTOLOGY_PLANNER_FILES.map(async (file) => {
			const text = await fs.readFile(`${SKILL_DIR}/${file.relativePath}`, "utf-8");
			const bytes = encoder.encode(text);
			const hex = await sha256Hex(bytes);
			return {
				file,
				text,
				digest: `sha256:${hex}`,
				size: bytes.byteLength,
			};
		}),
	);

	const skillEntry = loaded.find((item) => item.file.uri === ONTOLOGY_PLANNER_SKILL_URI)!;
	const frontmatter = parseFrontmatter(skillEntry.text);

	return {
		uri: ONTOLOGY_PLANNER_SKILL_URI,
		frontmatter,
		resources: loaded.map((item) => ({
			uri: item.file.uri,
			digest: item.digest,
			size: item.size,
		})),
	};
}

/**
 * Loads the `ontology-planner` skill directly from its builtin skill files (single source of
 * truth) and appends its bundled reference files (`rules.md` and `aspect-reference.md`).
 * Used by `prompts/get` and the legacy `antbox://skills/ontology-planner` transition URI.
 */
export async function loadOntologyPlannerText(mode?: "new" | "expand"): Promise<string> {
	const [skillRaw, rulesRaw, refRaw] = await Promise.all([
		fs.readFile(`${SKILL_DIR}/SKILL.md`, "utf-8"),
		fs.readFile(`${SKILL_DIR}/references/rules.md`, "utf-8"),
		fs.readFile(`${SKILL_DIR}/references/aspect-reference.md`, "utf-8"),
	]);

	const parts: string[] = [];
	if (mode === "new") {
		parts.push(
			"> **Requested mode:** `new` — start a new ontology area; skip asking for the mode in Phase 0.",
		);
	} else if (mode === "expand") {
		parts.push(
			"> **Requested mode:** `expand` — expand the existing ontology; skip asking for the mode in Phase 0.",
		);
	}

	parts.push(stripFrontmatter(skillRaw));
	parts.push("---\n\n" + rulesRaw.trim());
	parts.push("---\n\n" + refRaw.trim());

	return parts.join("\n\n") + "\n";
}
