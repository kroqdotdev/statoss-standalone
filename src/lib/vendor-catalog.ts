/**
 * The vendors offered by name when a component is pointed at a vendor's
 * status page, and how a typed address is stored. No imports, so the form
 * can carry the list to the browser.
 */

/** Vendors whose pages were checked to answer in the Statuspage format, 21 Sep 2026. */
export const VENDORS: Array<{ name: string; url: string }> = [
  { name: "Airtable", url: "https://status.airtable.com" },
  { name: "Akamai (Linode)", url: "https://status.linode.com" },
  { name: "Amplitude", url: "https://status.amplitude.com" },
  { name: "Asana", url: "https://status.asana.com" },
  { name: "Bitbucket", url: "https://bitbucket.status.atlassian.com" },
  { name: "Box", url: "https://status.box.com" },
  { name: "Brevo", url: "https://status.brevo.com" },
  { name: "Bunny.net", url: "https://status.bunny.net" },
  { name: "Calendly", url: "https://calendlystatus.com" },
  { name: "CircleCI", url: "https://status.circleci.com" },
  { name: "Claude", url: "https://status.claude.com" },
  { name: "Clerk", url: "https://status.clerk.com" },
  { name: "Cloudflare", url: "https://www.cloudflarestatus.com" },
  { name: "Coinbase", url: "https://status.coinbase.com" },
  { name: "Contentful", url: "https://www.contentfulstatus.com" },
  { name: "Datadog", url: "https://status.datadoghq.com" },
  { name: "DigitalOcean", url: "https://status.digitalocean.com" },
  { name: "Discord", url: "https://discordstatus.com" },
  { name: "Docker", url: "https://www.dockerstatus.com" },
  { name: "Dropbox", url: "https://status.dropbox.com" },
  { name: "Elastic Cloud", url: "https://status.elastic.co" },
  { name: "Expo", url: "https://status.expo.dev" },
  { name: "Figma", url: "https://status.figma.com" },
  { name: "Fly.io", url: "https://status.flyio.net" },
  { name: "GitHub", url: "https://www.githubstatus.com" },
  { name: "GitLab", url: "https://status.gitlab.com" },
  { name: "Heroku", url: "https://status.heroku.com" },
  { name: "HubSpot", url: "https://status.hubspot.com" },
  { name: "Jira", url: "https://jira-software.status.atlassian.com" },
  { name: "Koyeb", url: "https://status.koyeb.com" },
  { name: "LaunchDarkly", url: "https://status.launchdarkly.com" },
  { name: "Linear", url: "https://linearstatus.com" },
  { name: "Loom", url: "https://loom.status.atlassian.com" },
  { name: "Mailgun", url: "https://status.mailgun.com" },
  { name: "Mapbox", url: "https://status.mapbox.com" },
  { name: "Mixpanel", url: "https://www.mixpanelstatus.com" },
  { name: "MongoDB Atlas", url: "https://status.mongodb.com" },
  { name: "Neon", url: "https://neonstatus.com" },
  { name: "Netlify", url: "https://www.netlifystatus.com" },
  { name: "New Relic", url: "https://status.newrelic.com" },
  { name: "Notion", url: "https://www.notion-status.com" },
  { name: "npm", url: "https://status.npmjs.org" },
  { name: "OpenAI", url: "https://status.openai.com" },
  { name: "Paddle", url: "https://paddlestatus.com" },
  { name: "Plaid", url: "https://status.plaid.com" },
  { name: "PlanetScale", url: "https://www.planetscalestatus.com" },
  { name: "Polar", url: "https://status.polar.sh" },
  { name: "Postmark", url: "https://status.postmarkapp.com" },
  { name: "Pusher", url: "https://status.pusher.com" },
  { name: "PyPI", url: "https://status.python.org" },
  { name: "Reddit", url: "https://www.redditstatus.com" },
  { name: "Render", url: "https://status.render.com" },
  { name: "Resend", url: "https://resend-status.com" },
  { name: "Scaleway", url: "https://status.scaleway.com" },
  { name: "Segment", url: "https://status.segment.com" },
  { name: "Sentry", url: "https://status.sentry.io" },
  { name: "Shopify", url: "https://www.shopifystatus.com" },
  { name: "Slack", url: "https://status.slack.com" },
  { name: "Snowflake", url: "https://status.snowflake.com" },
  { name: "Stripe", url: "https://www.stripestatus.com" },
  { name: "Supabase", url: "https://status.supabase.com" },
  { name: "Turso", url: "https://status.turso.tech" },
  { name: "Twilio and SendGrid", url: "https://status.twilio.com" },
  { name: "Twitch", url: "https://status.twitch.com" },
  { name: "Typeform", url: "https://status.typeform.com" },
  { name: "Upstash", url: "https://status.upstash.com" },
  { name: "Vercel", url: "https://www.vercel-status.com" },
  { name: "Webflow", url: "https://status.webflow.com" },
  { name: "Zed", url: "https://status.zed.dev" },
  { name: "Zoom", url: "https://www.zoomstatus.com" },
];

/**
 * Status pages that are only a shell, by host, and the address their feed
 * is read from: status.stripe.com is Statuspage at www.stripestatus.com.
 */
const MOVED: Record<string, string> = {
  "status.stripe.com": "https://www.stripestatus.com",
};

/**
 * The address as stored: https, no path beyond what was typed, no query,
 * no trailing slash. Null when it is not a web address.
 */
export function normalizeVendorUrl(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  const known = VENDORS.find(
    (v) => v.name.toLowerCase() === trimmed.toLowerCase(),
  );
  if (known) return known.url;
  let url: URL;
  try {
    url = new URL(
      /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
    );
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname.includes(".")) return null;
  // A page whose feed lives on another host is stored as that host.
  const moved = MOVED[url.hostname.toLowerCase()];
  if (moved) return moved;
  // Someone who pastes the API address means the page it belongs to.
  const path = url.pathname
    .replace(
      /\/(api\/v2\/summary\.json|summary\.json|status\.json|index\.json|api\/v4\/current-status|api\/v2\.0\.0\/current|api\/v1\/status)$/i,
      "",
    )
    .replace(/\/+$/, "");
  return `https://${url.host}${path}`.slice(0, 300);
}

/** What the vendor is called before its page has been read. */
export function vendorName(url: string, stored?: string | null): string {
  const known = VENDORS.find((v) => v.url === url);
  if (known) return known.name;
  // "Acme Status" is the page; the vendor is Acme.
  const own = stored?.replace(/\s+status(\s+page)?$/i, "").trim();
  if (own) return own;
  try {
    return new URL(url).hostname.replace(/^(www|status)\./, "");
  } catch {
    return url;
  }
}

/**
 * A vendor's components collected under their groups, in the order the
 * groups first appear, with the ungrouped ones first. Vendors list
 * alphabetically across groups, so grouping by neighbour alone would give
 * hundreds of one-line headings.
 */
export function groupComponents<T extends { group?: string | null }>(
  components: T[],
): Array<{ group: string | null; items: T[] }> {
  const groups = new Map<string | null, T[]>();
  for (const c of components) {
    const key = c.group ?? null;
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
  }
  const out = [...groups.entries()].map(([group, items]) => ({ group, items }));
  const loose = out.findIndex((g) => g.group === null);
  if (loose > 0) out.unshift(...out.splice(loose, 1));
  return out;
}
