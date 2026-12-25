import { parseCsv } from "./csv-parse";
import { EMAIL_SHAPE } from "./email-shape";

/*
 * The addresses in a paste of subscribers from another tool. Read in the
 * browser before anything is sent, so only the addresses travel (a whole
 * export can be past what a form may post), and again on the server.
 */

/** The most addresses one import reads. */
export const IMPORT_MAX = 20_000;

/** The addresses in a paste, as the page keeps them, and how many lines were not one. */
export function readAddresses(text: string): {
  addresses: string[];
  invalid: number;
} {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = lines[0]?.toLowerCase() ?? "";
  let candidates: string[];
  // A header row names the email column, one column or several.
  if (/e-?mail/.test(header) && !header.includes("@")) {
    const rows = parseCsv(text);
    const column = (rows[0] ?? []).findIndex((h) =>
      /e-?mail/.test(h.trim().toLowerCase()),
    );
    candidates = column < 0 ? [] : rows.slice(1).map((r) => r[column] ?? "");
  } else {
    candidates = text.split(/[\s,;]+/);
  }
  const seen = new Set<string>();
  let invalid = 0;
  for (const raw of candidates) {
    const address = raw
      .trim()
      .replace(/^mailto:/i, "")
      .replace(/^[<"']+|[>"']+$/g, "")
      .toLowerCase();
    if (!address) continue;
    if (!EMAIL_SHAPE.test(address) || address.length > 254) {
      invalid++;
      continue;
    }
    seen.add(address);
  }
  return { addresses: [...seen], invalid };
}
