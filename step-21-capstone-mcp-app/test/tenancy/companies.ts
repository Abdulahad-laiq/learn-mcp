import type { Client } from "pg";
import { expect } from "vitest";
import { signUpAndConnect, type TestUser } from "../auth";
import { asTenant } from "../owner-db";
import { markerSku, seed } from "../seed";
import { testEmbedder } from "../../src/embeddings/test-embedder";
import { toPgVector } from "../../src/embeddings/vectors";
import { splitPolicy } from "../../src/policies/split";
import { replaceDocument } from "../../src/policies/store";

// The two companies the cross-tenant suite attacks with, and each other.
//
// Stockroom Inventory starts with every company on the SHARED tier (NOTES.md),
// so both companies' rows sit side by side in the same tables, kept apart only
// by row-level security and the org_id filter in every query. Each has the
// sample stockroom plus rows only it has, named after its marker: a supplier
// "<marker> Traders", a product "<marker> Traders Crate" (SKU MK-<MARKER>), a
// draft purchase order PO-9001 for it, and supplier terms and a cold-box
// product worded almost the same as the other company's, for search.

export interface Company {
  label: "A" | "B";
  owner: TestUser;
  orgId: string;
  /** A word that appears only in this company's data. */
  marker: string;
  /** Its marker supplier's name. */
  supplier: string;
  /** Its marker product's SKU. */
  sku: string;
  /** Its owner's display name (also in its company name). */
  ownerName: string;
  currency: string;
}

export function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

/**
 * Plants search data for `orgId` on an owner connection (step 08): a supplier
 * terms document and a cold-box product, both carrying the company's marker
 * word and embedded with the test embedder. The two companies' rules are
 * worded almost the same, so a search that could see the other company's
 * rows would find them: only the company boundary keeps them apart.
 */
export async function plantSearchData(db: Client, orgId: string, marker: string, days: string): Promise<void> {
  const policy = splitPolicy(`# ${marker} Supplies terms\n1. ${marker} Supplies takes back damaged goods within ${days} days of delivery.\n2. ${marker} Supplies needs payment 30 days after the invoice.`);
  const vectors = await testEmbedder.embed(policy.rules.map((r) => r.content));
  await replaceDocument(db, orgId, "cold-chain-supplies", policy, vectors, testEmbedder.model, "seed");
  const description = `An insulated ${marker} cold box for keeping vaccines and medicines cold.`;
  const [vector] = await testEmbedder.embed([description]);
  await db.query(
    `INSERT INTO products (org_id, sku, name, unit_cost, description, description_embedding, description_embedding_model)
     VALUES ($1, $2, $3, 999, $4, $5::vector, $6)`,
    [orgId, `CB-${marker.toUpperCase()}`, `${marker} Cold Box`, description, toPgVector(vector!), testEmbedder.model],
  );
}

/** Signs up both owners and seeds both companies. */
export async function createCompanies(): Promise<{ A: Company; B: Company }> {
  const alia = await signUpAndConnect("Alia Alphaowner");
  const bilal = await signUpAndConnect("Bilal Betaowner");
  const make = (label: "A" | "B", owner: TestUser, marker: string, ownerName: string, currency: string): Company => ({
    label,
    owner,
    orgId: orgIdOf(owner),
    marker,
    supplier: `${marker} Traders`,
    sku: markerSku(`${marker} Traders`),
    ownerName,
    currency,
  });
  const A = make("A", alia, "Alphamark", "Alphaowner", "PKR");
  const B = make("B", bilal, "Betamark", "Betaowner", "AED");

  for (const c of [A, B]) {
    // The sample stockroom, the marker rows and settings (test/seed.ts).
    await seed(c.orgId, c.supplier);
    await asTenant(c.orgId, async (db) => {
      await db.query("UPDATE company_settings SET currency = $2 WHERE org_id = $1", [c.orgId, c.currency]);
      await plantSearchData(db, c.orgId, c.marker, c.label === "A" ? "7" : "3");
    });
  }
  return { A, B };
}

/** Everything that would show `other`'s data had leaked into a reply. */
export function leakWords(other: Company): string[] {
  return [other.marker, other.sku, other.orgId, other.ownerName];
}

/** Fails if anything of `other` appears anywhere in `value` (a reply, a row list...). */
export function expectNoLeak(value: unknown, other: Company, what: string, ignore: string[] = []): void {
  let text = JSON.stringify(value) ?? "";
  // Strip what the caller itself sent, if the reply repeats it.
  for (const sent of ignore) text = text.split(JSON.stringify(sent).slice(1, -1)).join("");
  for (const word of leakWords(other)) {
    expect(text.includes(word), `${what}: company ${other.label}'s "${word}" leaked`).toBe(false);
  }
}
