import { randomInt } from "node:crypto";
import { normalizeSlug } from "./slug";

/** No i, l, o, 0 or 1, so the tail reads the same in every font. */
const TAIL_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const TAIL_LENGTH = 4;

export function randomTail(): string {
  let tail = "";
  for (let i = 0; i < TAIL_LENGTH; i++)
    tail += TAIL_ALPHABET[randomInt(TAIL_ALPHABET.length)];
  return tail;
}

/**
 * An assigned address: the page name as a label, plus a short random tail.
 * "Northwind" becomes northwind-k3f9. Readable, and nobody can take a bare
 * brand name on our domain.
 */
export function generateSlug(name: string): string {
  const base = normalizeSlug(name).slice(0, 40 - TAIL_LENGTH - 1) || "page";
  return `${base.replace(/-+$/, "")}-${randomTail()}`;
}
