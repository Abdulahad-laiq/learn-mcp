import { withDb } from "../db";

// describe_schema: the tables, their columns and keys, read from Postgres's
// own catalog (so it always matches the live database, unlike reading the
// migration files), plus how many rows the caller's company has in each.
// Only the tables listed here can be described.

export const TABLES = {
  categories: { schema: "public", about: "Product categories, such as Grocery or Beverages." },
  customers: { schema: "public", about: "The shops that buy from the company: one row each, with their email and city." },
  products: { schema: "public", about: "The catalog: each product's name, category and today's list price." },
  orders: { schema: "public", about: "One row per order: which customer ordered, and when." },
  order_items: {
    schema: "public",
    about: "The lines of each order: product, quantity and the price that order paid (kept on purpose, so past revenue never changes).",
  },
  flat_sales: {
    schema: "staging",
    about: "The original flat spreadsheet, kept for comparison: one row per order line, everything typed again on every row, all text.",
  },
} as const;

export type TableName = keyof typeof TABLES;
export const TABLE_NAMES = Object.keys(TABLES) as [TableName, ...TableName[]];
export const NORMALIZED_TABLES: TableName[] = ["categories", "customers", "products", "orders", "order_items"];

export interface TableInfo {
  table: string;
  about: string;
  rowsInYourCompany: number;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string[];
  foreignKeys: { columns: string[]; references: string }[];
  unique: string[][];
  checks: string[];
}

interface ColumnRow { table: string; name: string; type: string; nullable: boolean }
interface ConstraintRow { table: string; kind: "p" | "f" | "u" | "c"; columns: string[]; ref_table: string | null; ref_columns: string[]; definition: string }

const COLUMNS_SQL = `
  SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY c.relname, a.attnum`;

const CONSTRAINTS_SQL = `
  SELECT cl.relname AS table, con.contype AS kind,
         ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY AS k(num, pos)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num ORDER BY k.pos)::text[] AS columns,
         ref.relname AS ref_table,
         ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY AS k(num, pos)
               JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num ORDER BY k.pos)::text[] AS ref_columns,
         pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint con
  JOIN pg_class cl ON cl.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = cl.relnamespace
  LEFT JOIN pg_class ref ON ref.oid = con.confrelid
  WHERE n.nspname = $1 AND cl.relname = ANY($2::text[]) AND con.contype IN ('p', 'f', 'u', 'c')
  ORDER BY cl.relname, con.contype, con.conname`;

export async function describeTables(orgId: string, tables: TableName[]): Promise<TableInfo[]> {
  return withDb(async (db) => {
    const result: TableInfo[] = [];
    for (const schema of ["public", "staging"] as const) {
      const names = tables.filter((t) => TABLES[t].schema === schema);
      if (names.length === 0) continue;
      const columns = (await db.query<ColumnRow>(COLUMNS_SQL, [schema, names])).rows;
      const constraints = (await db.query<ConstraintRow>(CONSTRAINTS_SQL, [schema, names])).rows;
      for (const table of names) {
        // The table name comes from TABLES above, never from the model, so it
        // is safe in the SQL text; the company is still a parameter.
        const count = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.${table} WHERE org_id = $1`, [orgId]);
        const mine = constraints.filter((c) => c.table === table);
        result.push({
          table: schema === "public" ? table : `${schema}.${table}`,
          about: TABLES[table].about,
          rowsInYourCompany: count.rows[0]?.n ?? 0,
          columns: columns.filter((c) => c.table === table).map(({ name, type, nullable }) => ({ name, type, nullable })),
          primaryKey: mine.find((c) => c.kind === "p")?.columns ?? [],
          foreignKeys: mine
            .filter((c) => c.kind === "f")
            .map((c) => ({ columns: c.columns, references: `${c.ref_table}(${c.ref_columns.join(", ")})` })),
          unique: mine.filter((c) => c.kind === "u").map((c) => c.columns),
          checks: mine.filter((c) => c.kind === "c").map((c) => c.definition),
        });
      }
    }
    // Keep the caller's order.
    return tables.flatMap((t) => result.filter((r) => r.table === t || r.table === `staging.${t}`));
  });
}
