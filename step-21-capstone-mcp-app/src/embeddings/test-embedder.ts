import { EMBEDDING_DIMENSIONS, type Embedder } from "./vectors.ts";

// The test embedder, "test-lexicon-v1". NOT a real model: it lets unit tests
// and CI run search by meaning with no network, no Cloudflare login and no
// cost, and gives the same numbers on every run (book field guide F4).
//
// How it works, so you can predict what it returns:
//   1. Lower-case the text, split it into words, drop small words ("the",
//      "can", "a") and numbers. Amounts are NOT captured: 15% and 40% look
//      the same, which is also true of real models (lesson 19.14). Code, not
//      the search, must compare amounts.
//   2. Map each word to a CONCEPT through a small hand-written word list, so
//      "refund", "send back" and "return" all become "return", the way a real
//      model puts words with the same meaning close together. A word that is
//      not in the list stands for itself.
//   3. Each concept lights up one of the 1,024 positions (chosen by a hash of
//      its name), and the vector is scaled to length 1.
//
// So two texts are close exactly when they share concepts, and cosine
// similarity is the share of concepts they have in common. A real model
// understands far more than this list; that is why the measured run of the
// question set uses bge-m3, and CI uses this.

export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";

/** Words with the same meaning, grouped under one concept. Phrases are joined with "_" first. */
const CONCEPTS: Record<string, string[]> = {
  discount: ["discount", "off", "reduction", "markdown", "cheaper", "rebate", "price_cut", "lower_price"],
  new_customer: ["new_customer", "first_order", "first_time", "newcomer", "first_purchase", "new_buyer", "new_client"],
  customer: ["customer", "buyer", "client", "retailer", "shop", "store", "account"],
  return: ["return", "refund", "send_back", "money_back", "take_back", "exchange", "returned"],
  // "unopened" and "undamaged" sit next to their opposites, as in a real model:
  // the passage is about the same thing, and the words decide which way.
  opened: ["opened", "open", "unopened", "unsealed", "used", "seal", "sealed"],
  damaged: ["damaged", "undamaged", "broken", "faulty", "defective", "spoiled", "leaking", "damage"],
  product: ["product", "goods", "item", "stock", "box", "pack", "packet", "bottle"],
  fee: ["fee", "charge", "restock", "restocking", "penalty", "surcharge"],
  expired: ["expired", "expiry", "expire", "date"],
  time_limit: ["day", "week", "within", "window", "deadline", "late", "after"],
  credit: ["credit", "pay_later", "term", "invoice", "due", "owe", "outstanding", "balance", "net"],
  overdue: ["overdue", "unpaid", "behind", "missed", "late_payment"],
  payment: ["pay", "payment", "paid", "settle", "cash", "upfront", "advance", "transfer"],
  approval: ["approve", "approval", "approved", "manager", "sign_off", "permission", "authorise", "authorize", "allowed", "allow"],
  bulk: ["bulk", "wholesale", "volume", "large", "big", "carton", "case"],
  limit: ["limit", "maximum", "max", "exceed", "cap", "most", "more", "above", "over", "beyond"],
  order: ["order", "purchase", "buy", "sale"],
  stop: ["stop", "hold", "block", "suspend", "freeze", "refuse"],
  receipt: ["receipt", "proof", "invoice_copy", "bill"],
  // Step 21: supplier terms (Stockroom Inventory).
  supplier: ["supplier", "vendor", "wholesaler", "distributor"],
  delivery: ["delivery", "deliver", "delivered", "arrive", "arrived", "shipment", "lead_time"],
  minimum: ["minimum", "smallest", "least", "min", "reach"],
};

/** Two-word phrases that mean one thing, joined before lookup. */
const PHRASES: [RegExp, string][] = [
  [/\bnew (customer|buyer|client)s?\b/g, "new_customer"],
  [/\bfirst[- ]time\b/g, "first_time"],
  [/\bfirst (order|purchase)s?\b/g, "first_order"],
  [/\bsend(s|ing)? (it |them )?back\b/g, "send_back"],
  [/\bmoney back\b/g, "money_back"],
  [/\btake (it |them )?back\b/g, "take_back"],
  // Paying later is both a payment and credit, so it lights up both.
  [/\bpay later\b/g, "pay credit"],
  [/\baccept(ed)? (it |them )?back\b/g, "take_back"],
  [/\bon credit\b/g, "credit"],
  [/\bsign[- ]off\b/g, "sign_off"],
  [/\bprice cut\b/g, "price_cut"],
  [/\blate payments?\b/g, "late_payment"],
  // "pay <supplier> late": mark the payment as late, but keep the supplier's name.
  [/\bpay\b(?=(?: \w+){0,3} late\b)/g, "late_payment"],
  [/\blead time\b/g, "lead_time"],
];

const STOP_WORDS = new Set(
  ("a an the is are was be been can could i we our us you your to of for in on at do does did may might " +
    "it its with and or what how if any my me that this who by from as there have has will would should " +
    "must not no so than then they them their he she his her get give gives given up per each all only " +
    "rule rules policy policies please want wants need tell know about one now when unless anything " +
    "someone special brand isnt still").split(" "),
);

/** Each word's concept, ready to look up. */
const CONCEPT_OF = new Map<string, string>(Object.entries(CONCEPTS).flatMap(([concept, words]) => words.map((w) => [w, concept] as [string, string])));

/** A light stemmer: enough that "returns", "returned" and "returning" meet. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** The concepts a text mentions, in order (repeats count). Exported so tests can show what it "sees". */
export function concepts(text: string): string[] {
  let t = text.toLowerCase().replace(/[’']/g, "");
  for (const [pattern, joined] of PHRASES) t = t.replace(pattern, joined);
  const words = t.split(/[^a-z_]+/).filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  return words.map((w) => CONCEPT_OF.get(w) ?? CONCEPT_OF.get(stem(w)) ?? stem(w));
}

/** FNV-1a: a small, fixed string hash, so a concept always lands on the same position. */
function position(concept: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < concept.length; i++) {
    hash ^= concept.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % EMBEDDING_DIMENSIONS;
}

/** One text's vector: a count per concept position, scaled to length 1. */
export function testVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const concept of concepts(text)) vector[position(concept)]! += 1;
  const length = Math.hypot(...vector);
  // A text with no concepts at all (only small words) still needs a valid
  // vector: a tiny constant one, close to nothing in particular.
  if (length === 0) return vector.map(() => 1 / Math.sqrt(EMBEDDING_DIMENSIONS) / 1000);
  return vector.map((n) => n / length);
}

export const testEmbedder: Embedder = {
  model: TEST_EMBEDDING_MODEL,
  async embed(texts) {
    return texts.map(testVector);
  },
};
