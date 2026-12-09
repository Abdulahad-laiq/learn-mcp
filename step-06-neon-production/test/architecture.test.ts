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
