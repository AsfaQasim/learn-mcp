import { z } from "zod";

/**
 * Splits a policy document into passages: one passage per numbered rule, so a search can
 * cite "credit-terms, line 3" and the model can quote exactly one rule.
 *
 * Format (the files in db/policies/ follow it):
 *   # Title
 *   1. First rule.
 *   2. Second rule, which may continue
 *      on the next line.
 *
 * The rule's number is its line, so citations stay stable when a document is reloaded.
 * This file imports nothing from the Worker, so `npm run embed` and the eval use it too.
 */

export const DOCUMENT_MAX_CHARS = 8_000;
export const RULES_MAX = 30;
export const RULE_MAX_CHARS = 1_000;
export const TITLE_MAX_CHARS = 120;

/** A document's ID in a company: lowercase words joined by hyphens, as in the policy_documents CHECK. */
export const DocumentIdSchema = z
  .string()
  .regex(/^[a-z0-9-]{1,40}$/, "A document ID is 1 to 40 lowercase letters, digits or hyphens, for example credit-terms.");

export interface PolicyPassage {
  line: number;
  content: string;
}

export interface ParsedPolicy {
  title: string;
  passages: PolicyPassage[];
}

/** The document does not follow the format. The message tells the author what to fix. */
export class PolicyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyFormatError";
  }
}

export function splitPolicy(text: string, fallbackTitle?: string): ParsedPolicy {
  if (text.length > DOCUMENT_MAX_CHARS) {
    throw new PolicyFormatError(`The document is too large: ${text.length} characters, and the limit is ${DOCUMENT_MAX_CHARS}. Split it into smaller documents.`);
  }

  let title = "";
  const passages: PolicyPassage[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;

    const heading = /^#\s+(.+)$/.exec(line);
    if (heading && title === "" && passages.length === 0) {
      title = heading[1]!.trim();
      continue;
    }

    const rule = /^(\d{1,3})[.)]\s+(.+)$/.exec(line);
    if (rule) {
      const number = Number(rule[1]);
      if (number < 1) throw new PolicyFormatError("Rules are numbered from 1.");
      if (passages.some((p) => p.line === number)) throw new PolicyFormatError(`Rule ${number} appears twice.`);
      passages.push({ line: number, content: rule[2]!.trim() });
      continue;
    }

    const current = passages.at(-1);
    if (!current) {
      throw new PolicyFormatError('Each rule must start with its number, like "1. Customers may ...". Only a "# Title" line may come before rule 1.');
    }
    current.content = `${current.content} ${line}`;
  }

  title = title || fallbackTitle?.trim() || "";
  if (title === "") throw new PolicyFormatError('Give the document a title: a first line like "# Returns".');
  if (title.length > TITLE_MAX_CHARS) throw new PolicyFormatError(`The title is longer than ${TITLE_MAX_CHARS} characters.`);
  if (passages.length === 0) throw new PolicyFormatError('The document has no numbered rules. Write each rule on its own line, like "1. Customers may ...".');
  if (passages.length > RULES_MAX) throw new PolicyFormatError(`The document has ${passages.length} rules, and the limit is ${RULES_MAX}. Split it into smaller documents.`);
  const long = passages.find((p) => p.content.length > RULE_MAX_CHARS);
  if (long) throw new PolicyFormatError(`Rule ${long.line} is longer than ${RULE_MAX_CHARS} characters. Split it into shorter rules.`);

  return { title, passages };
}

/**
 * The text that is embedded for a passage: the title gives a short rule its topic
 * ("Returns: Opened products cannot be returned ..."). The stored content stays the rule alone.
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}
