// What may be written to the Worker's logs when the database fails.
//
// Postgres error messages can quote rows: a unique violation says
// `Key (org_id, order_no)=(org_abc, SO-1042) already exists`, and a failed
// cast says which value it could not read. Logs are read by more people, for
// longer, than the rows are, and are not covered by row-level security
// (book lesson 19.10). So a database error is logged as its error code and the
// names of the table and constraint, which describe the schema and never the
// data, and never as the message, detail, hint or where fields.

interface PgErrorLike {
  code?: unknown;
  severity?: unknown;
  schema?: unknown;
  table?: unknown;
  constraint?: unknown;
  routine?: unknown;
}

/** A line safe to log for any error thrown while talking to Postgres. */
export function safeErrorSummary(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const e = error as PgErrorLike;
    if (typeof e.code === "string" && typeof e.severity === "string") {
      const parts = [`postgres error ${e.code}`];
      if (typeof e.schema === "string" && typeof e.table === "string") parts.push(`table ${e.schema}.${e.table}`);
      if (typeof e.constraint === "string") parts.push(`constraint ${e.constraint}`);
      if (typeof e.routine === "string") parts.push(`in ${e.routine}`);
      return parts.join(", ");
    }
    if (error instanceof Error) return `${error.name}${typeof e.code === "string" ? ` ${e.code}` : ""}`;
  }
  return "unknown error";
}
