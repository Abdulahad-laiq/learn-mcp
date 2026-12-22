import { describe, expect, it } from "vitest";

// A boundary the server keeps (step 17 turns these into ARCHITECTURE.md and a
// CI script): only src/db.ts opens a database connection, and it hands one out
// only through forTenant(), which sets the company first. A tool that could
// open its own connection could run a query as nobody, or as the wrong company.

// The source files as text. Tests run inside the Workers runtime, which cannot
// read the project folder, so Vite reads them at build time.
const SOURCES = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("the database boundary", () => {
  const files = Object.entries(SOURCES).filter(([file]) => !file.endsWith("/db.ts"));

  it("nothing outside src/db.ts opens a connection", () => {
    expect(files.length).toBeGreaterThan(10); // the scan really found the source
    const offenders = files
      .filter(([, text]) => /\bwithConnection\b/.test(text) || /new Client\(/.test(text) || /import\s+(?!type)[^;]*from\s+"pg"/.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it("every tool that queries the database does it through forTenant", () => {
    // Query modules take a `db: Client` argument from their caller; tools call forTenant.
    const tools = files.filter(([file, text]) => file.includes("/tools/") && /\bdb\b|forTenant/.test(text));
    expect(tools.length).toBeGreaterThan(3);
    for (const [file, text] of tools) expect(text, file).toMatch(/forTenant/);
  });
});

// A second boundary (step 07, TENANCY.md): the tenant context is made in one
// place and only read everywhere else. If a handler could read the token's
// claims or build its own context, the company could come from somewhere else.
describe("the tenant boundary", () => {
  const all = Object.entries(SOURCES);
  const outsideTenant = all.filter(([file]) => !file.includes("/src/tenant/"));

  it("only src/index.ts resolves the tenant, and only src/tenant/ reads it from authInfo", () => {
    const resolvers = outsideTenant.filter(([, text]) => /\bresolveTenant\(/.test(text)).map(([file]) => file);
    expect(resolvers).toEqual(["../src/index.ts"]);
    const readers = outsideTenant.filter(([, text]) => /authInfo\??\.extra|\.extra\??\.tenant/.test(text)).map(([file]) => file);
    // The one exception (step 20): src/billing/listing.ts adds and reads its own
    // noUpsell flag beside the tenant in authInfo.extra. It never reads the tenant.
    expect(readers).toEqual(["../src/billing/listing.ts"]);
    expect(SOURCES["../src/billing/listing.ts"]).not.toMatch(/\.extra\??\.tenant/);
  });

  it("nothing outside the token check reads the token's company claim", () => {
    const offenders = all
      .filter(([file]) => !file.endsWith("/src/tenant/resolve.ts") && !file.includes("/src/auth/"))
      .filter(([, text]) => /claims\??\.org_id|claims\[["']org_id["']\]/.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it("every tool handler gets its company from getTenant", () => {
    // registerAppTool (step 09) is registerTool with a widget link, so it counts too.
    const tools = all.filter(([file, text]) => file.includes("/src/tools/") && /register(App)?Tool\(/.test(text));
    expect(tools.length).toBeGreaterThanOrEqual(7);
    for (const [file, text] of tools) expect(text, file).toMatch(/getTenant\(ctx\)/);
  });

  it("no tool or query module knows which tier or database it is using", () => {
    // Only the router (src/db.ts) and the tenant module may look at the tier.
    const offenders = all
      .filter(([file]) => file.includes("/src/tools/") || file.includes("/src/inventory/"))
      .filter(([, text]) => /\btier\b|databaseBinding|HYPERDRIVE|routeFor|\btenants\b|dedicated/i.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});

// A third boundary (step 11): per-user state. Durable Objects are reached in
// one place, by a name built from the tenant context, and every tool that
// changes something spends a write slot first.
describe("the per-user state boundary", () => {
  const all = Object.entries(SOURCES);

  it("only src/state/index.ts picks a Durable Object, and only by tenantObjectName", () => {
    const pickers = all.filter(([, text]) => /\b(getByName|idFromName|idFromString|newUniqueId)\(/.test(text)).map(([file]) => file);
    expect(pickers).toEqual(["../src/state/index.ts"]);
    expect(SOURCES["../src/state/index.ts"]).toMatch(/getByName\(tenantObjectName\(caller\)\)/);
  });

  it("every write tool checks the rate limit before it touches data", () => {
    // A write tool is one whose annotations say it is not read-only.
    const writers = all.filter(([file, text]) => file.includes("/src/tools/") && /readOnlyHint:\s*false/.test(text));
    expect(writers.length).toBeGreaterThanOrEqual(9);
    for (const [file, text] of writers) {
      const tool = /register(?:App)?Tool\(\s*(?:server,\s*)?"([a-z_]+)"/.exec(text)?.[1];
      const limit = text.indexOf(`const limited = await checkWriteLimit(caller, "${tool}");`);
      expect(limit, file).toBeGreaterThan(-1);
      if (text.includes("confirmFirst(")) {
        // Step 16: a tool that asks for a confirmation takes its write slot
        // only once confirmed, so asking costs the user no write; the role
        // check and the confirmation (which change nothing) come first.
        expect(text.indexOf("confirmFirst("), file).toBeLessThan(limit);
      } else {
        // Otherwise the limit is the first thing after the tenant is read.
        expect(text, file).toMatch(new RegExp(`getTenant\\(ctx\\);\\n(\\s*//.*\\n)*\\s*const limited = await checkWriteLimit\\(caller, "${tool}"\\);`));
      }
    }
  });

  it("step 16: every destructive or irreversible tool asks for a confirmation first", () => {
    // Destructive by its annotations. (Approving a purchase order is a manager's
    // decision, re-checked against the role on every call, and changes nothing
    // that can't be cancelled after, so it needs no typed confirmation.)
    const confirmed = all.filter(([file, text]) => file.includes("/src/tools/") && /destructiveHint:\s*true/.test(text));
    expect(confirmed.map(([file]) => file.replace("../src/tools/", "")).sort()).toEqual([
      "add-supplier-document.ts",
      "cancel-purchase-order.ts",
      "remove-member.ts",
      "update-company-settings.ts",
    ]);
    for (const [file, text] of confirmed) {
      expect(text, file).toMatch(/confirmation_token: ConfirmationTokenField/);
      expect(text, file).toMatch(/const confirm = await confirmFirst\(ctx, \{/);
    }
  });
});

describe("the widgets (SECURITY.md R5)", () => {
  const WIDGETS = import.meta.glob("../widgets/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("render every value through React, which escapes it: no innerHTML anywhere", () => {
    expect(Object.keys(WIDGETS).length).toBeGreaterThan(5);
    const raw = Object.entries(WIDGETS).filter(([, code]) => /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML/.test(code));
    expect(raw.map(([file]) => file)).toEqual([]);
  });
});
