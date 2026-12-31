import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const ONTOLOGY_PLANNER_SKILL_NAME = "ontology-planner";
export const ONTOLOGY_PLANNER_DESCRIPTION =
	"Plan, expand, validate, upload, and export an Antbox aspect ontology in four structured phases.";

const SKILL_DIR = fileURLToPath(
	new URL("../../application/ai/builtin_skills/ontology-planner", import.meta.url),
);

function stripFrontmatter(markdown: string): string {
	const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
	return (match ? match[1] : markdown).trim();
}

/**
 * Loads the `ontology-planner` skill directly from its builtin skill files (single source of
 * truth) and appends its bundled reference files (`rules.md` and `aspect-reference.md`).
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
