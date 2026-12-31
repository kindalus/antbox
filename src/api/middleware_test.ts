import { describe, it } from "bdd";
import { expect } from "expect";
import process from "node:process";
import { tryCanonicalizeOrigin } from "./cors.ts";
import { corsMiddleware, createCorsMiddleware, logMiddleware } from "./middleware.ts";

function varyTokens(response: Response): string[] {
	return (response.headers.get("Vary") ?? "")
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter(Boolean);
}

describe("tryCanonicalizeOrigin", () => {
	it("canonicalizes valid http(s) origins and rejects paths, userinfo, null, and wildcards", () => {
		expect(tryCanonicalizeOrigin("https://PORTAL.Example.COM:443")).toBe(
			"https://portal.example.com",
		);
		expect(tryCanonicalizeOrigin("http://LOCALHOST:80")).toBe("http://localhost");
		expect(tryCanonicalizeOrigin("https://portal.example.com:8443")).toBe(
			"https://portal.example.com:8443",
		);
		expect(tryCanonicalizeOrigin("http://[::1]:7180")).toBe("http://[::1]:7180");

		for (
			const invalid of [
				"",
				"null",
				"*",
				"https://portal.example.com/",
				"https://portal.example.com/api",
				"https://portal.example.com?x=1",
				"https://portal.example.com#hash",
				"https://user:pass@portal.example.com",
				"https://@portal.example.com",
				"ftp://portal.example.com",
				"javascript:alert(1)",
				"https://portal.example.com\\evil",
				" https://portal.example.com",
			]
		) {
			expect(tryCanonicalizeOrigin(invalid)).toBeUndefined();
		}
	});
});

describe("corsMiddleware", () => {
	it("uses wildcard without credentials by default (empty allowlist) for preflight and actual requests", async () => {
		let calls = 0;
		const handler = corsMiddleware(() => {
			calls++;
			return Promise.resolve(new Response("updated"));
		});
		const headers = {
			Origin: "https://client.example",
			"Access-Control-Request-Method": "PATCH",
		};
		const preflight = await handler(
			new Request("http://localhost/v2/nodes/node-001", {
				method: "OPTIONS",
				headers,
			}),
		);
		expect(preflight.status).toBe(204);
		expect(calls).toBe(0);
		expect(preflight.headers.get("Access-Control-Allow-Methods")?.split(/,\s*/)).toContain(
			"PATCH",
		);
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(preflight.headers.get("Vary")).toBeNull();

		const response = await handler(
			new Request("http://localhost/v2/nodes/node-001", {
				method: "PATCH",
				headers,
			}),
		);
		expect(calls).toBe(1);
		expect(await response.text()).toBe("updated");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(response.headers.get("Access-Control-Allow-Methods")?.split(/,\s*/)).toContain(
			"PATCH",
		);
	});

	it("grants credentialed CORS only to canonicalized allowed origins and sets Vary: Origin", async () => {
		const middleware = createCorsMiddleware(["HTTPS://VSCO.Lightray.Cloud:443"]);
		const okHandler = middleware(() =>
			Promise.resolve(new Response("ok", { status: 200, headers: { Vary: "X-Tenant" } }))
		);
		const unauthHandler = middleware(() =>
			Promise.resolve(new Response("unauthorized", { status: 401 }))
		);

		for (
			const allowedOrigin of [
				"https://vsco.lightray.cloud",
				"HTTPS://VSCO.LIGHTRAY.CLOUD:443",
			]
		) {
			const preflight = await okHandler(
				new Request("http://localhost/v2/nodes", {
					method: "OPTIONS",
					headers: {
						Origin: allowedOrigin,
						"Access-Control-Request-Method": "GET",
					},
				}),
			);
			expect(preflight.status).toBe(204);
			expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(allowedOrigin);
			expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe("true");
			expect(varyTokens(preflight)).toContain("origin");

			for (const [handler, status] of [[okHandler, 200], [unauthHandler, 401]] as const) {
				const res = await handler(
					new Request("http://localhost/v2/nodes", {
						method: "GET",
						headers: { Origin: allowedOrigin },
					}),
				);
				expect(res.status).toBe(status);
				expect(res.headers.get("Access-Control-Allow-Origin")).toBe(allowedOrigin);
				expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
				expect(varyTokens(res)).toContain("origin");
				if (status === 200) {
					expect(varyTokens(res)).toContain("x-tenant");
				}
			}
		}

		for (
			const rejectedOrigin of [
				"null",
				"https://vsco.lightray.cloud.evil.com",
				"https://evil-vsco.lightray.cloud",
				"http://vsco.lightray.cloud",
				"https://vsco.lightray.cloud:8443",
				"https://other.example",
			]
		) {
			const preflight = await okHandler(
				new Request("http://localhost/v2/nodes", {
					method: "OPTIONS",
					headers: { Origin: rejectedOrigin },
				}),
			);
			expect(preflight.status).toBe(204);
			expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();
			expect(varyTokens(preflight)).toContain("origin");

			for (const [handler, status] of [[okHandler, 200], [unauthHandler, 401]] as const) {
				const res = await handler(
					new Request("http://localhost/v2/nodes", {
						method: "GET",
						headers: { Origin: rejectedOrigin },
					}),
				);
				expect(res.status).toBe(status);
				expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
				expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
				expect(varyTokens(res)).toContain("origin");
			}
		}

		// Absent Origin still returns wildcard without credentials and keeps Vary: Origin
		const noOrigin = await okHandler(new Request("http://localhost/v2/nodes"));
		expect(noOrigin.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(noOrigin.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(varyTokens(noOrigin)).toContain("origin");
	});
});

describe("logMiddleware", () => {
	it("logs request paths without query strings", async () => {
		const originalLevel = process.env.ANTBOX_LOG_LEVEL;
		const originalDebug = console.debug;
		const lines: string[] = [];
		process.env.ANTBOX_LOG_LEVEL = "debug";
		console.debug = (...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		};

		try {
			const handler = logMiddleware(() => Promise.resolve(new Response(null, { status: 200 })));
			await handler(new Request("http://localhost/v2/nodes?api_key=secret&x-tenant=demo"));
		} finally {
			if (originalLevel === undefined) {
				delete process.env.ANTBOX_LOG_LEVEL;
			} else {
				process.env.ANTBOX_LOG_LEVEL = originalLevel;
			}
			console.debug = originalDebug;
		}

		const output = lines.join("\n");
		expect(output.includes("/v2/nodes")).toBe(true);
		expect(output.includes("api_key")).toBe(false);
		expect(output.includes("secret")).toBe(false);
	});
});
