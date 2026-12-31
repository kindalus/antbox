import { describe, it } from "bdd";
import { expect } from "expect";
import { InMemoryConfigurationRepository } from "adapters/inmem/inmem_configuration_repository.ts";
import { AspectsService, type CreateAspectData } from "./aspects_service.ts";
import type { AuthenticationContext } from "../security/authentication_context.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import type { AspectProperty } from "domain/configuration/aspect_data.ts";
import type { NodeFilter } from "domain/nodes/node_filter.ts";

describe("AspectsService", () => {
	const adminCtx: AuthenticationContext = {
		tenant: "test",
		principal: {
			email: "admin@test.com",
			groups: [ADMINS_GROUP_UUID],
		},
		mode: "Action",
	};

	const nonAdminCtx: AuthenticationContext = {
		tenant: "test",
		principal: {
			email: "user@test.com",
			groups: ["regular-users"],
		},
		mode: "Action",
	};

	let aspectCounter = 0;

	function createAspectInput(overrides: Partial<CreateAspectData> = {}): CreateAspectData {
		aspectCounter += 1;

		return {
			uuid: `aspect-${aspectCounter}-uuid`,
			title: "Test Aspect",
			filters: [],
			properties: [],
			...overrides,
		};
	}

	describe("createAspect", () => {
		it("should create aspect successfully as admin", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const properties: AspectProperty[] = [
				{
					name: "author-name",
					title: "Author Name",
					type: "string",
					required: true,
				},
				{
					name: "publish-date",
					title: "Publish Date",
					type: "string",
					readonly: false,
				},
			];

			const filters: NodeFilter[] = [["mimetype", "==", "text/markdown"]];

			const aspectData = createAspectInput({
				title: "Article Aspect",
				description: "Metadata for articles",
				filters,
				properties,
			});

			const result = await service.createAspect(adminCtx, aspectData);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				const aspect = result.value;
				expect(aspect.title).toBe("Article Aspect");
				expect(aspect.description).toBe("Metadata for articles");
				expect(aspect.filters.length).toBe(1);
				expect(aspect.properties.length).toBe(2);
				expect(aspect.properties[0].name).toBe("author-name");
				expect(aspect.properties[0].required).toBe(true);
				expect(aspect.uuid).toBe(aspectData.uuid);
				expect(typeof aspect.createdTime).toBe("string");
				expect(typeof aspect.modifiedTime).toBe("string");
			}
		});

		it("should create aspect with empty filters and properties", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Simple Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				expect(result.value.filters.length).toBe(0);
				expect(result.value.properties.length).toBe(0);
			}
		});

		it("should accept grouped aspect filters", async () => {
			const service = new AspectsService(new InMemoryConfigurationRepository());
			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					filters: [
						[["mimetype", "==", "text/plain"]],
						[["mimetype", "==", "text/markdown"]],
					],
				}),
			);

			expect(result.isRight()).toBe(true);
		});

		it("should reject invalid aspect filter operators", async () => {
			const service = new AspectsService(new InMemoryConfigurationRepository());
			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					filters: [["mimetype", "invalid", "text/plain"]] as never,
				}),
			);

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("ValidationError");
			}
		});

		it("should reject creation as non-admin", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.createAspect(
				nonAdminCtx,
				createAspectInput({
					title: "Test Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("ForbiddenError");
			}
		});

		it("should validate aspect title length", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "AB",
					filters: [],
					properties: [],
				}),
			);

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("ValidationError");
			}
		});

		it("should validate property name format", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const properties: AspectProperty[] = [
				{
					name: "a", // Too short
					title: "Invalid Property",
					type: "string",
				},
			];

			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Invalid Aspect",
					filters: [],
					properties,
				}),
			);

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("ValidationError");
			}
		});
	});

	describe("getAspect", () => {
		it("should get aspect successfully", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Test Aspect",
					description: "Test description",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const result = await service.getAspect(adminCtx, createResult.value.uuid);

				expect(result.isRight()).toBe(true);
				if (result.isRight()) {
					expect(result.value.uuid).toBe(createResult.value.uuid);
					expect(result.value.title).toBe("Test Aspect");
				}
			}
		});

		it("should allow non-admin to get aspect", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Public Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const result = await service.getAspect(nonAdminCtx, createResult.value.uuid);

				expect(result.isRight()).toBe(true);
			}
		});

		it("should return error for non-existent aspect", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.getAspect(adminCtx, "nonexistent");

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("BadRequestError");
			}
		});
	});

	describe("listAspects", () => {
		it("should list all aspects", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Aspect A",
					filters: [],
					properties: [],
				}),
			);

			await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Aspect B",
					filters: [],
					properties: [],
				}),
			);

			const result = await service.listAspects(adminCtx);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				const aspects = result.value;
				expect(aspects.length).toBe(2);
				// Should be sorted by title
				expect(aspects[0].title).toBe("Aspect A");
				expect(aspects[1].title).toBe("Aspect B");
			}
		});

		it("should allow non-admin to list aspects", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Public Aspect",
					filters: [],
					properties: [],
				}),
			);

			const result = await service.listAspects(nonAdminCtx);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				expect(result.value.length).toBe(1);
			}
		});

		it("should return empty list when no aspects exist", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.listAspects(adminCtx);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				expect(result.value.length).toBe(0);
			}
		});
	});

	describe("updateAspect", () => {
		it("should update aspect successfully as admin", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Original Title",
					description: "Original description",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const updateResult = await service.updateAspect(
					adminCtx,
					createResult.value.uuid,
					{
						title: "Updated Title",
						description: "Updated description",
					},
				);

				expect(updateResult.isRight()).toBe(true);
				if (updateResult.isRight()) {
					expect(updateResult.value.title).toBe("Updated Title");
					expect(updateResult.value.description).toBe("Updated description");
					expect(updateResult.value.uuid).toBe(createResult.value.uuid);
				}
			}
		});

		it("should update aspect properties", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Test Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const newProperties: AspectProperty[] = [
					{
						name: "new-field",
						title: "New Field",
						type: "string",
					},
				];

				const updateResult = await service.updateAspect(
					adminCtx,
					createResult.value.uuid,
					{
						properties: newProperties,
					},
				);

				expect(updateResult.isRight()).toBe(true);
				if (updateResult.isRight()) {
					expect(updateResult.value.properties.length).toBe(1);
					expect(updateResult.value.properties[0].name).toBe("new-field");
				}
			}
		});

		it("should reject update as non-admin", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Test Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const result = await service.updateAspect(
					nonAdminCtx,
					createResult.value.uuid,
					{ title: "Hacked" },
				);

				expect(result.isLeft()).toBe(true);
				if (result.isLeft()) {
					expect(result.value.errorCode).toBe("ForbiddenError");
				}
			}
		});

		it("should return error when updating non-existent aspect", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.updateAspect(adminCtx, "nonexistent", {
				title: "Updated",
			});

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("BadRequestError");
			}
		});
	});

	describe("deleteAspect", () => {
		it("should delete aspect successfully as admin", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Temporary Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const deleteResult = await service.deleteAspect(adminCtx, createResult.value.uuid);

				expect(deleteResult.isRight()).toBe(true);

				// Verify it's deleted
				const getResult = await service.getAspect(adminCtx, createResult.value.uuid);
				expect(getResult.isLeft()).toBe(true);
			}
		});

		it("should reject delete as non-admin", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const createResult = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Test Aspect",
					filters: [],
					properties: [],
				}),
			);

			expect(createResult.isRight()).toBe(true);
			if (createResult.isRight()) {
				const result = await service.deleteAspect(nonAdminCtx, createResult.value.uuid);

				expect(result.isLeft()).toBe(true);
				if (result.isLeft()) {
					expect(result.value.errorCode).toBe("ForbiddenError");
				}
			}
		});

		it("should return error when deleting non-existent aspect", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.deleteAspect(adminCtx, "nonexistent");

			expect(result.isLeft()).toBe(true);
			if (result.isLeft()) {
				expect(result.value.errorCode).toBe("BadRequestError");
			}
		});
	});

	describe("complex properties", () => {
		it("should handle properties with all fields", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const properties: AspectProperty[] = [
				{
					name: "email-field",
					title: "Email",
					type: "string",
					required: true,
					validationRegex: "^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$",
				},
				{
					name: "status-field",
					title: "Status",
					type: "string",
					validationList: ["draft", "published", "archived"],
					defaultValue: "draft",
				},
				{
					name: "tags-field",
					title: "Tags",
					type: "array",
					arrayType: "string",
				},
			];

			const filters: NodeFilter[] = [["mimetype", "==", "application/json"]];

			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Complex Aspect",
					filters,
					properties,
				}),
			);

			expect(result.isRight()).toBe(true);
			if (result.isRight()) {
				const aspect = result.value;
				expect(aspect.properties.length).toBe(3);
				expect(aspect.properties[0].validationRegex).toBeDefined();
				expect(aspect.properties[1].validationList).toEqual(["draft", "published", "archived"]);
				expect(aspect.properties[2].arrayType).toBe("string");
			}
		});

		it("should handle numeric validationList values for number properties", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const result = await service.createAspect(
				adminCtx,
				createAspectInput({
					title: "Credit Limit Aspect",
					properties: [
						{
							name: "credit-limit",
							title: "Credit Limit",
							type: "number",
							validationList: [0, 1250000, 2500000],
						},
					],
				}),
			);

			expect(result.isRight(), result.isLeft() ? result.value.message : undefined).toBe(true);
			if (result.isRight()) {
				expect(result.value.properties[0].validationList).toEqual([0, 1250000, 2500000]);
			}
		});
	});

	describe("property validation at upload", () => {
		const property = (overrides: Partial<AspectProperty>): AspectProperty => ({
			name: "field",
			title: "Field",
			type: "string",
			...overrides,
		});

		const create = (properties: AspectProperty[]) =>
			new AspectsService(new InMemoryConfigurationRepository()).createAspect(
				adminCtx,
				createAspectInput({ properties }),
			);

		it("rejects a validationRegex that is not a valid JavaScript regular expression", async () => {
			const result = await create([property({ validationRegex: "[unclosed" })]);

			expect(result.isLeft()).toBe(true);
			expect(errorMessage(result.value)).toContain("properties.0.validationRegex");
			expect(errorMessage(result.value)).toContain("property 'field'");
		});

		it("rejects an invalid validationRegex on update and keeps the stored aspect", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);
			const created = await service.createAspect(
				adminCtx,
				createAspectInput({ properties: [property({ validationRegex: "^a" })] }),
			);
			if (created.isLeft()) throw created.value;

			const updated = await service.updateAspect(adminCtx, created.value.uuid, {
				properties: [property({ validationRegex: "(" })],
			});

			expect(updated.isLeft()).toBe(true);
			expect((await service.getAspect(adminCtx, created.value.uuid)).right.properties[0])
				.toMatchObject({ validationRegex: "^a" });
		});

		it("rejects a defaultValue that does not satisfy the property rules", async () => {
			for (
				const invalid of [
					property({ type: "number", defaultValue: "abc" }),
					property({ type: "number", defaultValue: "" }),
					property({ type: "boolean", defaultValue: 1 }),
					property({ type: "date", defaultValue: "yesterday" }),
					property({ type: "uuid", defaultValue: "not a uuid!" }),
					property({ type: "array", arrayType: "string", defaultValue: "a" }),
					property({ type: "object", defaultValue: "a" }),
					property({ validationList: ["a", "b"], defaultValue: "c" }),
					property({ type: "number", validationList: [1, 2], defaultValue: 3 }),
					property({ validationRegex: "^[0-9]+$", defaultValue: "abc" }),
				]
			) {
				const result = await create([invalid]);
				expect(result.isLeft(), JSON.stringify(invalid)).toBe(true);
				expect(errorMessage(result.value)).toContain("properties.0.defaultValue");
			}
		});

		it("accepts a defaultValue that satisfies the property rules", async () => {
			for (
				const valid of [
					property({ type: "number", defaultValue: 0 }),
					property({ type: "boolean", defaultValue: false }),
					property({ type: "date", defaultValue: "2026-01-31" }),
					property({ validationList: ["a", "b"], defaultValue: "b" }),
					property({ validationRegex: "^[0-9]+$", defaultValue: "42" }),
					property({ defaultValue: "" }),
				]
			) {
				const result = await create([valid]);
				expect(result.isRight(), errorMessage(result.value)).toBe(true);
			}
		});

		it("stores only the declared aspect and property fields", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);
			const input = {
				...createAspectInput({
					description: "Kept",
					properties: [{
						...property({ searchable: true, required: true, defaultValue: "x" }),
						unknownPropertyKey: "dropped",
					} as AspectProperty],
				}),
				unknownAspectKey: "dropped",
			};

			const created = await service.createAspect(adminCtx, input);
			if (created.isLeft()) throw created.value;
			const stored = (await repo.get("aspects", created.value.uuid)).right;

			expect(created.value).not.toHaveProperty("unknownAspectKey");
			expect(stored).not.toHaveProperty("unknownAspectKey");
			expect(stored.description).toBe("Kept");
			expect(stored.properties[0]).toEqual({
				name: "field",
				title: "Field",
				type: "string",
				searchable: true,
				required: true,
				defaultValue: "x",
			});

			const updated = await service.updateAspect(adminCtx, created.value.uuid, {
				title: "Updated title",
				unknownAspectKey: "dropped",
			} as Partial<CreateAspectData>);
			if (updated.isLeft()) throw updated.value;
			expect((await repo.get("aspects", created.value.uuid)).right)
				.not.toHaveProperty("unknownAspectKey");
		});

		it("rejects two properties with the same name", async () => {
			const result = await create([
				property({ title: "First" }),
				property({ title: "Second" }),
			]);

			expect(result.isLeft()).toBe(true);
			expect(errorMessage(result.value)).toContain("field");
		});
	});

	describe("vocabulary and upload warnings", () => {
		it("saves and retrieves all vocabulary fields on aspect and properties", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const created = await service.createAspect(adminCtx, {
				uuid: "invoice",
				title: "Factura",
				description:
					"Documento fiscal emitido pelo vendedor para titular uma venda e exigir o seu pagamento.",
				labels: { en: " Invoice " },
				aliases: ["FT", " fatura ", "fatura comercial"],
				scopeNote: " Não inclui facturas pró-forma nem notas de crédito. ",
				filters: [],
				properties: [
					{
						name: "date",
						title: "Data de emissão",
						description: " Data impressa no documento. ",
						labels: { en: " Issue date " },
						aliases: [" data da factura "],
						type: "date",
					},
				],
			});

			expect(created.isRight(), errorMessage(created.value)).toBe(true);
			if (created.isLeft()) return;

			expect(created.value.warnings).toBeUndefined();
			expect(created.value.labels).toEqual({ en: "Invoice" });
			expect(created.value.aliases).toEqual(["FT", "fatura", "fatura comercial"]);
			expect(created.value.scopeNote).toBe(
				"Não inclui facturas pró-forma nem notas de crédito.",
			);
			expect(created.value.properties[0].description).toBe("Data impressa no documento.");
			expect(created.value.properties[0].labels).toEqual({ en: "Issue date" });
			expect(created.value.properties[0].aliases).toEqual(["data da factura"]);

			const fetched = await service.getAspect(adminCtx, "invoice");
			expect(fetched.isRight()).toBe(true);
			if (fetched.isRight()) {
				expect(fetched.value.labels).toEqual({ en: "Invoice" });
				expect(fetched.value.aliases).toEqual(["FT", "fatura", "fatura comercial"]);
				expect(fetched.value.scopeNote).toBe(
					"Não inclui facturas pró-forma nem notas de crédito.",
				);
				expect(fetched.value.properties[0].description).toBe("Data impressa no documento.");
				expect(fetched.value.properties[0].labels).toEqual({ en: "Issue date" });
				expect(fetched.value.properties[0].aliases).toEqual(["data da factura"]);
			}
		});

		it("returns and logs a warning when aspect description is missing without persisting warnings", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);
			const logged: unknown[][] = [];
			const originalWarn = console.warn;
			console.warn = (...args: unknown[]) => {
				logged.push(args);
			};

			try {
				const created = await service.createAspect(adminCtx, {
					uuid: "invoice",
					title: "Factura",
					filters: [],
					properties: [],
				});

				expect(created.isRight()).toBe(true);
				if (created.isLeft()) return;

				expect(created.value.warnings).toEqual([
					"Aspect 'invoice' has no description; the RAG agent works better with one",
				]);
				expect(
					logged.some((args) =>
						args.some((arg) =>
							typeof arg === "string" &&
							arg.includes(
								"Aspect 'invoice' has no description; the RAG agent works better with one",
							)
						)
					),
				).toBe(true);

				const stored = await repo.get("aspects", "invoice");
				expect(stored.isRight()).toBe(true);
				if (stored.isRight()) {
					expect(stored.value).not.toHaveProperty("warnings");
				}

				const fetched = await service.getAspect(adminCtx, "invoice");
				expect(fetched.isRight()).toBe(true);
				if (fetched.isRight()) {
					expect(fetched.value).not.toHaveProperty("warnings");
				}
			} finally {
				console.warn = originalWarn;
			}
		});

		it("omits warnings when aspect description is provided", async () => {
			const repo = new InMemoryConfigurationRepository();
			const service = new AspectsService(repo);

			const created = await service.createAspect(adminCtx, {
				uuid: "invoice",
				title: "Factura",
				description: "Documento fiscal.",
				filters: [],
				properties: [],
			});

			expect(created.isRight()).toBe(true);
			if (created.isRight()) {
				expect(created.value).not.toHaveProperty("warnings");
			}
		});

		it("rejects invalid vocabulary fields with descriptive messages", async () => {
			const service = new AspectsService(new InMemoryConfigurationRepository());

			const dupAlias = await service.createAspect(
				adminCtx,
				createAspectInput({ aliases: ["FT", " ft "] }),
			);
			expect(dupAlias.isLeft()).toBe(true);
			expect(errorMessage(dupAlias.value)).toContain("aliases: duplicate alias 'ft'");

			const badLabel = await service.createAspect(
				adminCtx,
				createAspectInput({ labels: { "português": "Factura" } }),
			);
			expect(badLabel.isLeft()).toBe(true);
			expect(errorMessage(badLabel.value)).toContain(
				"labels: 'português' is not a BCP 47 language tag",
			);

			const emptyLabel = await service.createAspect(
				adminCtx,
				createAspectInput({ labels: { en: "  " } }),
			);
			expect(emptyLabel.isLeft()).toBe(true);

			const emptyScopeNote = await service.createAspect(
				adminCtx,
				createAspectInput({ scopeNote: "" }),
			);
			expect(emptyScopeNote.isLeft()).toBe(true);

			const emptyPropDesc = await service.createAspect(
				adminCtx,
				createAspectInput({
					properties: [{ name: "date", title: "Data", type: "date", description: "" }],
				}),
			);
			expect(emptyPropDesc.isLeft()).toBe(true);
		});

		it("rejects reserved --name-- aspect uuids in createAspect and validateDraft (M3-21)", async () => {
			const service = new AspectsService(new InMemoryConfigurationRepository());

			const created = await service.createAspect(
				adminCtx,
				createAspectInput({ uuid: "--foo--", title: "Reserved Foo" }),
			);
			expect(created.isLeft()).toBe(true);
			expect(errorMessage(created.value)).toContain("reserved for builtin aspects");

			const draft = await service.validateDraft(adminCtx, [
				{
					uuid: "--foo--",
					title: "Reserved Foo",
					description: "Should be rejected",
					properties: [],
				},
			]);
			expect(draft.isRight()).toBe(true);
			if (draft.isRight()) {
				expect(draft.value.valid).toBe(false);
				expect(draft.value.results[0].errors[0]).toContain("reserved for builtin aspects");
			}
		});
	});
});

function errorMessage(value: unknown): string | undefined {
	return value instanceof Error ? value.message : undefined;
}
