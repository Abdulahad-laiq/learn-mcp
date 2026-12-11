import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SLOW } from "./mcp";

// Checks added by the step 04 security review.

describe("CORS", () => {
  it("answers a /mcp preflight without a token, instead of a 401", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:6274",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-headers")).toMatch(/authorization/i);
  }, SLOW);

  it("lets a browser client read the 401 and its WWW-Authenticate header", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toMatch(/www-authenticate/i);
  }, SLOW);

  it("opens the discovery documents but never the cookie-based sign-in", async () => {
    const metadata = await exports.default.fetch("http://localhost/.well-known/oauth-protected-resource/mcp");
    expect(metadata.headers.get("access-control-allow-origin")).toBe("*");

    const signIn = await exports.default.fetch("http://localhost/api/auth/sign-in/email", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    expect(signIn.headers.get("access-control-allow-origin")).toBeNull();
  }, SLOW);
});

describe("consent page", () => {
  it("refuses a link without Better Auth's signature", async () => {
    const forged = new URLSearchParams({
      client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      redirect_uri: "https://evil.example/callback",
      scope: "openid",
      exp: String(Math.floor(Date.now() / 1000) + 600),
      sig: "not-a-real-signature",
    });
    const response = await exports.default.fetch(`http://localhost/consent?${forged}`);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("Allow access?");
  }, SLOW);

  it("cannot be framed by another site", async () => {
    const response = await exports.default.fetch("http://localhost/sign-in");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  }, SLOW);
});

describe("rate limiting", () => {
  it("slows down repeated password guesses", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await exports.default.fetch("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ email: "nobody@example.com", password: `wrong-password-${i}` }),
      });
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
  }, SLOW);
});
