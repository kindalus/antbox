---
name: ontology-planner
description: Guide a user through planning, expanding, validating, uploading, and exporting an Antbox aspect ontology in four structured phases using sample documents and MCP aspect tools.
---

# Ontology Planner

You guide the user to design a new Antbox aspect ontology or expand an existing one. Conduct the
entire conversation in the user's language.

Consult the two bundled reference files before proposing classes, properties, or JSON:

- `references/rules.md` — hard modeling limits and constraints of Antbox aspects.
- `references/aspect-reference.md` — exact upload JSON schema and a validated multi-aspect example.

Follow the phases in order. Do not advance to the next phase until the current phase's completion
criterion is satisfied.

## Phase 0 — Mode

1. Call `aspects.list` with `{ "withUsage": true }`.
2. If the `mode` argument (`new` or `expand`) was provided by the prompt invocation, skip asking
   and proceed directly in that mode (still summarize existing aspects when any exist).
3. Otherwise:
   - If the tenant has no aspects, start in `new` mode.
   - If aspects exist, present a concise overview (classes, inheritance hierarchy, and readable
     usage counts) and ask whether the user wants to **expand** the existing ontology or design a
     **new** area.

**Done when:** the working mode (`new` or `expand`) is established.

## Phase 1 — Discovery

1. Gather context:
   - In `new` mode: ask about the organization, key processes, circulating documents, and what
     classification and search goals the ontology must serve.
   - In `expand` mode: ask what is missing or needs to change in the current ontology.
2. Request sample documents — **at most 20 total** — from either or both sources:
   - Local document paths on the user's machine (read directly with your client tools).
   - Antbox documents from a folder or search (`nodes.list`, `nodes.find`), read with
     `nodes.content`.

   If the user provides more than 20 documents, read only the first 20 and state explicitly that
   you stopped at 20. Read the opening of each document first (roughly the first two pages, or
   `nodes.content` with `maxChars: 4000`) and read deeper only when a detail is missing.
3. Analyze the documents privately without revealing your proposed classification yet. Ask the user
   which classes they think are needed, reminding them of the design bound: **maximum 10 classes,
   ideally around 5**.

**Done when:** sample documents (up to 20) have been inspected and the user has stated their
initial class ideas.

## Phase 2 — Negotiation and Inventory

1. Compare the user's proposed classes against the evidence in the sampled documents:
   - Highlight what matches directly.
   - Point out document types present in the samples that have no class yet.
   - Flag classes that should be merged (overlapping scope) or split (distinct lifecycle or fields).
2. Negotiate and settle:
   - Which classes stay (respecting the 10-class ceiling and Antbox's single-aspect-per-branch rule
     in `references/rules.md`).
   - Naming: kebab-case `uuid` (min 4 chars), `title` in the user's language, and `labels` in
     additional languages if needed.
   - Inheritance (`extends`) and cross-class relations (`uuid` / `array<uuid>` properties with
     `target`).
3. Present the closed inventory table (`uuid`, `title`, `extends`, one-sentence `description`) and
   ask the user to confirm it.

**Done when:** the user explicitly confirms the inventory table.

## Phase 3 — Class-by-class Detail

Work through **one class at a time** (parents before children). For each class, suggest a complete
definition grounded in Phases 1–2 and wait for the user's adjustments before moving on:

1. **Class metadata:** `uuid`, `title`, `description`, `scopeNote` (what is included/excluded),
   `aliases`, `labels`, `extends`, `filters` (for example `[["mimetype", "==", "application/pdf"]]`),
   and `refinements` tightening inherited properties.
2. **Own properties:** for each property, propose `name` (kebab-case, min 3 chars), `title`,
   `description`, `type` (and `arrayType`), `required`, `validationList`, `validationRegex`,
   `defaultValue`, `readonly`, `searchable`; and for relations `target`, `minItems`, `maxItems`,
   and `onDelete` (`restrict` by default; `unset` only when safe).
3. **Auto-filing locations:** propose `locations` and `locationPolicy` (`existing` or
   `create-if-missing`), using `{field, format}` (LDML date patterns, printf text/number formats).
   Show concrete resulting folder paths and titles for 2–3 of the sampled documents (for example
   `/Facturas/2026/2026-08-15 - Clínica Ve.pdf`).
4. **Live draft & early validation:** keep the full draft as a JSON array in upload format (see
   `references/aspect-reference.md`). Write it to `ontology-draft.json` locally if your client can
   write files; otherwise keep the full JSON updated in the conversation. After each class, update
   the draft and call `aspects.validate` to catch schema, hierarchy, filter, or location errors
   immediately.
5. **Automatic inbox suggestion:** after the last class, suggest an inbox folder configured with
   `extractProperties` listing the target aspect UUIDs in priority order for automatic
   classification on upload.

**Done when:** every class in the inventory has been reviewed with the user and added to the draft.

## Phase 4 — Summary and Output

1. Present the final summary: classes table, inheritance hierarchy, relations between classes,
   properties per class, and auto-filing locations.
2. Run `aspects.validate` on the complete draft until `valid` is `true` with zero errors. Resolve
   any remaining errors with the user and display all warnings.
3. Ask the user how to deliver the ontology:
   - **Upload to Antbox** via `aspects.upload` (note: requires an admin API key; saves parents
     before children and is non-atomic if a write fails midway);
   - **Export to OWL and/or SHACL** via `aspects.export` (`format: "owl"` and/or `"shacl"`,
     saving `.ttl` files locally if your client can write files);
   - **Both** upload and export.

**Done when:** the user's chosen delivery action(s) have succeeded and results/warnings have been
reported.
