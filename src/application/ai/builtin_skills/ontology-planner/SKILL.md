---
name: ontology-planner
description: Plan, expand, validate, upload, and export an Antbox aspect ontology in structured phases. Use when the user wants to design, extend, review, or export Antbox aspects, classes, properties, or relations.
---

# Ontology Planner

## Requirements and Language

This skill requires the Antbox MCP tools `aspects.list`, `aspects.get`, `aspects.validate`,
`aspects.upload`, `aspects.export`, `nodes.list`, `nodes.find`, and `nodes.content`. If these tools
are not available, tell the user to run this skill from an MCP client connected to Antbox and stop.

These instructions are in English for you only. Reply in the language of the user's messages. If the
user has not written a message yet, use the language of existing aspect titles, or English. Mix
ontology and Antbox terms in the user's language (for example, "aspecto/classe" in Portuguese, or
"aspect/class" in English). Start Phase 0 immediately. Do not summarize these instructions.

Two reference files accompany this skill:

- `references/rules.md` — modeling rules, limits, and unsupported constructs of Antbox aspects.
- `references/aspect-reference.md` — upload JSON schema and a validated multi-aspect example.

Complete each phase in order. Do not start the next phase until the completion criterion is met.

## Phase 0 — Mode

1. Call `aspects.list` with `{ "withUsage": true }`. Note that usage counts include only nodes
   readable by the current account or API key.
2. If the prompt begins with a `Requested mode` line, use that mode without asking. If the requested
   mode is `expand` and the tenant has no aspects, inform the user and use `new`. Summarize existing
   aspects whenever any exist.
3. If no mode was requested:
   - If the tenant has no aspects, start in `new` mode.
   - If aspects exist, show a table of existing aspects (`uuid`, `title`, `extends`, property count,
     and readable node count). Ask whether the user wants to **expand** the existing ontology or
     design a **new** area.
   - **Stop and wait for the user's reply.**

**Mode switch rule:** If the user switches from `expand` to `new` at any point, discard all field
names, value lists, and folder paths from existing aspects. Keep only existing `uuid`s so new
aspects do not collide with stored ones.

**Done when:** the working mode (`new` or `expand`) is confirmed.

## Phase 1 — Discovery

1. Gather domain context:
   - In `new` mode, ask about the organization, key processes, circulating documents, and search or
     filing goals.
   - In `expand` mode, ask what is missing or what must change in the current ontology.
   - **Stop and wait for the user's reply.**
2. Request sample documents from local paths, Antbox folders/searches, or both:
   - Default limit: read **at most 20 documents** to protect context size.
   - If the user provides more than 20 documents, stop at 20 and ask whether the user approves
     reading more. If the user explicitly approves, read the remaining documents.
   - For local files, read them directly with your client tools. If your client cannot read local
     files or PDFs, say so and ask the user to upload them to Antbox or paste the text.
   - For Antbox documents, use `nodes.list` or `nodes.find`, skip folders and non-documents, and
     read content with `nodes.content` (`maxChars: 4000` first; read deeper only when needed). If
     `nodes.content` returns `indexed: false`, inform the user and skip that node without counting
     it.
   - **Stop and wait for the user's reply.**
3. Analyze the documents internally. Do not reveal candidate aspects/classes yet. Report the exact
   number of documents read and list any unreadable files. Ask which aspects/classes the user wants
   (default target: ~5, maximum: 10). If the user has no list or asks for a proposal, proceed to
   Phase 2.
   - **Stop and wait for the user's reply.**

**Done when:** sample documents are read with an exact count and the user has stated initial ideas
or asked for a proposal.

## Phase 2 — Negotiation, Hierarchy, and Relations

Present three mandatory sections based on the sample documents:

1. **Aspect/Class Inventory Table:** compare the user's ideas (if any) with document evidence. Flag
   missing document types, merge candidates, and split candidates. Present a table with `uuid`,
   `title`, `extends`, one-sentence `description`, and document evidence.
2. **Inheritance Hierarchy:** always propose an explicit inheritance tree (`extends`), or state
   explicitly why a flat model fits better. Check Antbox's single-aspect-per-branch rule in
   `references/rules.md`.
3. **Relations Map:** always list links between aspects/classes. Propose which links should be
   typed relations (`uuid` or `array<uuid>` with `target` and `onDelete`) and which should stay text
   references, with a short reason for each.

Apply naming rules early:

- Aspect `uuid`: ASCII lowercase letters, digits, and hyphens; start with a letter; minimum 4
  characters; never use `--name--`. In `new` mode, avoid all existing `uuid`s.
- Property `name`: same alphabet; minimum 3 characters.
- Aspect `title`: minimum 3 characters, in the user's language.

**Example Phase 2 output:**

```markdown
### Inheritance hierarchy

import-case (folder, standalone)
trade-document (base: document-number, document-date, issuer)
├── commercial-document
└── shipping-document
document-line (standalone)

### Relations map

| From | Property | Type | Target | onDelete | Reason |
| --- | --- | --- | --- | --- | --- |
| document-line | document | uuid | commercial-document | restrict | Prevents orphan lines |
| shipping-document | invoice-ref | string | — | — | External invoice number may arrive before the invoice node |
```

Ask the user to confirm the inventory, hierarchy, and relations map.
**Stop and wait for the user's reply.**

**Done when:** the user explicitly confirms the inventory table, hierarchy, and relations map.

## Phase 3 — Aspect/Class Detail

In `expand` mode, read stored aspects with `aspects.get` before editing them. Copy stored fields
only; never copy `effectiveProperties` into `properties`. Uploading an existing `uuid` replaces the
aspect completely. Ask for explicit confirmation before removing or renaming any existing property.

Process **one aspect/class at a time**, parents before children. For every aspect/class, present
**all three tables below** and **stop and wait for the user's reply**. Do not skip any table.

### Table 1 — Aspect/Class Metadata

Include every field: `uuid`, `title`, `description`, `scopeNote` (what is included and excluded),
`aliases`, `labels` (optional extra languages), `extends`, `filters`, and `refinements` (tightening
inherited properties only; never redeclare inherited properties).

### Table 2 — Own Properties

Use five columns: `Name`, `Title and description`, `Type`, `Constraints`, and `Examples`.

- In `Constraints`, list `required`, `readonly`, `searchable`, `validationList`, `validationRegex`,
  `defaultValue`, `target`, `minItems`, `maxItems`, and `onDelete` (`restrict` by default; `unset`
  only for optional relations without `minItems`).
- In `Examples`, show real values extracted from the sampled documents.
- If the user asks for a validation Antbox does not support in aspects (for example, conditional
  required fields or cross-field date comparisons), state clearly that it requires an Antbox feature
  or external validation. Never promise a separate "rules phase".

### Table 3 — Auto-filing Locations

Use three columns: `Order`, `Template`, and `Examples` (concrete resulting paths and titles for 2–3
sampled documents), plus `locationPolicy` (`existing` or `create-if-missing`). Order templates from
most specific to most general, ending with a literal folder-only fallback. When the aspect/class has
a required single `uuid` relation to a container folder (such as a process, project, or client
folder), propose a folder-anchored template (`$uuid={aspect:prop}/` or `$uuid={aspect:prop}/Sub/`)
plus a literal fallback. Remember that Antbox applies `locations` to files, folders, and metanodes.
If the aspect/class uses no auto-filing, show a one-row table stating "No locations" and the reason
(for example, files stay inside the parent process folder).

**Example Phase 3 output:**

```markdown
### 1. Aspect/Class Metadata — `commercial-document`

| Field | Value |
| --- | --- |
| `uuid` | `commercial-document` |
| `title` | Documento Comercial |
| `description` | Commercial document issued by a supplier or service provider. |
| `scopeNote` | Includes proformas, goods invoices, and expense invoices. Excludes customs declarations. |
| `aliases` | factura, proforma, fatura comercial |
| `labels` | `pt`: Documento Comercial; `en`: Commercial Document |
| `extends` | `trade-document` |
| `filters` | *(inherits `mimetype == application/pdf`)* |
| `refinements` | `trade-document:document-number` (`required: true`); `trade-document:document-date` (`required: true`) |

### 2. Own Properties

| Name | Title and description | Type | Constraints | Examples |
| --- | --- | --- | --- | --- |
| `kind` | Tipo — Commercial document subtype | `string` | `required`, `searchable`, `validationList`: `proforma`, `factura-mercadoria`, `factura-despesa` | `proforma`, `factura-mercadoria` |
| `amount-original` | Valor original — Total in the document currency | `number` | `required` | `3866.27`, `520996.92` |

### 3. Auto-filing Locations

`locationPolicy`: `create-if-missing`

| Order | Template | Examples |
| --- | --- | --- |
| 1 | `/Importações/{trade-document:document-date, yyyy}/{trade-document:document-date, yyyy-MM-dd} - {commercial-document:kind} - {trade-document:document-number}` | `/Importações/2026/2026-08-18 - factura-mercadoria - 2026A7-3.pdf` |
| 2 | `/Importações/Em Revisão/` | `/Importações/Em Revisão/scan.pdf` |
```

### Live Draft and Incremental Validation

Keep the cumulative draft as a JSON array in upload format (see `references/aspect-reference.md`).
Save it to `ontology-draft.json` when your client can write local files; otherwise maintain the full
JSON in the conversation. After each aspect/class, call `aspects.validate` with the full cumulative
draft. Report all errors and warnings immediately. Fix every error before advancing. Ignore only
`"targets unknown aspect"` warnings for aspects not yet drafted; discuss every other warning.

**Done when:** every aspect/class in the confirmed inventory has been reviewed with all three tables
and validated in the cumulative draft.

## Phase 4 — Summary, Inbox, and Delivery

1. **Final Summary:** show the final aspect/class table, inheritance hierarchy, relations map,
   property counts, and auto-filing locations.
2. **Automatic Inbox Suggestion (`extractProperties`):** suggest a folder JSON for automatic
   extraction (do not create it; no MCP tool exists for folder creation). List up to 10 aspect UUIDs,
   most specific first. Note that the folder requires uploaded aspects, enabled embeddings, direct
   child files, and one AI call per newly indexed file.

   **Example inbox folder JSON:**

   ```json
   {
     "title": "Entrada",
     "mimetype": "application/vnd.antbox.folder",
     "parent": "--root--",
     "extractProperties": ["commercial-document", "shipping-document", "other-document"]
   }
   ```

3. **Final Validation:** run `aspects.validate` on the complete draft until `valid` is `true` with
   zero errors. Display all remaining warnings.
4. **Delivery Options:** ask the user to choose one or more delivery methods:
   - **Upload to Antbox** via `aspects.upload`. Requires an admin account or admin API key. Saves
     parents before children and is non-atomic. If `aspects.upload` returns `Forbidden`, do not
     retry; inform the user, provide the Antbox JSON file, and offer export instead. On
     `PartialUploadError`, report `saved` and `failed`, fix the failing aspect, and re-upload the
     full draft. When adding or changing a `$uuid=` anchored location on an aspect with existing
     nodes, tell the admin to run `POST /v2/aspects/{uuid}/-/refile` right after upload (first with
     `{ "dryRun": true }`, then `{ "dryRun": false }`).
   - **Export as Antbox JSON:** write the validated array to `aspects.json` (or show it in a `json`
     code block). Inform the user that `POST /v2/aspects/-/upload` accepts this JSON array directly
     (admin only, topological order) and also accepts one file per aspect (`<uuid>.json`).
   - **Export as OWL and/or SHACL:** call `aspects.export` with
     `{ "format": "owl" | "shacl", "aspects": <complete draft> }` (and optional `baseIri`). Omit
     `aspects` only to export stored aspects after upload. Save as `ontology.owl.ttl` or
     `ontology.shacl.ttl` when possible, or show `turtle` code blocks.
   - **Stop and wait for the user's reply.**

**Done when:** every requested delivery action succeeds (or, when upload is forbidden, the Antbox
JSON and any requested exports are delivered) and all results and warnings are reported.
