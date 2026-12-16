import { describe, expect, it } from "vitest";
import {
  getTenant,
  isAdmin,
  strongestRole,
  tenantEnvelope,
  tenantKey,
  routeFromRow,
  SHARED_ROUTE,
  tenantObjectName,
  toAuthInfo,
  type TenantContext,
} from "../src/tenant";

// Unit tests for the tenant module's pure helpers. The request-level checks
// (removed members, demoted admins, company arguments) are in tenant.test.ts.

const acme: TenantContext = Object.freeze({
  orgId: "org_acme",
  userId: "user_ayesha",
  role: "member",
  tier: "shared",
  databaseBinding: null,
  clientId: "client_claude",
  requestId: "req_1",
});

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(acme, "settings")).toBe("org:org_acme:settings");
    expect(tenantKey(acme, "cache", "sales-summary", "2026-12")).toBe("org:org_acme:cache:sales-summary:2026-12");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(acme, "settings")).not.toBe(tenantKey({ orgId: "org_globex" }, "settings"));
  });

  it("refuses parts that could forge or blur a key", () => {
    // A part with ":" could pretend to be another company's prefix, or make
    // ["a:b"] and ["a", "b"] the same key.
    expect(() => tenantKey(acme, "x:org:org_globex")).toThrow(/without ":"/);
    expect(() => tenantKey(acme, "")).toThrow();
    expect(() => tenantKey(acme, "  ")).toThrow();
    expect(() => tenantKey(acme)).toThrow(/at least one part/);
  });

  it("refuses a context with no company, or a company with ':'", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/orgId/);
    expect(() => tenantKey({ orgId: "org_a:org_b" }, "settings")).toThrow(/orgId/);
  });
});

describe("tenantObjectName", () => {
  it("names a per-user object inside the company", () => {
    expect(tenantObjectName(acme)).toBe("org:org_acme:user:user_ayesha");
  });

  it("names a company-wide object by the company alone", () => {
    expect(tenantObjectName(acme, { scope: "company" })).toBe("org:org_acme");
  });

  it("never gives the same name to the same user in two companies", () => {
    expect(tenantObjectName(acme)).not.toBe(tenantObjectName({ ...acme, orgId: "org_globex" }));
  });

  it("refuses a missing user or company", () => {
    expect(() => tenantObjectName({ orgId: "org_acme", userId: "" })).toThrow(/userId/);
    expect(() => tenantObjectName({ orgId: "", userId: "user_ayesha" })).toThrow(/orgId/);
  });
});

describe("tenantEnvelope", () => {
  it("carries exactly the company, the user and the request", () => {
    const envelope = tenantEnvelope(acme);
    expect(envelope).toEqual({ orgId: "org_acme", userId: "user_ayesha", requestId: "req_1" });
    // No role or tier: whoever handles it later re-reads those from the database.
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
  });

  it("can't be changed after it is made", () => {
    const envelope = tenantEnvelope(acme) as { orgId: string };
    expect(() => {
      envelope.orgId = "org_globex";
    }).toThrow(TypeError);
  });

  it("survives a JSON round trip, as a queue message does", () => {
    expect(JSON.parse(JSON.stringify(tenantEnvelope(acme)))).toEqual(tenantEnvelope(acme));
  });
});

describe("roles", () => {
  it("keeps the strongest of several stored roles", () => {
    expect(strongestRole("member, admin")).toBe("admin");
    expect(strongestRole("owner")).toBe("owner");
    expect(strongestRole("guest")).toBeUndefined();
  });

  it("treats owner like admin, and member as neither", () => {
    expect(isAdmin({ role: "owner" })).toBe(true);
    expect(isAdmin({ role: "admin" })).toBe(true);
    expect(isAdmin({ role: "member" })).toBe(false);
  });
});

describe("routes", () => {
  it("puts a company with no row in the tenants table on the shared tier", () => {
    expect(routeFromRow(undefined)).toEqual(SHARED_ROUTE);
    expect(routeFromRow(null)).toEqual({ tier: "shared", databaseBinding: null });
  });

  it("sends a dedicated company to its own binding", () => {
    expect(routeFromRow({ tier: "dedicated", database_binding: "HYPERDRIVE_TENANT_BIGRETAIL" })).toEqual({
      tier: "dedicated",
      databaseBinding: "HYPERDRIVE_TENANT_BIGRETAIL",
    });
  });

  it("fails closed on a row that doesn't make sense, instead of calling it shared", () => {
    expect(() => routeFromRow({ tier: "dedicated", database_binding: null })).toThrow(/invalid row/);
    expect(() => routeFromRow({ tier: "shared", database_binding: "HYPERDRIVE_TENANT_BIGRETAIL" })).toThrow(/invalid row/);
    // The shared binding can never be a company's "own" database.
    expect(() => routeFromRow({ tier: "dedicated", database_binding: "HYPERDRIVE" })).toThrow(/invalid row/);
    expect(() => routeFromRow({ tier: "enterprise", database_binding: null })).toThrow(/invalid row/);
  });
});

describe("getTenant", () => {
  it("returns the context the token check attached", () => {
    const authInfo = toAuthInfo({ scope: "openid email", exp: 123 }, acme, "http://localhost/mcp");
    expect(getTenant({ http: { authInfo } })).toBe(acme);
    expect(authInfo.scopes).toEqual(["openid", "email"]);
    // Step 16: the raw token never reaches a handler, so none can pass it on.
    expect(authInfo.token).toBe("");
  });

  it("fails loudly when there is none, rather than run the call as nobody", () => {
    expect(() => getTenant({})).toThrow(/No tenant context/);
    expect(() => getTenant({ http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: {} } } })).toThrow(/No tenant context/);
  });
});
