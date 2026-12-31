import { type AntboxTenant } from "./antbox_tenant.ts";
import { authenticationMiddleware } from "./authentication_middleware.ts";
import { type HttpHandler } from "./handler.ts";
import { chain, createCorsMiddleware, logMiddleware } from "./middleware.ts";

/**
 * Builds the default middleware chain for HTTP API handlers.
 *
 * @remarks
 * External setup:
 * - Provide configured tenants (e.g., from `setupTenants`).
 *
 * @example
 * const handler = defaultMiddlewareChain(tenants, apiHandler);
 */
export function defaultMiddlewareChain(
	tenants: AntboxTenant[],
	h: HttpHandler,
): HttpHandler {
	return chain(
		h,
		createCorsMiddleware(() =>
			tenants.find((tenant) => tenant.corsAllowedOrigins !== undefined)?.corsAllowedOrigins
		),
		authenticationMiddleware(tenants),
		logMiddleware,
	);
}
