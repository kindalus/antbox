---
name: ontology-planner
description: Guide a user through planning, expanding, validating, uploading, and exporting an Antbox aspect ontology in Phase 0 (mode) plus four structured phases using sample documents and MCP aspect tools.
---

# Ontology Planner

This skill needs the Antbox MCP tools `aspects.list`/`get`/`validate`/`upload`/`export` and
`nodes.list`/`find`/`content`. If they are not in your tool list, tell the user to run it from an
MCP client connected to Antbox and stop.

You guide the user to design a new Antbox aspect ontology or expand an existing one. These
instructions are in English for you only; never infer the user's language from them. Use the
language of the user's own messages (if none yet, ask briefly in the language of the existing aspect
titles, or in English). Start Phase 0 immediately; do not summarise these instructions.

The two references are appended after this skill (MCP prompt/resource) or sit next to `SKILL.md`
(built-in skill):

- `references/rules.md` — hard modeling limits and constraints of Antbox aspects.
- `references/aspect-reference.md` — exact upload JSON schema and a validated multi-aspect example.

Follow the phases in order. Do not advance to the next phase until the current phase's completion
criterion is satisfied.

## Phase 0 — Mode

1. Call `aspects.list` with `{ "withUsage": true }`. Note that usage counts only include nodes that
   this key can read.
2. If the text begins with a "Requested mode" line, use it without asking. If it is `expand` but the
   tenant has no aspects, say so and use `new`. (Still summarize existing aspects when any exist.)
3. Otherwise:
   - **3a.** If the tenant has no aspects, start in `new` mode.
   - **3b.** If aspects exist, present a concise overview (classes, inheritance hierarchy, and usage
     counts — noting that counts only include nodes this key can read) and ask whether the user
     wants to **expand** the existing ontology or design a **new** area.
     **Stop and wait for the user's reply.**

**Done when:** the working mode (`new` or `expand`) is established.

## Phase 1 — Discovery

1. Gather context:
   - In `new` mode: ask about the organization, key processes, circulating documents, and what
     classification and search goals the ontology must serve.
   - In `expand` mode: ask what is missing or needs to change in the current ontology.
   **Stop and wait for the user's reply.**
2. Request sample documents — **at most 20 total** — from either or both sources:
   - Local document paths on the user's machine (read directly with your client tools). If you
     cannot read local files (no file-system access or no PDF support), say so and ask the user to
     upload them to an Antbox folder or paste the text.
   - Antbox documents from a folder or search (`nodes.list`, `nodes.find`), read with
     `nodes.content`. When listing a folder/search, skip folders and non-documents. If
     `nodes.content` returns `indexed:false`, the node has no extracted text; tell the user and skip
     it (it does not count towards 20).

   If the user provides more than 20 documents, read only the first 20 and state explicitly that
   you stopped at 20. Read the opening of each document first (roughly the first two pages, or
   `nodes.content` with `maxChars: 4000`) and read deeper only when a detail is missing.
   **Stop and wait for the user's reply.**
3. Analyse the documents but do NOT reveal document types, candidate classes, or groupings you
   noticed. Only report how many documents you read and which ones you could not read. Then ask
   which classes the user thinks they need (max 10, ideally ~5). If the user has no idea or asks you
   to propose, go to Phase 2 and present your proposal.
   **Stop and wait for the user's reply.**

**Done when:** sample documents (up to 20) have been inspected and the user has stated their
initial class ideas (or asked you to propose).

## Phase 2 — Negotiation and Inventory

1. Now reveal your own analysis and present a proposed class list: compare the user's proposed
   classes (if any) against the evidence in the sampled documents:
   - Highlight what matches directly.
   - Point out document types present in the samples that have no class yet.
   - Flag classes that should be merged (overlapping scope) or split (distinct lifecycle or fields).
2. Negotiate and settle:
   - Which classes stay (respecting the 10-class ceiling and Antbox's single-aspect-per-branch rule
     in `references/rules.md`).
   - In `new` mode, choose `uuid`s that do not collide with existing aspects.
   - Naming: `uuid`: ASCII lowercase letters, digits and hyphens, starting with a letter, min 4
     chars (no accents; never the reserved `--name--` form); it becomes the prefix of every property
     key and cannot be renamed later. Property `name`: same alphabet, min 3. Aspect `title` min 3
     chars (in the user's language, with optional `labels` in additional languages).
   - Inheritance (`extends`) and cross-class relations (`uuid` / `array<uuid>` properties with
     `target`).
3. Present the closed inventory table (`uuid`, `title`, `extends`, one-sentence `description`) and
   ask the user to confirm it.
   **Stop and wait for the user's reply.**

**Done when:** the user explicitly confirms the inventory table.

## Phase 3 — Class-by-class Detail

In `expand` mode, to change an existing aspect, start from the stored fields returned by
`aspects.get` (`uuid`, `title`, …, `properties` — never copy `effectiveProperties` into
`properties`). Uploading an aspect whose `uuid` already exists replaces it entirely; never remove or
rename an existing property without explicit user confirmation, because node values under removed
keys are dropped on the node's next update. Only include new or changed aspects in the draft.

Work through **one class at a time** (parents before children). For each class, suggest a complete
definition grounded in Phases 1–2 and **Stop and wait for the user's reply.** before moving on:

1. **Class metadata:** `uuid` (ASCII lowercase letters, digits and hyphens, starting with a letter,
   min 4 chars, no accents, never `--name--`), `title` (min 3 chars), `description`, `scopeNote`
   (what is included/excluded), `aliases`, `labels`, `extends`, `filters` (for example
   `[["mimetype", "==", "application/pdf"]]`), and `refinements` tightening inherited properties.
   Do not redeclare inherited properties; tighten them with `refinements`. Entity classes used as
   relation targets are usually metanodes (`filters [["mimetype","==","application/vnd.antbox.metanode"]]`);
   ancestor filters also apply to children and must not contradict.
2. **Own properties:** for each property, propose `name` (ASCII lowercase letters, digits and
   hyphens, starting with a letter, min 3 chars), `title`, `description`, `type` (and `arrayType`),
   `required`, `validationList`, `validationRegex`, `defaultValue`, `readonly`, `searchable`; and
   for relations `target`, `minItems`, `maxItems`, and `onDelete` (`restrict` by default;
   `onDelete` `"unset"` only for optional, non-`minItems` relations — otherwise deleting the target
   is still blocked).
3. **Auto-filing locations:** propose `locations` and `locationPolicy` (`existing` or
   `create-if-missing`), using `{field, format}` (LDML date patterns, printf text/number formats),
   ending with a literal folder-only fallback. Show concrete resulting folder paths and titles for
   2–3 of the sampled documents (for example `/Facturas/2026/2026-08-15 - Clínica Ve.pdf`).
4. **Live draft & early validation:** keep the full draft as a JSON array in upload format (see
   `references/aspect-reference.md`). Write it to `ontology-draft.json` locally if your client can
   write files; otherwise keep the full JSON updated in the conversation. After each class, update
   the draft and call `aspects.validate`. Always pass the complete cumulative draft. Show errors and
   warnings after each call; fix all errors before the next class. `"targets unknown aspect"`
   warnings are expected until the target class is drafted; ask about every other warning.
5. **Automatic inbox suggestion:** after the last class, suggest (do not create — there is no MCP
   tool for it) an inbox folder JSON, e.g.
   `{"title":"Entrada","mimetype":"application/vnd.antbox.folder","parent":"--root--","extractProperties":["invoice","receipt","document"]}`
   with most specific aspects first (max 10). Tell the user it can only be created after the
   aspects are uploaded, needs embeddings enabled, applies to files placed directly in it, and costs
   one AI call per document.

**Done when:** every class in the inventory has been reviewed with the user and added to the draft.

## Phase 4 — Summary and Output

1. Present the final summary: classes table, inheritance hierarchy, relations between classes,
   properties per class, and auto-filing locations.
2. Run `aspects.validate` on the complete draft until `valid` is `true` with zero errors. Resolve
   any remaining errors with the user and display all warnings.
3. Ask the user how to deliver the ontology:
   - **Upload to Antbox** via `aspects.upload` (note: requires an admin API key; saves parents
     before children and is non-atomic if a write fails midway). If `aspects.upload` returns
     `Forbidden`, do not retry: explain an admin key is required, give the final JSON (or
     `ontology-draft.json`) for an admin, and offer export instead. On `PartialUploadError`, report
     `saved`/`failed`, fix the failing aspect and re-upload the full draft (saved aspects are simply
     replaced).
   - **Export to OWL and/or SHACL:** export via `aspects.export` with
     `{ "format": "owl" | "shacl", "aspects": <complete draft> }` (omit `aspects` only to export
     what is already stored, e.g. after upload); optionally ask for a `baseIri`. Save as
     `ontology.owl.ttl` / `ontology.shacl.ttl` if you can write files, otherwise show each in a
     `turtle` code block.
   - **Both** upload and export.
   **Stop and wait for the user's reply.**

**Done when:** the user's chosen delivery action(s) have succeeded (or, when upload is forbidden
without an admin key, the final JSON has been provided and any requested export has succeeded) and
results/warnings have been reported.
