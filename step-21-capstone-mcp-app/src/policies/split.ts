// Splits a policy document into passages: ONE NUMBERED RULE PER PASSAGE.
//
// Policies are short lists of numbered rules, so one rule is the natural
// unit: small enough that its embedding means one thing, and its number is
// the citation ("Discounts, rule 3"). Lesson 19.16 measures the difference:
// one passage per rule finds the right rule in the top three for 10 of 10
// questions; whole documents as passages manage 7.
//
// The format, plain markdown:
//
//   # Discounts
//
//   1. A new customer's first order may get a discount of up to 15%.
//   2. ...
//
// Plain TypeScript with no Worker or Node imports: the embed script and the
// add_supplier_document tool split documents with exactly the same rules.

export interface PolicyRule {
  /** The rule's number, used as its line in citations. */
  line: number;
  content: string;
}

export interface SplitPolicy {
  title: string;
  rules: PolicyRule[];
}

/** Limits, so one document can't fill a model's context or the database. */
export const MAX_RULES = 50;
export const MAX_RULE_LENGTH = 1000;
export const MAX_DOCUMENT_LENGTH = 20_000;

export class PolicyFormatError extends Error {
  override name = "PolicyFormatError";
}

const RULE = /^(\d{1,3})[.)]\s+(.+)$/;

/**
 * Reads the title (the first "# " line) and the numbered rules. A line that
 * doesn't start with a number continues the rule above it. Fails with a
 * message that says what to fix: rules must be numbered 1, 2, 3, ... in
 * order, so the numbers people cite are the numbers stored.
 */
export function splitPolicy(markdown: string): SplitPolicy {
  if (markdown.length > MAX_DOCUMENT_LENGTH) {
    throw new PolicyFormatError(`The document is ${markdown.length} characters; the limit is ${MAX_DOCUMENT_LENGTH}. Split it into smaller documents.`);
  }
  let title = "";
  const rules: PolicyRule[] = [];
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (!title && line.startsWith("# ")) {
      title = line.slice(2).trim();
      continue;
    }
    const match = RULE.exec(line);
    if (match) {
      const number = Number(match[1]);
      if (number !== rules.length + 1) {
        throw new PolicyFormatError(`Rule ${number} comes after rule ${rules.length}. Number the rules 1, 2, 3, ... in order.`);
      }
      rules.push({ line: number, content: match[2]!.trim() });
    } else if (rules.length > 0) {
      // A wrapped rule: join it to the rule above.
      rules[rules.length - 1]!.content += ` ${line}`;
    } else {
      throw new PolicyFormatError(`"${line.slice(0, 60)}" comes before rule 1. Start with a "# Title" line, then numbered rules such as "1. ...".`);
    }
  }
  if (!title) throw new PolicyFormatError('The document has no title. Start it with a line such as "# Discounts".');
  if (rules.length === 0) throw new PolicyFormatError('The document has no numbered rules. Write each rule on its own line, such as "1. ...".');
  if (rules.length > MAX_RULES) throw new PolicyFormatError(`The document has ${rules.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  const long = rules.find((r) => r.content.length > MAX_RULE_LENGTH);
  if (long) throw new PolicyFormatError(`Rule ${long.line} is ${long.content.length} characters; the limit is ${MAX_RULE_LENGTH}. Split it into two rules.`);
  return { title, rules };
}
