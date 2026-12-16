import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { handleDeadLetters, handleImportBatch, processBatch } from "../src/imports/consumer";
import { BATCH_ROWS, MAX_ROWS, parseCsvRecords, parseOrdersCsv, toBatches } from "../src/imports/csv";
import { batchMessages, type ImportBatchMessage } from "../src/imports/messages";
import { importStatus, insertImport } from "../src/imports/store";
import { connectTo, signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, rpc, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// Step 12: bulk imports through the queue. The CSV reader on its own, the two
// tools through /mcp (with the local queue really delivering to this Worker's
// consumer), and the consumer called directly with hand-made batches, so the
// awkward cases (a message delivered twice, a user removed or demoted halfway,
// a message that ran out of retries) happen exactly when the test says.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

async function addMember(orgId: string, user: TestUser, role: string): Promise<void> {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

let owner: TestUser; // owns company O, which has the demo sales
let O: string;
let customer: string;
let products: [string, string];

beforeAll(async () => {
  owner = await signUpAndConnect("Imran Importer");
  O = orgIdOf(owner);
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [O]));
  await asTenant(O, async (db) => {
    customer = (await db.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 1", [O])).rows[0].name;
    products = (await db.query("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 2", [O])).rows.map((r: { name: string }) => r.name) as [string, string];
  });
}, SLOW);

/** A fake MessageBatch, the way the runtime hands one to queue(). */
function fakeBatch(bodies: unknown[], queue = "learn-mcp-step-18-order-imports", attempts = 1) {
  const messages = bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() }));
  return { batch: { queue, messages, ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<unknown>, messages };
}

/** Records an import as the tool would, and returns its messages without sending them. */
async function preparedImport(orgId: string, user: TestUser, csv: string): Promise<{ importId: string; messages: ImportBatchMessage[] }> {
  const parsed = parseOrdersCsv(csv);
  if (!parsed.ok) throw new Error(parsed.problem);
  const importId = crypto.randomUUID();
  const batches = toBatches(parsed.orders);
  await forTenant({ orgId }, (db) =>
    insertImport(db, orgId, { importId, createdBy: user.userId, rowsTotal: parsed.rows, ordersTotal: parsed.orders.length, batchesTotal: batches.length }),
  );
  return { importId, messages: batchMessages({ orgId, userId: user.userId, requestId: "test" }, importId, batches) };
}

const count = (orgId: string, importId: string) =>
  forTenant({ orgId }, async (db) => ({
    orders: (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0].n as number,
    lines: (await db.query("SELECT count(*)::int AS n FROM order_items oi JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.import_id = $2", [orgId, importId])).rows[0].n as number,
    failed: (await db.query("SELECT count(*)::int AS n FROM import_failures WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0].n as number,
  }));

describe("the CSV reader", () => {
  it("reads quoted fields with commas, quotes and line breaks, CRLF, a BOM, and skips blank lines", () => {
    const records = parseCsvRecords('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\n"two\nlines",z\n');
    expect(records).toEqual([
      { line: 1, fields: ["a", "b"] },
      { line: 2, fields: ["x, y", 'say "hi"'] },
      { line: 4, fields: ["two\nlines", "z"] },
    ]);
    expect(parseCsvRecords('a,b\n"never closed,1\n')).toMatch(/never closed/);
  });

  it("refuses a wrong header, saying what is missing, unknown or repeated", () => {
    for (const [csv, words] of [
      ["order_ref,order_date,customer,product\nA,2025-01-01,X,Y", /missing column\(s\): quantity/],
      ["order_ref,order_date,customer,product,quantity,colour\nA,2025-01-01,X,Y,1", /unknown column\(s\): "colour"/],
      ["order_ref,order_ref,order_date,customer,product,quantity\n", /repeated column\(s\): order_ref/],
    ] as const) {
      const result = parseOrdersCsv(csv);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.problem).toMatch(words);
    }
    expect(parseOrdersCsv("")).toMatchObject({ ok: false });
    expect(parseOrdersCsv("order_ref,order_date,customer,product,quantity\n")).toMatchObject({ ok: false, problem: expect.stringMatching(/no rows/) });
  });

  it("takes the columns in any order and capitals, and groups lines by order_ref", () => {
    const result = parseOrdersCsv("Quantity,PRODUCT,customer,order_date,order_ref\n2,Tea,Shop,2025-01-01,A\n1,Rice,Shop,2025-01-01,A\n5,Tea,Shop,2025-01-02,B");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows).toBe(3);
    expect(result.orders.map((o) => [o.ref, o.rows.map((r) => r.row)])).toEqual([
      ["A", [2, 3]],
      ["B", [4]],
    ]);
    expect(result.orders[0]!.rows[0]!.values).toMatchObject({ quantity: "2", product: "Tea", order_ref: "A" });
  });

  it("keeps a row with the wrong number of fields, marked, for the consumer to report", () => {
    const result = parseOrdersCsv("order_ref,order_date,customer,product,quantity\nA,2025-01-01,Shop,Tea\n");
    expect(result.ok && result.orders[0]!.rows[0]!.error).toMatch(/4 field\(s\) but the header has 5/);
  });

  it("enforces the row limit and the lines-per-order limit", () => {
    const header = "order_ref,order_date,customer,product,quantity\n";
    const many = header + Array.from({ length: MAX_ROWS + 1 }, (_, i) => `R${i},2025-01-01,S,P,1`).join("\n");
    expect(parseOrdersCsv(many)).toMatchObject({ ok: false, problem: expect.stringMatching(/limit is 2,000/) });
    const huge = header + Array.from({ length: BATCH_ROWS + 1 }, (_, i) => `BIG,2025-01-01,S,P${i},1`).join("\n");
    expect(parseOrdersCsv(huge)).toMatchObject({ ok: false, problem: expect.stringMatching(/more than 50 lines/) });
  });

  it("packs whole orders into batches of at most 50 rows, never splitting an order", () => {
    const header = "order_ref,order_date,customer,product,quantity\n";
    // 30 orders of 3 lines: 16 orders (48 rows) fit in a batch, so 90 rows make 2 batches.
    const csv = header + Array.from({ length: 30 }, (_, o) => [1, 2, 3].map((l) => `O${o},2025-01-01,S,P${l},1`).join("\n")).join("\n");
    const parsed = parseOrdersCsv(csv);
    if (!parsed.ok) throw new Error(parsed.problem);
    const batches = toBatches(parsed.orders);
    expect(batches.map((b) => b.reduce((n, o) => n + o.rows.length, 0))).toEqual([48, 42]);
    expect(batches.flat().length).toBe(30);
  });
});

describe("the import tools", () => {
  it("have the right annotations and take no company or user input", async () => {
    useToken(owner.token);
    const { result } = await rpc<{ tools: { name: string; annotations: Record<string, boolean>; inputSchema: { properties?: object } }[] }>("tools/list");
    const byName = Object.fromEntries(result.tools.map((t) => [t.name, t]));
    expect(byName.bulk_import_orders!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get_import_status!.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of ["bulk_import_orders", "get_import_status"]) {
      expect(Object.keys(byName[name]!.inputSchema.properties ?? {}).filter((p) => /org|company|user|tenant/i.test(p))).toEqual([]);
    }
  }, SLOW);

  it("refuse a bad header before anything is queued", async () => {
    useToken(owner.token);
    const reply = await callConfirmed("bulk_import_orders", { csv: "ref,date\n1,2" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^Nothing was imported: the header line is not right/);
  }, SLOW);

  it("refuse a member: only admins and owners import", async () => {
    const mira = await signUpAndConnect("Mira Member");
    await addMember(O, mira, "member");
    useToken(await connectTo(mira, O));
    const reply = await callConfirmed("bulk_import_orders", { csv: `order_ref,order_date,customer,product,quantity\nA,2025-01-01,${customer},${products[0]},1` });
    expect(reply.result.content[0]!.text).toMatch(/^Forbidden \(403\): bulk_import_orders is only for company admins and owners/);
  }, SLOW);

  it("import in the background: answer at once, then report rows done and rows failed with reasons", async () => {
    useToken(owner.token);
    const csv = [
      "order_ref,order_date,customer,product,quantity,unit_price",
      `OLD-1,2024-03-01,${customer},${products[0]},2,99.50`,
      `OLD-1,2024-03-01,${customer},${products[1]},1,`,
      `OLD-2,2024-03-02,${customer.toUpperCase()},${products[0]},5,`,
      `OLD-3,2024-03-03,Nobody Such Shop,${products[0]},1,`, // unknown customer
      `OLD-4,2024-13-40,${customer},${products[0]},1,`, // bad date
      `OLD-5,2024-03-05,${customer},${products[0]},0,`, // bad quantity
      `OLD-5,2024-03-05,${customer},${products[1]},1,`, // good line, same order fails
    ].join("\n");
    const started = await callConfirmed("bulk_import_orders", { csv });
    expect(started.result.isError, started.result.content[0]?.text).toBeFalsy();
    const { import_id, rows, orders } = started.result.structuredContent as { import_id: string; rows: number; orders: number };
    expect([rows, orders]).toEqual([7, 5]);

    // The local queue delivers the batch to this Worker's queue() handler.
    type Status = { finished: boolean; rows_imported: number; rows_failed: number; orders_created: number; failures: { row: number; reason: string }[]; failure_summary: { problem: string; rows: number }[] };
    let status: Status | undefined;
    for (let i = 0; i < 60 && !status?.finished; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000));
      const reply = await callTool("get_import_status", { import_id });
      status = (reply.result.structuredContent as { imports: Status[] }).imports[0];
    }
    expect(status).toMatchObject({ finished: true, rows_imported: 3, rows_failed: 4, orders_created: 2 });
    expect(status!.failures.map((f) => f.row)).toEqual([5, 6, 7, 8]);
    expect(status!.failures[0]!.reason).toMatch(/No customer named "Nobody Such Shop"/);
    expect(status!.failures[3]!.reason).toMatch(/another line of order "OLD-5"/);
    expect(status!.failure_summary).toEqual(
      expect.arrayContaining([
        { problem: "unknown_customer", rows: 1 },
        { problem: "bad_date", rows: 1 },
        { problem: "bad_quantity", rows: 1 },
        { problem: "other_line_failed", rows: 1 },
      ]),
    );
    // The price in the file was kept; an empty one took the catalog price.
    const prices = await asTenant(O, async (db) =>
      (await db.query("SELECT oi.unit_price::float8 AS p, p.list_price::float8 AS list FROM order_items oi JOIN orders o USING (org_id, order_id) JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id WHERE o.org_id = $1 AND o.import_ref = 'OLD-1' AND o.import_id = $2 ORDER BY p.name", [O, import_id])).rows,
    );
    expect(prices[0].p).toBe(99.5);
    expect(prices[1].p).toBe(prices[1].list);

    // With no import_id, the user's recent imports, this one first.
    const recent = await callTool("get_import_status", {});
    expect((recent.result.structuredContent as { imports: { import_id: string }[] }).imports[0]!.import_id).toBe(import_id);
  }, SLOW);

  it("show a user only their own imports", async () => {
    useToken(owner.token);
    const { importId } = await preparedImport(O, owner, `order_ref,order_date,customer,product,quantity\nX,2025-01-01,${customer},${products[0]},1`);
    const ada = await signUpAndConnect("Ada Admin");
    await addMember(O, ada, "admin");
    useToken(await connectTo(ada, O));
    const reply = await callTool("get_import_status", { import_id: importId });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toBe(`No import ${importId} started by you in this company. Call get_import_status with no import_id to list your recent imports.`);
  }, SLOW);
});

describe("the consumer", () => {
  const csv = () =>
    [
      "order_ref,order_date,customer,product,quantity",
      `D-1,2024-05-01,${customer},${products[0]},1`,
      `D-1,2024-05-01,${customer},${products[1]},2`,
      `D-2,2024-05-02,${customer},${products[0]},3`,
      `D-3,2024-05-03,No Such Customer,${products[0]},1`,
    ].join("\n");

  it("is idempotent: the same batch delivered twice writes each order once and each failure once", async () => {
    const { importId, messages } = await preparedImport(O, owner, csv());
    const first = fakeBatch(messages);
    await handleImportBatch(first.batch);
    expect(first.messages[0]!.ack).toHaveBeenCalled();
    const once = await count(O, importId);
    expect(once).toEqual({ orders: 2, lines: 3, failed: 1 });

    // At-least-once delivery: the same message again, and a third time.
    for (let i = 0; i < 2; i++) await handleImportBatch(fakeBatch(messages, undefined, 2 + i).batch);
    expect(await count(O, importId)).toEqual(once);
    const status = await forTenant({ orgId: O }, (db) => importStatus(db, O, owner.userId, importId));
    expect(status).toMatchObject({ finished: true, rows_imported: 3, rows_failed: 1 });
  }, SLOW);

  it("acknowledges a malformed message instead of retrying it forever", async () => {
    const { batch, messages } = fakeBatch([{ kind: "order-import-batch", version: 1, importId: "not-a-uuid" }, "junk"]);
    await handleImportBatch(batch);
    for (const m of messages) {
      expect(m.ack).toHaveBeenCalled();
      expect(m.retry).not.toHaveBeenCalled();
    }
  }, SLOW);

  it("retries, with a delay, when the company's database can't be reached", async () => {
    // A company whose tenants row names a Hyperdrive binding this Worker doesn't have.
    const ghost = await signUpAndConnect("Ghost Owner");
    const G = orgIdOf(ghost);
    await asTenant(G, (db) => db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_TENANT_MISSING')", [G]));
    const body = batchMessages({ orgId: G, userId: ghost.userId, requestId: "test" }, crypto.randomUUID(), [[{ ref: "A", rows: [{ row: 2, values: {} }] }]])[0];
    const { batch, messages } = fakeBatch([body], undefined, 1);
    await handleImportBatch(batch);
    expect(messages[0]!.ack).not.toHaveBeenCalled();
    expect(messages[0]!.retry).toHaveBeenCalledWith({ delaySeconds: 10 });
  }, SLOW);

  it("does nothing with a message naming an import of another company or another user", async () => {
    const { importId, messages } = await preparedImport(O, owner, csv());
    const stranger = await signUpAndConnect("Stranger Sam");
    // Sam's own company, O's import ID: row-level security shows Sam's company no such import.
    const asOtherCompany = { ...messages[0]!, tenant: { orgId: orgIdOf(stranger), userId: stranger.userId, requestId: "x" } };
    expect(await processBatch(asOtherCompany)).toEqual({ outcome: "unknown_import" });
    // O's company and import, but not the user who started it: refused without touching the import.
    await addMember(O, stranger, "admin");
    const asOtherUser = { ...messages[0]!, tenant: { orgId: O, userId: stranger.userId, requestId: "x" } };
    expect(await processBatch(asOtherUser)).toEqual({ outcome: "wrong_user" });
    expect(await count(O, importId)).toEqual({ orders: 0, lines: 0, failed: 0 });
  }, SLOW);
});

describe("authority at run time", () => {
  // Two batches: 50 one-line orders, then 10 more. The user who started the
  // import loses their right between batch 1 and batch 2.
  const bigCsv = () =>
    ["order_ref,order_date,customer,product,quantity", ...Array.from({ length: 60 }, (_, i) => `R-${i},2024-06-01,${customer},${products[i % 2]},1`)].join("\n");

  for (const [what, change] of [
    ["removed from the company", (user: TestUser) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(user.userId, O).run()],
    ["demoted to member", (user: TestUser) => env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(user.userId, O).run()],
  ] as const) {
    it(`refuses the remaining batches when the user is ${what} mid-import`, async () => {
      const zara = await signUpAndConnect("Zara Admin");
      await addMember(O, zara, "admin");
      const { importId, messages } = await preparedImport(O, zara, bigCsv());
      expect(messages.length).toBe(2);

      await handleImportBatch(fakeBatch([messages[0]]).batch);
      expect(await count(O, importId)).toEqual({ orders: 50, lines: 50, failed: 0 });

      await change(zara);
      const second = fakeBatch([messages[1]]);
      await handleImportBatch(second.batch);
      // Refused, not retried: retrying would not give the right back.
      expect(second.messages[0]!.ack).toHaveBeenCalled();
      expect(await count(O, importId)).toEqual({ orders: 50, lines: 50, failed: 10 });

      const status = await forTenant({ orgId: O }, (db) => importStatus(db, O, zara.userId, importId));
      expect(status).toMatchObject({ state: "refused", finished: true, rows_imported: 50, rows_failed: 10, failure_summary: [{ problem: "refused", rows: 10 }] });
      expect(status!.refused_reason).toMatch(what === "demoted to member" ? /now a member, and only company admins and owners/ : /no longer a member/);

      // A redelivery of the first batch after the stop adds nothing and fails nothing twice.
      await handleImportBatch(fakeBatch([messages[0]], undefined, 2).batch);
      expect(await count(O, importId)).toEqual({ orders: 50, lines: 50, failed: 10 });
    }, SLOW);
  }
});

describe("the dead-letter queue", () => {
  it("marks the unwritten rows of a message that ran out of retries as failed, so the import finishes", async () => {
    const csv = ["order_ref,order_date,customer,product,quantity", ...Array.from({ length: 60 }, (_, i) => `L-${i},2024-07-01,${customer},${products[0]},1`)].join("\n");
    const { importId, messages } = await preparedImport(O, owner, csv);
    // Batch 1 was written; batch 2 failed every retry and went to the dead-letter queue.
    await handleImportBatch(fakeBatch([messages[0]]).batch);
    const dead = fakeBatch([messages[1], messages[0]], "learn-mcp-step-18-order-imports-dlq", 4);
    await handleDeadLetters(dead.batch);
    for (const m of dead.messages) expect(m.ack).toHaveBeenCalled();
    // Only batch 2's 10 rows fail; batch 1's written orders are not counted twice.
    const status = await forTenant({ orgId: O }, (db) => importStatus(db, O, owner.userId, importId));
    expect(status).toMatchObject({ finished: true, rows_imported: 50, rows_failed: 10, failure_summary: [{ problem: "not_processed", rows: 10 }] });
  }, SLOW);
});
