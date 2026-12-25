import type { FooterLink } from "@/db/schema";

/** Where "Powered by StatOSS" leads: the project, which anyone can run. */
const PROJECT_URL = "https://github.com/kroqdotdev/statoss-standalone";

/**
 * The end of a status page's footer: the owner's own links, then the
 * credit when the page and the server both keep it.
 */
export function FootLinks({
  links,
  poweredBy,
}: {
  links: FooterLink[];
  poweredBy: boolean;
}) {
  if (links.length === 0 && !poweredBy) return null;
  return (
    <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
      {links.map((link) => (
        <a
          key={`${link.label}\0${link.url}`}
          href={link.url}
          className="hover:text-ink"
        >
          {link.label}
        </a>
      ))}
      {poweredBy && (
        <a href={PROJECT_URL} className="hover:text-ink">
          Powered by StatOSS
        </a>
      )}
    </p>
  );
}
