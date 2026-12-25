import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage, type StatusPage } from "@/db/schema";
import type { Fail } from "./page-ops";
import { domainProblem, normalizeDomain } from "./pages";

/**
 * A page's own domain: saving it and taking it off, shared by the
 * dashboard's actions, the API and config.yaml. Whoever has an account here
 * looks after the server's DNS too, so nothing is proven: a saved name is
 * served from the next request on, and the reverse proxy asks
 * /api/domains/ask before it gets a certificate for it. The caller audits.
 */

const fail = (error: string, code: Fail["code"] = "bad_request"): Fail => ({
  error,
  code,
});

/** Stores a page's hostname, unless another page has it. */
export function saveCustomDomain(
  page: Pick<StatusPage, "id" | "customDomain">,
  input: string,
): Fail | { domain: string; detail: string } {
  const domain = normalizeDomain(input);
  // Removal is its own button, with a confirmation; an emptied field is a slip.
  if (domain === "") return fail("Enter a hostname.");
  const problem = domainProblem(domain);
  if (problem) return fail(problem);
  const db = getDrizzle();
  const other = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(eq(statusPage.customDomain, domain))
    .get();
  if (other && other.id !== page.id)
    return fail("That domain is already on another page.", "conflict");
  if (page.customDomain !== domain)
    db.update(statusPage)
      .set({ customDomain: domain })
      .where(eq(statusPage.id, page.id))
      .run();
  return {
    domain,
    detail:
      page.customDomain && page.customDomain !== domain
        ? `domain ${page.customDomain} to ${domain}`
        : `domain ${domain}`,
  };
}

/** The line the audit log keeps for a domain taken off. */
export function removedDomainDetail(page: Pick<StatusPage, "customDomain">) {
  return page.customDomain
    ? `domain ${page.customDomain} removed`
    : "domain removed";
}

/** Takes the domain off the page. The hostname is free for another page after. */
export function removeCustomDomain(pageId: string): void {
  getDrizzle()
    .update(statusPage)
    .set({ customDomain: null })
    .where(eq(statusPage.id, pageId))
    .run();
}

/** How the API says where a page's domain stands. */
export interface DomainView {
  domain: string | null;
  /** Whether the page is served there. */
  live: boolean;
}

export function domainView(page: Pick<StatusPage, "customDomain">): DomainView {
  return { domain: page.customDomain, live: page.customDomain !== null };
}
