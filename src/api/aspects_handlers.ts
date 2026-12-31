import type { AntboxTenant } from "api/antbox_tenant.ts";
import {
	type CreateAspectData,
	extractCreateAspectData,
} from "application/aspects/aspects_service.ts";
import { defaultMiddlewareChain } from "api/default_middleware_chain.ts";
import { getAuthenticationContext } from "api/get_authentication_context.ts";
import { getParams } from "api/get_params.ts";
import { getTenant } from "api/get_tenant.ts";
import { type HttpHandler } from "api/handler.ts";
import { getUploadFile, resolveUploadUuid } from "api/upload_utils.ts";
import { processError } from "api/process_error.ts";
import { processServiceResult } from "api/process_service_result.ts";
import { type AntboxError, BadRequestError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { fileMimetype } from "shared/mimetype.ts";
import { fileResponse } from "shared/file_response.ts";
import { readFormData } from "shared/multipart.ts";
import { z } from "zod";

const RefileBodySchema = z.object({
	dryRun: z.boolean().optional().default(true),
});

const ExportFormatSchema = z.enum(["owl", "shacl"]);

const ExportDraftBodySchema = z.object({
	format: ExportFormatSchema,
	aspects: z.array(z.unknown()).min(1).max(200),
	baseIri: z.string().min(1).optional(),
});

export function listHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		(req: Request): Promise<Response> => {
			const service = getTenant(req, tenants).aspectsService;
			return service.listAspects(getAuthenticationContext(req))
				.then(processServiceResult)
				.catch(processError);
		},
	);
}

export function getHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		(req: Request): Promise<Response> => {
			const service = getTenant(req, tenants).aspectsService;
			const params = getParams(req);
			if (!params.uuid) {
				return Promise.resolve(
					new Response("{ uuid } not given", { status: 400 }),
				);
			}

			return service.getAspect(getAuthenticationContext(req), params.uuid)
				.then(processServiceResult)
				.catch(processError);
		},
	);
}

export function deleteHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		(req: Request): Promise<Response> => {
			const service = getTenant(req, tenants).aspectsService;
			const params = getParams(req);
			if (!params.uuid) {
				return Promise.resolve(
					new Response("{ uuid } not given", { status: 400 }),
				);
			}

			return service
				.deleteAspect(getAuthenticationContext(req), params.uuid)
				.then(processServiceResult)
				.catch(processError);
		},
	);
}

export function exportHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		async (req: Request): Promise<Response> => {
			const service = getTenant(req, tenants).aspectsService;
			const params = getParams(req);
			if (!params.uuid) {
				return Promise.resolve(
					new Response("{ uuid } not given", { status: 400 }),
				);
			}

			const fileOrErr = await service.exportAspect(getAuthenticationContext(req), params.uuid);

			if (fileOrErr.isLeft()) {
				return processError(fileOrErr.value);
			}

			return await fileResponse(fileOrErr.value, {
				"Content-Type": fileMimetype(fileOrErr.value),
				"Content-Disposition": `attachment; filename="${fileOrErr.value.name}"`,
			});
		},
	);
}

const MAX_BATCH_ASPECTS = 200;

export type ParsedAspectUploadPayload =
	| { readonly kind: "single"; readonly data: CreateAspectData }
	| { readonly kind: "batch"; readonly drafts: readonly unknown[] };

export async function parseAspectUploadPayload(
	req: Request,
): Promise<Either<AntboxError, ParsedAspectUploadPayload>> {
	let formData: FormData;

	try {
		formData = await readFormData(req);
	} catch {
		return left(new BadRequestError("Invalid multipart/form-data body"));
	}

	const fileOrErr = getUploadFile(formData);
	if (fileOrErr.isLeft()) {
		return left(fileOrErr.value);
	}

	try {
		const rawPayload = JSON.parse(await fileOrErr.value.text()) as unknown;
		if (Array.isArray(rawPayload)) {
			if (rawPayload.length === 0 || rawPayload.length > MAX_BATCH_ASPECTS) {
				return left(
					new BadRequestError(
						`Aspect array must contain between 1 and ${MAX_BATCH_ASPECTS} aspects`,
					),
				);
			}
			return right({ kind: "batch", drafts: rawPayload });
		}

		if (!rawPayload || typeof rawPayload !== "object") {
			return left(
				new BadRequestError("Aspect file must contain a JSON object or an array of aspects"),
			);
		}

		const record = rawPayload as Record<string, unknown>;
		if (record.uuid !== undefined && typeof record.uuid !== "string") {
			return left(new BadRequestError("uuid must be a string"));
		}

		const uuidOrErr = resolveUploadUuid(
			record.uuid,
			fileOrErr.value.name,
			"-",
			"aspect",
		);
		if (uuidOrErr.isLeft()) {
			return left(uuidOrErr.value);
		}

		return right({
			kind: "single",
			data: extractCreateAspectData(record, uuidOrErr.value),
		});
	} catch (error) {
		return left(new BadRequestError(`Failed to parse aspect: ${(error as Error).message}`));
	}
}

export async function parseAspectUpload(
	req: Request,
): Promise<Either<AntboxError, CreateAspectData>> {
	const parsedOrErr = await parseAspectUploadPayload(req);
	if (parsedOrErr.isLeft()) {
		return left(parsedOrErr.value);
	}
	if (parsedOrErr.value.kind !== "single") {
		return left(new BadRequestError("Aspect file must contain a JSON object"));
	}
	return right(parsedOrErr.value.data);
}

export function createOrReplaceHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		async (req: Request): Promise<Response> => {
			const service = getTenant(req, tenants).aspectsService;
			const authCtx = getAuthenticationContext(req);
			const payloadOrErr = await parseAspectUploadPayload(req);
			if (payloadOrErr.isLeft()) {
				return processError(payloadOrErr.value);
			}

			if (payloadOrErr.value.kind === "single") {
				return service
					.createAspect(authCtx, payloadOrErr.value.data)
					.then(processServiceResult)
					.catch(processError);
			}

			const uploadOrErr = await service.uploadDraft(authCtx, payloadOrErr.value.drafts);
			if (uploadOrErr.isLeft()) {
				return processError(uploadOrErr.value);
			}

			const outcome = uploadOrErr.value;
			if (!outcome.ok) {
				if (outcome.kind === "validation") {
					return new Response(
						JSON.stringify({
							errorCode: "ValidationError",
							message: "Aspect draft validation failed; no aspects were saved",
							results: outcome.results,
						}),
						{
							status: 400,
							headers: { "Content-Type": "application/json" },
						},
					);
				}

				return new Response(
					JSON.stringify({
						errorCode: "PartialUploadError",
						message:
							`Failed to save aspect '${outcome.failed.uuid}': ${outcome.failed.error}`,
						saved: outcome.saved,
						failed: outcome.failed,
						warnings: outcome.warnings,
					}),
					{
						status: 500,
						headers: { "Content-Type": "application/json" },
					},
				);
			}

			return new Response(
				JSON.stringify({
					saved: outcome.saved,
					warnings: outcome.warnings,
				}),
				{
					status: 200,
					headers: { "Content-Type": "application/json" },
				},
			);
		},
	);
}

export function refileHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		async (req: Request): Promise<Response> => {
			const params = getParams(req);
			if (!params.uuid) {
				return new Response("{ uuid } not given", { status: 400 });
			}

			let rawBody: unknown = {};
			const text = (await req.text()).trim();
			if (text.length > 0) {
				try {
					rawBody = JSON.parse(text);
				} catch {
					return processError(new BadRequestError("Invalid JSON body"));
				}
			}

			const parsed = RefileBodySchema.safeParse(rawBody);
			if (!parsed.success) {
				return processError(new BadRequestError("dryRun must be a boolean"));
			}

			const service = getTenant(req, tenants).nodeService;
			return service
				.refileAspect(getAuthenticationContext(req), params.uuid, parsed.data.dryRun)
				.then(processServiceResult)
				.catch(processError);
		},
	);
}

export function exportOntologyHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		async (req: Request): Promise<Response> => {
			const url = new URL(req.url);
			const formatParam = url.searchParams.get("format");
			const formatParsed = ExportFormatSchema.safeParse(formatParam);
			if (!formatParsed.success) {
				return processError(
					new BadRequestError("Query parameter 'format' must be 'owl' or 'shacl'"),
				);
			}

			const baseIriParam = url.searchParams.get("baseIri") ?? undefined;
			const service = getTenant(req, tenants).aspectsService;
			const turtleOrErr = await service.exportOntology(
				getAuthenticationContext(req),
				formatParsed.data,
				baseIriParam !== undefined ? { baseIri: baseIriParam } : {},
			);

			if (turtleOrErr.isLeft()) {
				return processError(turtleOrErr.value);
			}

			return new Response(turtleOrErr.value, {
				status: 200,
				headers: {
					"Content-Type": "text/turtle; charset=utf-8",
				},
			});
		},
	);
}

export function exportDraftOntologyHandler(tenants: AntboxTenant[]): HttpHandler {
	return defaultMiddlewareChain(
		tenants,
		async (req: Request): Promise<Response> => {
			let rawBody: unknown;
			try {
				rawBody = await req.json();
			} catch {
				return processError(new BadRequestError("Invalid JSON body"));
			}

			const parsed = ExportDraftBodySchema.safeParse(rawBody);
			if (!parsed.success) {
				return processError(
					new BadRequestError(
						"Body must contain format ('owl' or 'shacl') and non-empty aspects array",
					),
				);
			}

			const service = getTenant(req, tenants).aspectsService;
			const turtleOrErr = await service.exportOntology(
				getAuthenticationContext(req),
				parsed.data.format,
				{
					drafts: parsed.data.aspects,
					...(parsed.data.baseIri !== undefined ? { baseIri: parsed.data.baseIri } : {}),
				},
			);

			if (turtleOrErr.isLeft()) {
				return processError(turtleOrErr.value);
			}

			return new Response(turtleOrErr.value, {
				status: 200,
				headers: {
					"Content-Type": "text/turtle; charset=utf-8",
				},
			});
		},
	);
}
