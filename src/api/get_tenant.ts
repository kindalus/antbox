import type { AuthenticationContext } from "application/security/authentication_context.ts";
import { type AntboxTenant } from "./antbox_tenant.ts";
import { getQuery } from "./get_query.ts";

const requestTenants = new WeakMap<Request, AntboxTenant>();

export function bindRequestTenant(req: Request, tenant: AntboxTenant): void {
	requestTenants.set(req, tenant);
}

export function getTenantByHeaders(req: Request, tenants: AntboxTenant[]) {
	const tenant = req.headers.get("X-Tenant") ?? tenants[0].name;
	return tenants.find((t) => t.name === tenant);
}

export function getTenantBySearchParams(req: Request, tenants: AntboxTenant[]) {
	const params = getQuery(req);
	const tenant = params["x-tenant"];

	if (!tenant || tenant.length === 0) {
		return undefined;
	}

	return tenants.find((t) => t.name === tenant);
}

export function resolveTenantByName<T extends { readonly name: string }>(
	requested: string | undefined,
	tenants: readonly T[],
): T | undefined {
	if (!requested) return tenants[0];

	const namedTenant = tenants.find((tenant) => tenant.name === requested);
	if (namedTenant) return namedTenant;

	return requested === "default" ? tenants[0] : undefined;
}

export function resolveTenant(req: Request, tenants: AntboxTenant[]): AntboxTenant | undefined {
	const params = getQuery(req);
	const paramTenant = params["x-tenant"];
	const headerTenant = req.headers.get("X-Tenant") ?? undefined;

	const requested = paramTenant?.length ? paramTenant : headerTenant;

	return resolveTenantByName(requested, tenants);
}

export function getTenant(req: Request, tenants: AntboxTenant[]) {
	return requestTenants.get(req) ?? resolveTenant(req, tenants) ?? tenants[0];
}

export function getTenantByAuthContext(ctx: AuthenticationContext, tenants: AntboxTenant[]) {
	const tenant = tenants.find((t) => t.name === ctx.tenant) ?? tenants[0];

	return tenant;
}
