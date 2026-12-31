import { Logger } from "shared/logger.ts";
import { applyRestCorsHeaders, buildAllowedOriginSet } from "./cors.ts";
import { type HttpHandler } from "./handler.ts";

export type HttpMiddleware = (next: HttpHandler) => HttpHandler;

export function chain(
	handler: HttpHandler,
	...middlewares: HttpMiddleware[]
): HttpHandler {
	return middlewares.reduceRight(
		(next, middleware) => middleware(next),
		handler,
	);
}

export type CorsAllowedOriginsSource =
	| readonly string[]
	| (() => readonly string[] | undefined);

export function createCorsMiddleware(
	allowedOrigins?: CorsAllowedOriginsSource,
): HttpMiddleware {
	const staticAllowed = Array.isArray(allowedOrigins)
		? buildAllowedOriginSet(allowedOrigins)
		: undefined;

	const resolveAllowed = (): ReadonlySet<string> => {
		if (staticAllowed) return staticAllowed;
		if (typeof allowedOrigins === "function") {
			return buildAllowedOriginSet(allowedOrigins());
		}
		return buildAllowedOriginSet();
	};

	return (next: HttpHandler) => async (req: Request) => {
		const origin = req.headers.get("origin");
		const allowed = resolveAllowed();

		// Handle preflight requests
		if (req.method === "OPTIONS") {
			const response = new Response(null, { status: 204 });
			applyRestCorsHeaders(response.headers, origin, allowed, true);
			return response;
		}

		// Process actual request
		const response = await next(req);
		applyRestCorsHeaders(response.headers, origin, allowed, false);
		return response;
	};
}

export const corsMiddleware: HttpMiddleware = createCorsMiddleware();

export const logMiddleware: HttpMiddleware = (next: HttpHandler) => async (req: Request) => {
	try {
		const start = Temporal.Now.instant();
		const res = await next(req);
		const path = new URL(req.url).pathname;
		Logger.debug(`${req.method} ${path} ${res.status} ${Temporal.Now.instant().since(start)}`);

		return res;
	} catch (error) {
		Logger.error(error);
		throw error;
	}
};
