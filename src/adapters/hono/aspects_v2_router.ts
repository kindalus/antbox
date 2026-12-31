import { Hono } from "hono";
import type { AntboxTenant } from "api/antbox_tenant.ts";
import {
	createOrReplaceHandler,
	deleteHandler,
	exportDraftOntologyHandler,
	exportHandler,
	exportOntologyHandler,
	getHandler,
	listHandler,
	refileHandler,
} from "api/aspects_handlers.ts";
import { adapt } from "./adapt.ts";

/**
 * Builds the aspects router for the Hono HTTP adapter.
 *
 * @remarks
 * External setup:
 * - Pass the configured tenant list (e.g., from `setupTenants`).
 * - The process needs permission to bind the HTTP port.
 *
 * @example
 * const router = aspectsRouter(tenants);
 * app.route("/", router);
 */
export default function (tenants: AntboxTenant[]) {
	const aspectsRouter = new Hono().basePath("/aspects");

	aspectsRouter.get("/", adapt(listHandler(tenants)));
	aspectsRouter.get("/-/export", adapt(exportOntologyHandler(tenants)));
	aspectsRouter.post("/-/export", adapt(exportDraftOntologyHandler(tenants)));
	aspectsRouter.post("/-/upload", adapt(createOrReplaceHandler(tenants)));
	aspectsRouter.get("/:uuid", adapt(getHandler(tenants)));
	aspectsRouter.delete("/:uuid", adapt(deleteHandler(tenants)));
	aspectsRouter.get("/:uuid/-/export", adapt(exportHandler(tenants)));
	aspectsRouter.post("/:uuid/-/refile", adapt(refileHandler(tenants)));

	return aspectsRouter;
}
