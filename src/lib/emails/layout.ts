import { env } from "@/lib/env";
import { setting } from "@/lib/settings";

/*
 * The site's paper and ink. A StatOSS mail presses in the brand plum; a
 * status page's mail in ink, as its page does when no accent is set.
 */
const PAPER = "#f5f5f2";
const INK = "#161715";
const MUTED = "#5c5f59";
const PLUM = "#6b2d5c";
const PLUM_INK = "#fbf5f9";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Whose mail it is, at the top: a status page's name and logo on what its
 * subscribers get, the server's own name on everything else.
 */
export interface EmailBrand {
  name: string;
  /** A PNG, JPEG or GIF the mail can show; other images do not load everywhere. */
  logoUrl: string | null;
}

function masthead(brand: EmailBrand | undefined): string {
  if (!brand)
    return `<p style="margin:0 0 24px;font-size:14px;color:${MUTED}"><img src="${env.appUrl}/images/statoss-mark-64.png" width="20" height="20" alt="" style="vertical-align:-5px;margin-right:8px;border-radius:4px">${escapeHtml(setting("appName"))}</p>`;
  if (brand.logoUrl)
    return `<p style="margin:0 0 24px"><img src="${escapeHtml(brand.logoUrl)}" height="32" alt="${escapeHtml(brand.name)}" style="height:32px;max-width:200px;width:auto"></p>`;
  return `<p style="margin:0 0 24px;font-size:15px;font-weight:600;color:${INK}">${escapeHtml(brand.name)}</p>`;
}

/**
 * A plain email: one heading, a few paragraphs, an optional list, and at
 * most one link. The text version is the same words without markup, and
 * every email has both.
 */
export function renderEmail(parts: {
  heading: string;
  paragraphs: string[];
  /** Short lines after the paragraphs, one item each. */
  list?: string[];
  /** Paragraphs after the list. */
  after?: string[];
  action?: { label: string; url: string };
  /** Plain links under the button: the other things the reader can do. */
  links?: Array<{ label: string; url: string }>;
  /** A question with a link for each answer, after the rest: "How did we do?" */
  choices?: {
    question: string;
    options: Array<{ label: string; url: string }>;
  };
  footer?: string;
  /** Where a subscriber picks what they get, as a link after the footer. */
  manage?: string;
  /** A subscriber's own unsubscribe address, as a link after the footer. */
  unsubscribe?: string;
  brand?: EmailBrand;
}): { text: string; html: string } {
  const text = [
    parts.heading,
    "",
    ...parts.paragraphs.flatMap((p) => [p, ""]),
    ...(parts.list && parts.list.length > 0
      ? [...parts.list.map((l) => `- ${l}`), ""]
      : []),
    ...(parts.after ?? []).flatMap((p) => [p, ""]),
    ...(parts.action ? [`${parts.action.label}: ${parts.action.url}`, ""] : []),
    ...(parts.links && parts.links.length > 0
      ? [...parts.links.map((l) => `${l.label}: ${l.url}`), ""]
      : []),
    ...(parts.choices
      ? [
          parts.choices.question,
          ...parts.choices.options.map((o) => `${o.label}: ${o.url}`),
          "",
        ]
      : []),
    ...(parts.footer || parts.unsubscribe
      ? [
          [
            parts.footer,
            parts.unsubscribe && `Unsubscribe: ${parts.unsubscribe}`,
          ]
            .filter(Boolean)
            .join(" "),
        ]
      : []),
    ...(parts.manage ? [`Change what you get: ${parts.manage}`] : []),
  ]
    .join("\n")
    .trimEnd();

  const fill = parts.brand ? INK : PLUM;
  const fillInk = parts.brand ? PAPER : PLUM_INK;
  const html = `<!doctype html>
<html lang="en">
<body style="margin:0;padding:32px 20px;background:${PAPER};color:${INK};font:16px/1.55 -apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:32rem;margin:0 auto">
    ${masthead(parts.brand)}
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;font-weight:600">${escapeHtml(parts.heading)}</h1>
    ${parts.paragraphs.map((p) => `<p style="margin:0 0 16px">${escapeHtml(p)}</p>`).join("\n    ")}
    ${
      parts.list && parts.list.length > 0
        ? `<ul style="margin:0 0 16px;padding-left:20px">${parts.list.map((l) => `<li style="margin:0 0 4px">${escapeHtml(l)}</li>`).join("")}</ul>`
        : ""
    }
    ${(parts.after ?? []).map((p) => `<p style="margin:0 0 16px">${escapeHtml(p)}</p>`).join("\n    ")}
    ${
      parts.action
        ? `<p style="margin:24px 0"><a href="${escapeHtml(parts.action.url)}" style="display:inline-block;padding:10px 16px;background:${fill};color:${fillInk};text-decoration:none;border-radius:4px">${escapeHtml(parts.action.label)}</a></p>
    <p style="margin:0 0 16px;font-size:13px;color:${MUTED}">Or open this address: ${escapeHtml(parts.action.url)}</p>`
        : ""
    }
    ${
      parts.links && parts.links.length > 0
        ? `<p style="margin:0 0 16px">${parts.links
            .map(
              (l) =>
                `<a href="${escapeHtml(l.url)}" style="color:${INK};margin-right:16px">${escapeHtml(l.label)}</a>`,
            )
            .join("")}</p>`
        : ""
    }
    ${
      parts.choices
        ? `<p style="margin:28px 0 8px;font-size:15px">${escapeHtml(parts.choices.question)}</p>
    <p style="margin:0 0 16px">${parts.choices.options
      .map(
        (o) =>
          `<a href="${escapeHtml(o.url)}" style="display:inline-block;margin:0 8px 8px 0;padding:8px 14px;border:1px solid ${MUTED};color:${INK};text-decoration:none;border-radius:4px">${escapeHtml(o.label)}</a>`,
      )
      .join("")}</p>`
        : ""
    }
    ${
      parts.footer || parts.unsubscribe
        ? `<p style="margin:32px 0 0;font-size:13px;color:${MUTED}">${[
            parts.footer && escapeHtml(parts.footer),
            parts.manage &&
              `<a href="${escapeHtml(parts.manage)}" style="color:${MUTED}">Change what you get</a>`,
            parts.unsubscribe &&
              `<a href="${escapeHtml(parts.unsubscribe)}" style="color:${MUTED}">Unsubscribe</a>`,
          ]
            .filter(Boolean)
            .join(" ")}</p>`
        : ""
    }
  </div>
</body>
</html>`;
  return { text, html };
}
