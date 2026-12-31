import { Hono } from "hono";
import type { AntboxTenant } from "api/antbox_tenant.ts";
import { resolveTenantByName } from "api/get_tenant.ts";
import { adapt } from "./adapt.ts";

function resolveRequestedTenantName(req: Request): string | undefined {
	const headerTenant = req.headers.get("x-tenant")?.trim();
	if (headerTenant) {
		return headerTenant;
	}

	try {
		const queryTenant = new URL(req.url).searchParams.get("x-tenant")?.trim();
		return queryTenant && queryTenant.length > 0 ? queryTenant : undefined;
	} catch {
		return undefined;
	}
}

function corsPreflightResponse(): Response {
	return new Response(null, {
		status: 204,
		headers: {
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET, HEAD",
			"Access-Control-Allow-Headers": "*",
			"Access-Control-Max-Age": "86400",
		},
	});
}

/**
 * Serves RFC 9728 OAuth Protected Resource Metadata for tenants with `[tenants.mcpOAuth]`
 * configured. Returns 404 when the tenant has no MCP OAuth configuration.
 */
export function oauthProtectedResourceHandler(
	tenants: AntboxTenant[],
): (req: Request) => Promise<Response> {
	return (req: Request): Promise<Response> => {
		const tenant = resolveTenantByName(resolveRequestedTenantName(req), tenants);
		if (!tenant?.mcpOAuth) {
			return Promise.resolve(
				new Response(null, {
					status: 404,
					headers: { "Vary": "X-Tenant" },
				}),
			);
		}

		return Promise.resolve(
			new Response(JSON.stringify(tenant.mcpOAuth.protectedResourceMetadata()), {
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "public, max-age=300",
					"Access-Control-Allow-Origin": "*",
					"Vary": "X-Tenant",
				},
			}),
		);
	};
}

/**
 * Builds the public `/.well-known/oauth-protected-resource` router for the Hono HTTP adapter.
 */
export default function (tenants: AntboxTenant[]): Hono {
	const router = new Hono();
	const handler = adapt(oauthProtectedResourceHandler(tenants));

	router.get("/.well-known/oauth-protected-resource", handler);
	router.get("/.well-known/oauth-protected-resource/mcp", handler);
	router.options("/.well-known/oauth-protected-resource", () => corsPreflightResponse());
	router.options("/.well-known/oauth-protected-resource/*", () => corsPreflightResponse());

	return router;
}
