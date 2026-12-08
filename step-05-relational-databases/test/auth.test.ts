import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { signUpAndConnect } from "./auth";
import { mcpRequest, SLOW, useToken } from "./mcp";

describe("/mcp requires a token", () => {
  afterEach(() => useToken(undefined));

  it("answers 401 with discovery info when there is no token", async () => {
    useToken(undefined);
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/list", {}));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');

    // The document it points to names our auth server, which publishes its own metadata.
    const metadata = (await (
      await exports.default.fetch("http://localhost/.well-known/oauth-protected-resource/mcp")
    ).json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe("http://localhost/mcp");
    const issuer = metadata.authorization_servers[0];
    expect(issuer).toBe("http://localhost/api/auth");
    const asMetadata = (await (
      await exports.default.fetch("http://localhost/.well-known/oauth-authorization-server/api/auth")
    ).json()) as Record<string, unknown>;
    expect(asMetadata.issuer).toBe(issuer);
    expect(asMetadata.client_id_metadata_document_supported).toBe(true);
  }, SLOW);

  it("rejects a token that is not one of ours", async () => {
    useToken("not-a-real-token");
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/list", {}));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  }, SLOW);

  it("accepts a token from the sign-in flow, carrying the user and their company", async () => {
    const user = await signUpAndConnect("Ayesha");
    useToken(user.token);
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/list", {}));
    expect(response.status).toBe(200);

    // The token names the company chosen at connect time; the user owns it.
    const claims = JSON.parse(atob(user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.sub).toBe(user.userId);
    expect(claims.aud).toContain("http://localhost/mcp");
    const member = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
      .bind(user.userId, claims.org_id)
      .first<{ role: string }>();
    expect(member?.role).toBe("owner");
  }, SLOW);

  it("refuses the next call once the user is removed from the company", async () => {
    const user = await signUpAndConnect("Bilal");
    useToken(user.token);
    const before = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/list", {}));
    expect(before.status).toBe(200);

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(user.userId).run();

    const after = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/list", {}));
    expect(after.status).toBe(403);
  }, SLOW);
});
