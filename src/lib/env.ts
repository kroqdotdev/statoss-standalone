import { createHash } from "node:crypto";
import { bootSecret } from "./boot-secrets";

/**
 * What comes from the environment alone: addresses, credentials and what
 * the process needs before the database is open. Nothing here is required.
 * What can also be set in config.yaml or the dashboard is in settings.ts.
 */
function optional(name: string): string | undefined {
  const value = process.env[name];
  return value ? value : undefined;
}

/** A comma-separated list. */
function list(name: string): string[] {
  return (optional(name) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/**
 * At most this many messages a second through one account, or null for no
 * limit. A provider refuses mail above its rate (Amazon SES: 14 a second,
 * across every connection), so the two accounts' limits together stay under it.
 */
function perSecond(name: string): number | null {
  const n = Number(optional(name));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export const env = {
  get appUrl(): string {
    const saved = (globalThis as { __statossAddress?: () => string })
      .__statossAddress;
    return (this.givenAppUrl ?? (saved?.() || "http://localhost:3000")).replace(
      /\/+$/,
      "",
    );
  },
  /**
   * The server's address, when the environment names it; else it is the
   * address setting (settings.ts). The two older names are still read.
   */
  get givenAppUrl(): string | undefined {
    return (
      optional("APP_URL") ??
      optional("NEXT_PUBLIC_APP_URL") ??
      optional("BETTER_AUTH_URL")
    );
  },
  /** Host header that serves the app itself, e.g. "status.example.com". */
  get appHost(): string {
    return optional("APP_HOST") ?? new URL(this.appUrl).host;
  },
  /**
   * Whether a proxy in front writes X-Forwarded-For. The app serves plain
   * HTTP, so an https address means there is one; TRUST_PROXY says so for
   * any other server, or that there is none.
   */
  get trustProxy(): boolean {
    const said = optional("TRUST_PROXY");
    if (said !== undefined) return said === "1";
    return this.appUrl.startsWith("https://");
  },
  /** When set, <slug>.<rootDomain> serves that page. */
  get rootDomain(): string | undefined {
    return optional("ROOT_DOMAIN")?.toLowerCase();
  },
  get dbPath(): string {
    return optional("DB_PATH") ?? "./data/statoss.db";
  },
  /**
   * ClickHouse, which holds error events and logs; issues live here.
   * Unset, the errors pages say so and the sync jobs do nothing.
   */
  get clickhouseUrl(): string | undefined {
    return optional("CLICKHOUSE_URL")?.replace(/\/+$/, "");
  },
  /**
   * Where apps send errors and logs, when the intake is not reached at
   * this server's own address.
   */
  get intakeUrl(): string {
    return (optional("INTAKE_URL") ?? this.appUrl).replace(/\/+$/, "");
  },
  get clickhouseUser(): string {
    return optional("CLICKHOUSE_USER") ?? "statoss";
  },
  get clickhousePassword(): string {
    return optional("CLICKHOUSE_PASSWORD") ?? "";
  },
  get authSecret(): string {
    return bootSecret("BETTER_AUTH_SECRET");
  },
  get smtp() {
    const host = optional("SMTP_HOST");
    if (!host) return undefined;
    return {
      host,
      port: Number(optional("SMTP_PORT") ?? 465),
      // A mail server inside the network may ask for neither.
      user: optional("SMTP_USER"),
      pass: optional("SMTP_PASS"),
      // SMTP_TLS=0: a server on the same machine or network without TLS.
      plain: optional("SMTP_TLS") === "0",
      perSecond: perSecond("SMTP_PER_SECOND"),
    };
  },
  /**
   * Where mail to subscribers goes out: another account, or the same one on
   * connections and a rate of its own, so a run to a thousand subscribers
   * does not queue ahead of the owner's own down alerts. Unset, the main
   * SMTP account carries both.
   */
  get subscriberSmtp() {
    const host = optional("SUBSCRIBER_SMTP_HOST");
    if (!host) return undefined;
    return {
      host,
      port: Number(optional("SUBSCRIBER_SMTP_PORT") ?? 465),
      user: optional("SUBSCRIBER_SMTP_USER"),
      pass: optional("SUBSCRIBER_SMTP_PASS"),
      plain: optional("SUBSCRIBER_SMTP_TLS") === "0",
      perSecond: perSecond("SUBSCRIBER_SMTP_PER_SECOND"),
    };
  },
  /**
   * The Amazon SNS topics whose notices about sent mail are taken at
   * /api/ses/events, by ARN, comma-separated. Unset, the route answers 404.
   */
  get sesEventTopics(): string[] {
    return list("SES_EVENT_TOPICS");
  },
  /**
   * The address mail is sent from. Without one, a name at the host this
   * server is reached on, which most mail servers refuse: set it.
   */
  get mailFrom(): string {
    return optional("MAIL_FROM") ?? `statoss@${new URL(this.appUrl).hostname}`;
  },
  /** Account mail, when it goes out from an address of its own. */
  get mailFromNoreply(): string {
    return optional("MAIL_FROM_NOREPLY") ?? this.mailFrom;
  },
  /** Alerts and notices to subscribers, likewise. */
  get mailFromAlerts(): string {
    return optional("MAIL_FROM_ALERTS") ?? this.mailFrom;
  },
  get google() {
    const clientId = optional("GOOGLE_CLIENT_ID");
    const clientSecret = optional("GOOGLE_CLIENT_SECRET");
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
  },
  /**
   * The people who look after this server, by address (src/lib/admin.ts).
   * Unset, it is whoever made the first account.
   */
  get adminEmails(): string[] {
    return list("ADMIN_EMAILS").map((e) => e.toLowerCase());
  },
  /** What probers show to be handed work. */
  get proberSecret(): string {
    return bootSecret("PROBER_SECRET");
  },
  /** The region of this server and of probers that do not say theirs. */
  get homeRegion(): string {
    return optional("HOME_REGION") ?? "Europe";
  },
  /** What this server is called among the check locations. */
  get homeLabel(): string {
    return optional("HOME_LABEL") ?? "This server";
  },
  /** Probers that only stand in where a region is short of one. */
  get proberSpares(): string[] {
    return list("PROBER_SPARES");
  },
  /**
   * A Fly.io token, for starting and stopping probers from the dashboard
   * (src/lib/fly-places.ts). Unset, the screen shows the commands instead.
   */
  get flyApiToken(): string | undefined {
    return optional("FLY_API_TOKEN");
  },
  /** The Fly.io organization the probers' app is made in. */
  get flyOrg(): string {
    return optional("FLY_ORG") ?? "personal";
  },
  /** The image a prober started on Fly.io runs. */
  get proberImage(): string {
    return (
      optional("PROBER_IMAGE") ?? "ghcr.io/kroqdotdev/statoss-prober:latest"
    );
  },
  /**
   * The Fly.io app the probers run in. App names are shared by everyone on
   * Fly.io, so without one the name is made from this server's secret.
   */
  get flyProberApp(): string {
    return (
      optional("FLY_PROBER_APP") ??
      `statoss-prober-${createHash("sha256").update(this.proberSecret).digest("hex").slice(0, 10)}`
    );
  },
  /**
   * The name of the prober running on this same box, when there is one.
   * Confirmations are never asked of it (it would be a second opinion from
   * the same network), and with CHECKS_VIA_PROBER it runs the checks the
   * scheduler would otherwise run in this process.
   */
  get proberName(): string | undefined {
    const name = optional("PROBER_NAME")?.trim();
    return name ? name : undefined;
  },
  /**
   * Hand every check to this box's own prober instead of running it in
   * the web process, whose event loop also renders pages. Needs
   * PROBER_NAME; a check the prober does not answer in time runs here.
   */
  get checksViaProber(): boolean {
    return (
      optional("CHECKS_VIA_PROBER") === "1" && this.proberName !== undefined
    );
  },
  /** The bearer token version 0.x took at a page's /deploys. */
  get deployToken(): string | undefined {
    return optional("DEPLOY_TOKEN");
  },
  /**
   * Prober names in the order they should be asked, first choice first.
   * With several locations polling, a job is held for the best one online
   * for a moment before any other may take it. Unlisted names come last.
   */
  get proberPriority(): string[] {
    return list("PROBER_PRIORITY");
  },
  /**
   * What visitors see a check location called, as `name=Label` pairs:
   * "office=Aarhus, Denmark,iad=Virginia, USA". A prober's
   * name is often a host or a provider; the label is the place, and may
   * hold a comma of its own: a pair starts at a comma only when a `name=`
   * follows it. Unlisted names show as they are.
   */
  get locationLabels(): Map<string, string> {
    const labels = new Map<string, string>();
    const pairs = (optional("LOCATION_LABELS") ?? "").split(/,(?=[^,=]*=)/);
    for (const pair of pairs) {
      const i = pair.indexOf("=");
      if (i <= 0) continue;
      const name = pair.slice(0, i).trim();
      const label = pair.slice(i + 1).trim();
      if (name && label) labels.set(name, label);
    }
    return labels;
  },
  /**
   * Cloudflare Turnstile, the check that a person is filling in the forms
   * that send mail to an address they type: sign-up, password reset, the
   * link sent again, and a status page's subscribe box. Unset: no check.
   */
  get turnstile(): { siteKey: string; secretKey: string } | undefined {
    const siteKey = optional("TURNSTILE_SITE_KEY");
    const secretKey = optional("TURNSTILE_SECRET_KEY");
    return siteKey && secretKey ? { siteKey, secretKey } : undefined;
  },
  /**
   * Origins of identity providers on a private network that single
   * sign-on may reach, comma separated. Public ones need nothing here.
   */
  get ssoTrustedOrigins(): string[] {
    return list("SSO_TRUSTED_ORIGINS");
  },
  /**
   * Turns on drafted incident updates and post-mortems. The key is an
   * OpenRouter key; DRAFT_MODEL picks the model that writes them.
   */
  get drafts() {
    const apiKey = optional("OPENROUTER_API_KEY");
    if (!apiKey) return undefined;
    return {
      apiKey,
      model: optional("DRAFT_MODEL") ?? "xiaomi/mimo-v2.6-flash",
    };
  },
  /** Proxies further out than the one in front, as addresses or ranges. */
  get trustedProxies(): string[] {
    return list("TRUSTED_PROXIES");
  },
  /**
   * A copy that only shows status pages, for a second server with a copy
   * of the database: no scheduler, no sign-in, no dashboard, no writes.
   */
  get readOnly(): boolean {
    return optional("READ_ONLY") === "1";
  },
  /** The commit the running image was built from, set by the deploy. */
  get buildSha(): string | undefined {
    return optional("BUILD_SHA");
  },
  /** The release tag the running image was built from, set by the deploy. */
  get buildRelease(): string | undefined {
    return optional("BUILD_RELEASE");
  },
  /**
   * The Slack app behind "Add to Slack" on public pages. It asks for the
   * incoming-webhook scope only; its redirect URL is <app>/api/slack/callback.
   */
  get slack() {
    const clientId = optional("SLACK_CLIENT_ID");
    const clientSecret = optional("SLACK_CLIENT_SECRET");
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
  },
  /**
   * Where Slack's consent screen and API are. Only the browser journeys
   * point it elsewhere, at a stand-in for Slack; leave it unset.
   */
  get slackApiUrl(): string {
    return (optional("SLACK_API_URL") ?? "https://slack.com").replace(
      /\/$/,
      "",
    );
  },
  /**
   * The Slack app's signing secret, which proves a button press came from
   * Slack. Without it, alerts in Slack carry no buttons.
   */
  get slackSigningSecret(): string | undefined {
    return optional("SLACK_SIGNING_SECRET");
  },
  /**
   * PagerDuty's and Opsgenie's REST APIs, read by the on-call importer.
   * Only the browser journeys point them elsewhere, at a stand-in.
   */
  pagerdutyApiUrl(eu: boolean): string {
    return (
      optional("PAGERDUTY_API_URL") ??
      (eu ? "https://api.eu.pagerduty.com" : "https://api.pagerduty.com")
    ).replace(/\/$/, "");
  },
  opsgenieApiUrl(eu: boolean): string {
    return (
      optional("OPSGENIE_API_URL") ??
      (eu ? "https://api.eu.opsgenie.com" : "https://api.opsgenie.com")
    ).replace(/\/$/, "");
  },
  /**
   * The Discord app behind "Add to Discord" on public pages. It asks for
   * the webhook.incoming scope only; its redirect is <app>/api/discord/callback.
   */
  get discord() {
    const clientId = optional("DISCORD_CLIENT_ID");
    const clientSecret = optional("DISCORD_CLIENT_SECRET");
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
  },
  /**
   * Where Discord's consent screen, API and webhooks are. Only the browser
   * journeys point it elsewhere, at a stand-in for Discord; leave it
   * unset.
   */
  get discordApiUrl(): string {
    return (optional("DISCORD_API_URL") ?? "https://discord.com").replace(
      /\/$/,
      "",
    );
  },
  /**
   * Where Telegram's Bot API is. Only the browser journeys point it
   * elsewhere, at a stand-in; leave it unset.
   */
  get telegramApiUrl(): string {
    return (optional("TELEGRAM_API_URL") ?? "https://api.telegram.org").replace(
      /\/$/,
      "",
    );
  },
  /**
   * Where Pushover's API is. Only the browser journeys point it elsewhere,
   * at a stand-in; leave it unset.
   */
  get pushoverApiUrl(): string {
    return (optional("PUSHOVER_API_URL") ?? "https://api.pushover.net").replace(
      /\/$/,
      "",
    );
  },
  /**
   * Where Teams workflows are besides Microsoft's own hosts: an address
   * under `<this>/workflows/` counts as one. Only the browser journeys set
   * it, to their stand-in.
   */
  get teamsApiUrl(): string | undefined {
    return optional("TEAMS_API_URL")?.replace(/\/$/, "");
  },
  get github() {
    const clientId = optional("GITHUB_CLIENT_ID");
    const clientSecret = optional("GITHUB_CLIENT_SECRET");
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
  },
};
