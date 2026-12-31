import { Hono } from "hono";
import { mcpHttpHandler } from "adapters/mcp/mcp_http_handler.ts";
import type { AntboxTenant } from "api/antbox_tenant.ts";
import type { McpHttpOptions } from "api/http_server_configuration.ts";
import { adapt } from "./adapt.ts";

/**
 * Builds the MCP router for the Hono HTTP adapter.
 */
export default function (tenants: AntboxTenant[], options?: McpHttpOptions): Hono {
	const router = new Hono().basePath("/mcp");

	router.post("/", adapt(mcpHttpHandler(tenants, options)));

	// Standalone fallback: when mounted in server.ts, app.notFound handles 405/Allow using app.routes.
	router.notFound((ctx) => {
		const path = ctx.req.path.replace(/\/+$/, "").toLowerCase();
		if (path === "/mcp" && ctx.req.method !== "POST") {
			if (ctx.req.method === "OPTIONS") {
				return new Response(null, { status: 200, headers: { Allow: "POST" } });
			}
			return new Response(null, { status: 405, headers: { Allow: "POST" } });
		}
		return new Response(null, { status: 404 });
	});

	return router;
}
