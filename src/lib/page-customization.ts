import type { FooterLink } from "@/db/schema";

/**
 * A page's own CSS and footer links, as the dashboard and the API take
 * them. The public page puts the CSS in a style element of its own after
 * the page's, and the links in its footer.
 */

export const CUSTOM_CSS_MAX = 20_000;
export const FOOTER_LINKS_MAX = 5;
export const FOOTER_LABEL_MAX = 40;
const URL_MAX = 500;

/**
 * The CSS as stored, null for none, or why it is refused. A style
 * element ends at the first "</style", so no "<" is taken at all: CSS has
 * no use for one outside a string, and there it can be written \3c.
 */
export function readCustomCss(
  given: string,
): { value: string | null } | { error: string } {
  const css = given.replace(/\r\n?/g, "\n").trim();
  if (css === "") return { value: null };
  if (css.length > CUSTOM_CSS_MAX)
    return {
      error: `Custom CSS can be ${CUSTOM_CSS_MAX.toLocaleString("en-US")} characters at most.`,
    };
  if (css.includes("<"))
    return {
      error:
        'Custom CSS cannot contain "<". In a CSS string, write \\3c instead.',
    };
  return { value: css };
}

/** Whether an address can be a footer link: http, https or mailto. */
function linkProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${url} is not a full address. Start it with https://.`;
  }
  if (!["http:", "https:", "mailto:"].includes(parsed.protocol))
    return `${url} has to start with https://, http:// or mailto:.`;
  return null;
}

/**
 * The links as stored, in order, or why they are refused. A row with
 * neither a label nor an address is skipped; one with only one of them is
 * a mistake.
 */
export function readFooterLinks(
  rows: Array<{ label: string; url: string }>,
): { value: FooterLink[] } | { error: string } {
  const links: FooterLink[] = [];
  for (const row of rows) {
    const label = row.label.trim();
    const url = row.url.trim();
    if (label === "" && url === "") continue;
    if (label === "") return { error: `Give the link to ${url} a label too.` };
    if (url === "")
      return { error: `Give the link "${label}" an address too.` };
    if (label.length > FOOTER_LABEL_MAX)
      return {
        error: `A link's label can be ${FOOTER_LABEL_MAX} characters at most.`,
      };
    if (url.length > URL_MAX)
      return {
        error: `A link's address can be ${URL_MAX} characters at most.`,
      };
    const problem = linkProblem(url);
    if (problem) return { error: problem };
    links.push({ label, url });
  }
  if (links.length > FOOTER_LINKS_MAX)
    return { error: `A footer can have ${FOOTER_LINKS_MAX} links at most.` };
  return { value: links };
}
