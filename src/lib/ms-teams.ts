import { env } from "./env";

/*
 * Microsoft Teams, shared by the page's channel subscribers and the
 * owner's alert destinations: which addresses are a Teams workflow, and
 * the Adaptive Card a workflow posts to its channel.
 */

/**
 * A Teams workflow's address (Power Automate, on Azure Logic Apps or a
 * Power Platform environment), an older Office 365 connector's, or one
 * under the journeys' stand-in (TEAMS_API_URL).
 */
export function isTeamsWebhook(url: URL): boolean {
  const standIn = env.teamsApiUrl;
  if (standIn && url.href.startsWith(`${standIn}/workflows/`)) return true;
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".logic.azure.com") || host.endsWith(".powerplatform.com"))
    return /\/workflows\//i.test(url.pathname);
  if (host.endsWith(".webhook.office.com"))
    return /^\/webhookb2\//i.test(url.pathname);
  return false;
}

/** The same for a pasted string: false for anything that is not a URL, or has a user or password in it. */
export function isTeamsWorkflowUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return isTeamsWebhook(url);
}

/** A message as one Adaptive Card, the form a Teams workflow posts. */
export function teamsMessage(
  title: string,
  paragraphs: string[],
  links: Array<[string, string]>,
): Record<string, unknown> {
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          // Text runs, not text blocks: a text block reads Markdown, and
          // the page's words are shown as written.
          body: [
            {
              type: "RichTextBlock",
              inlines: [
                {
                  type: "TextRun",
                  text: title,
                  weight: "Bolder",
                  size: "Medium",
                },
              ],
            },
            ...paragraphs.map((p) => ({
              type: "RichTextBlock",
              inlines: [{ type: "TextRun", text: p }],
            })),
          ],
          actions: links.map(([label, href]) => ({
            type: "Action.OpenUrl",
            title: label,
            url: href,
          })),
        },
      },
    ],
  };
}
