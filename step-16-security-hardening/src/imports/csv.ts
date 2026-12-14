// Step 12: reading the CSV that bulk_import_orders receives, and splitting it
// into the batches that go on the queue. Pure functions: no database, no
// queue, so the tests can check every rule on its own.
//
// The tool only checks what must hold for the import to START: the header,
// the size limits, and that each order fits in one batch. Each row's values
// (is the date real, does the customer exist...) are checked later by the
// queue consumer, which records a reason for every row it can't import.

/** The columns every file must have, in any order. */
export const REQUIRED_COLUMNS = ["order_ref", "order_date", "customer", "product", "quantity"] as const;
/** A column a file may add: the price that order paid. Blank means today's catalog price. */
export const OPTIONAL_COLUMNS = ["unit_price"] as const;
export type Column = (typeof REQUIRED_COLUMNS)[number] | (typeof OPTIONAL_COLUMNS)[number];

/**
 * The CSV travels as text inside the tool call, so it passes through the
 * model's context. These limits keep it small enough for that (the File
 * Uploads extension will lift them later; see NOTES.md).
 */
export const MAX_CSV_CHARS = 200_000;
export const MAX_ROWS = 2_000;
/** Rows per queue message, and the most lines one order may have (an order never spans two messages). */
export const BATCH_ROWS = 50;

/** One data row: its line number in the file (the header is line 1) and its values by column. */
export interface CsvRow {
  row: number;
  values: Partial<Record<Column, string>>;
  /** Set when the row can't be read at all (wrong number of fields). The consumer records it as failed. */
  error?: string;
}

/** The rows of one order, which always travel together in one message. */
export interface OrderRows {
  ref: string;
  rows: CsvRow[];
}

export type ParseResult = { ok: true; orders: OrderRows[]; rows: number } | { ok: false; problem: string };

/**
 * Splits CSV text into records (RFC 4180: fields may be "quoted", a quote
 * inside is written "", and a quoted field may hold commas and line breaks).
 * Returns each record with the line it starts on.
 */
export function parseCsvRecords(text: string): { line: number; fields: string[] }[] | string {
  const records: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  let i = 0;
  // A byte-order mark from Excel is not part of the first column's name.
  if (text.charCodeAt(0) === 0xfeff) i = 1;

  const endRecord = () => {
    fields.push(field);
    // Skip blank lines (a trailing newline, an empty line between rows).
    if (!(fields.length === 1 && fields[0]!.trim() === "")) records.push({ line: recordLine, fields });
    fields = [];
    field = "";
  };

  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else {
        if (c === "\n") line++;
        field += c;
      }
      continue;
    }
    if (c === '"' && field.trim() === "") {
      field = "";
      quoted = true;
    } else if (c === ",") {
      fields.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordLine = line;
    } else field += c;
  }
  if (quoted) return `a quoted field that starts on line ${recordLine} is never closed (a " is missing).`;
  endRecord();
  return records;
}

/** Reads the file, checks the header and the limits, and groups the rows by order. */
export function parseOrdersCsv(text: string): ParseResult {
  if (text.length > MAX_CSV_CHARS) {
    return { ok: false, problem: `the CSV is ${text.length.toLocaleString("en-US")} characters; the limit is ${MAX_CSV_CHARS.toLocaleString("en-US")}. Split it into smaller files and import each one.` };
  }
  const records = parseCsvRecords(text);
  if (typeof records === "string") return { ok: false, problem: `the CSV can't be read: ${records}` };
  if (records.length === 0) return { ok: false, problem: "the CSV is empty. It needs a header line and at least one row." };

  // The header: known names only, each once, every required one present.
  const header = records[0]!.fields.map((name) => name.trim().toLowerCase());
  const known = new Set<string>([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);
  const unknown = header.filter((name) => !known.has(name));
  const missing = REQUIRED_COLUMNS.filter((name) => !header.includes(name));
  const repeated = header.filter((name, i) => header.indexOf(name) !== i);
  if (unknown.length || missing.length || repeated.length) {
    const parts = [
      missing.length ? `missing column(s): ${missing.join(", ")}` : "",
      unknown.length ? `unknown column(s): ${unknown.map((n) => JSON.stringify(n.slice(0, 40))).join(", ")}` : "",
      repeated.length ? `repeated column(s): ${[...new Set(repeated)].join(", ")}` : "",
    ].filter(Boolean);
    return {
      ok: false,
      problem: `the header line is not right (${parts.join("; ")}). The first line must name the columns ${REQUIRED_COLUMNS.join(", ")}, and optionally unit_price, in any order.`,
    };
  }

  const data = records.slice(1);
  if (data.length === 0) return { ok: false, problem: "the CSV has a header but no rows to import." };
  if (data.length > MAX_ROWS) {
    return { ok: false, problem: `the CSV has ${data.length.toLocaleString("en-US")} rows; the limit is ${MAX_ROWS.toLocaleString("en-US")} per import. Split it into smaller files and import each one.` };
  }

  // Group by order_ref, keeping the file's order. Rows with an empty ref
  // become orders of their own, so the consumer can record each one's problem.
  const orders = new Map<string, OrderRows>();
  for (const record of data) {
    const row: CsvRow = { row: record.line, values: {} };
    if (record.fields.length !== header.length) {
      row.error = `it has ${record.fields.length} field(s) but the header has ${header.length}. Check for a missing or extra comma, or quote values that contain commas.`;
    } else {
      header.forEach((name, i) => (row.values[name as Column] = record.fields[i]!.trim()));
    }
    const ref = row.error ? `#row-${record.line}` : (row.values.order_ref ?? "");
    const key = ref === "" ? `#row-${record.line}` : ref;
    const order = orders.get(key) ?? { ref, rows: [] };
    order.rows.push(row);
    orders.set(key, order);
  }

  const tooLong = [...orders.values()].filter((o) => o.rows.length > BATCH_ROWS);
  if (tooLong.length) {
    return {
      ok: false,
      problem: `order(s) ${tooLong.slice(0, 5).map((o) => JSON.stringify(o.ref.slice(0, 50))).join(", ")} have more than ${BATCH_ROWS} lines; an order may have at most ${BATCH_ROWS}. Check that order_ref really is one order per value.`,
    };
  }
  return { ok: true, orders: [...orders.values()], rows: data.length };
}

/**
 * Packs whole orders into batches of at most BATCH_ROWS rows, in file order.
 * One batch becomes one queue message.
 */
export function toBatches(orders: OrderRows[]): OrderRows[][] {
  const batches: OrderRows[][] = [];
  let current: OrderRows[] = [];
  let rows = 0;
  for (const order of orders) {
    if (rows + order.rows.length > BATCH_ROWS && current.length > 0) {
      batches.push(current);
      current = [];
      rows = 0;
    }
    current.push(order);
    rows += order.rows.length;
  }
  if (current.length) batches.push(current);
  return batches;
}
