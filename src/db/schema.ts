import { sql } from "drizzle-orm";
import {
  blob,
  customType,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { MARK_HUES } from "../lib/app-mark";
import { seal, unseal } from "../lib/secrets";

/**
 * Text sealed on the way into the database and unsealed on the way out
 * (src/lib/secrets.ts). An equality test on such a column never matches,
 * since every seal differs: compare after reading instead.
 */
const sealedText = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => seal(value),
  fromDriver: (value) => unseal(value),
});

/**
 * Text stored as given and unsealed on the way out when a writer sealed
 * it: a column that holds a secret in some rows only. A value that does
 * not open was typed that way (an address can look sealed) and is read as
 * it is; the key itself is checked at start (src/db/seal-secrets.ts).
 */
const unsealedText = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  fromDriver: (value) => {
    try {
      return unseal(value);
    } catch {
      return value;
    }
  },
});

// ---------------------------------------------------------------------------
// Accounts. These four tables are the shape better-auth expects.

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" })
    .default(false)
    .notNull(),
  image: text("image"),
  /** An authenticator app is set up (the two-factor plugin's field). */
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" })
    .default(false)
    .notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(unixepoch() * 1000)`)
    .notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .default(sql`(unixepoch() * 1000)`)
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * A person's authenticator app, as better-auth's two-factor plugin expects
 * it. The secret and the backup codes are encrypted with
 * BETTER_AUTH_SECRET by the plugin. Unverified until the first code from
 * the app is right.
 */
export const twoFactor = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verified: integer("verified", { mode: "boolean" }).default(true).notNull(),
    /** Wrong codes in a row; ten lock the account's codes for 15 minutes. */
    failedVerificationCount: integer("failed_verification_count")
      .default(0)
      .notNull(),
    lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("two_factor_user_id_idx").on(t.userId),
    index("two_factor_secret_idx").on(t.secret),
  ],
);

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The team the dashboard works in (the organization plugin's field). */
    activeOrganizationId: text("active_organization_id"),
  },
  (t) => [index("session_user_id_idx").on(t.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("account_user_id_idx").on(t.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);

// ---------------------------------------------------------------------------
// Teams, as better-auth's organization plugin expects them. Every account
// owns exactly one team, and the team's id is its owner's user id: pages,
// API keys, alert destinations and the drafts' daily count are keyed by
// it, in their user_id columns (named from before teams). Other people join
// as members.

export const TEAM_ROLES = ["owner", "admin", "member"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export const organization = sqliteTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  metadata: text("metadata"),
  /** Only people with two-factor sign-in can work in the team. */
  requireTwoFactor: integer("require_two_factor", { mode: "boolean" })
    .default(false)
    .notNull(),
});

export const member = sqliteTable(
  "member",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").default("member").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("member_organization_user_idx").on(t.organizationId, t.userId),
    index("member_user_id_idx").on(t.userId),
  ],
);

export const invitation = sqliteTable(
  "invitation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    status: text("status").default("pending").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("invitation_organization_id_idx").on(t.organizationId),
    index("invitation_email_idx").on(t.email),
  ],
);

/**
 * A team's audit log (src/lib/audit.ts): who did what, when and from which
 * address. Kept for the recordDays setting.
 */
export const auditEvent = sqliteTable(
  "audit_event",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    /** The person, while their account exists; the label stays. */
    actorId: text("actor_id").references(() => user.id, {
      onDelete: "set null",
    }),
    /** Their address, or an API key's name, as it was then. */
    actor: text("actor").notNull(),
    /** The address the request came from. */
    address: text("address"),
    /** What happened, such as "monitor.created" (AUDIT_ACTIONS). */
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    /** The thing's name as it was then. */
    targetLabel: text("target_label"),
    /** A few words more, such as the new role. */
    detail: text("detail"),
  },
  (t) => [index("audit_event_team_at_idx").on(t.teamId, t.at)],
);

/**
 * A link that lets a team's IT admin set up its single sign-on without a
 * StatOSS account (src/lib/sso-link.ts). Only the token's hash is kept; the
 * link works for 7 days, until the connection is turned on with it, or
 * until it is withdrawn or another is made. One open link per team.
 */
export const ssoSetupLink = sqliteTable("sso_setup_link", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  /** The owner or admin who made it; its setup acts in their name. */
  createdBy: text("created_by")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Who it was sent to, when it was mailed rather than copied. */
  sentTo: text("sent_to"),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
  revokedAt: integer("revoked_at"),
  createdAt: integer("created_at").notNull(),
});

/**
 * A team's single sign-on connection, as better-auth's SSO plugin expects
 * it, with our own fields after its. One per team. Its OIDC and SAML
 * settings hold the client secret and certificates, so they are sealed.
 */
export const ssoProvider = sqliteTable(
  "sso_provider",
  {
    id: text("id").primaryKey(),
    issuer: text("issuer").notNull(),
    oidcConfig: sealedText("oidc_config"),
    samlConfig: sealedText("saml_config"),
    /** Who set it up; kept when they leave. */
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    providerId: text("provider_id").notNull().unique(),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    /** The email domain it signs in, proven by a DNS record. */
    domain: text("domain").notNull(),
    domainVerified: integer("domain_verified", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** Pending until a test sign-in went through and it was turned on. */
    status: text("status", { enum: ["pending", "active"] })
      .default("pending")
      .notNull(),
    /** entra, okta, google, saml or oidc: which guide the setup showed. */
    kind: text("kind").default("saml").notNull(),
    /** The domain's people cannot sign in any other way. */
    requireSso: integer("require_sso", { mode: "boolean" })
      .default(false)
      .notNull(),
    activatedAt: integer("activated_at", { mode: "timestamp_ms" }),
    activatedBy: text("activated_by"),
    /** When the IdP's SAML signing certificate expires, and the last warning sent (30 or 7 days). */
    certExpiresAt: integer("cert_expires_at", { mode: "timestamp_ms" }),
    certWarnedDays: integer("cert_warned_days"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [uniqueIndex("sso_provider_organization_idx").on(t.organizationId)],
);

export type Organization = typeof organization.$inferSelect;
export type Member = typeof member.$inferSelect;

/** What a monitor can be. "component" has no check: its state is set by hand. */
export const MONITOR_TYPES = [
  "http",
  "tcp",
  "dns",
  "ping",
  "certificate",
  "domain",
  "heartbeat",
  "component",
] as const;
export type MonitorType = (typeof MONITOR_TYPES)[number];

// ---------------------------------------------------------------------------
// Projects. A project is one product a team runs: its status pages (with
// their monitors) and its apps (with their errors and logs). Every page and
// every app belongs to one (src/lib/projects.ts).

export const project = sqliteTable(
  "project",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Unique in the team; how the API and MCP name it. */
    slug: text("slug").notNull(),
    /** The hue of its mark and of its apps' marks. */
    hue: text("hue", { enum: MARK_HUES }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("project_team_slug_idx").on(t.teamId, t.slug)],
);

export type Project = typeof project.$inferSelect;

// ---------------------------------------------------------------------------
// Status pages. One team owns many pages (user_id is the team's id, see
// Teams above), one page has many monitors, one monitor has many checks and
// exactly one current state.

export interface FooterLink {
  label: string;
  url: string;
}

export const statusPage = sqliteTable(
  "status_page",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * The project it belongs to. Null only between a row made by older
     * code and the next start, which gives it one (ensureProjects). A
     * project is removed only once nothing is left in it.
     */
    projectId: text("project_id").references(() => project.id),
    /** Shown in the headline: "<name> is up." */
    name: text("name").notNull(),
    /** Public path /s/<slug>, and <slug>.<root domain> when configured. */
    slug: text("slug").notNull(),
    /** A hostname the owner points at this server, served as soon as it is saved. */
    customDomain: text("custom_domain"),
    alertsEnabled: integer("alerts_enabled", { mode: "boolean" })
      .default(true)
      .notNull(),
    /**
     * Whether alerts go to the account's own address. The page's other
     * destinations are the account's, ticked in page_alert_destination.
     */
    alertOwnerEmail: integer("alert_owner_email", { mode: "boolean" })
      .default(true)
      .notNull(),
    /** Minutes between repeat notices while a monitor stays down. 0 is off. */
    repeatAlertMinutes: integer("repeat_alert_minutes").default(0).notNull(),
    /**
     * Minutes a monitor down from one region, while others get through,
     * waits before it is called down: the alert and the automatic incident
     * wait, the region's lane does not. Two regions or more are down at
     * once. 0 is at once.
     */
    regionHoldMinutes: integer("region_hold_minutes").default(5).notNull(),
    /**
     * On-call: the escalation policy that pages people for this page's
     * alerts, its monitors' and its sources' that follow it. Null pages
     * nobody. No foreign key, so adding it does not rebuild the table; a
     * removed policy is cleared by the code that removes it.
     */
    escalationPolicyId: text("escalation_policy_id"),
    /**
     * On-call: minutes an acknowledgement lasts on this page's alerts before
     * the alert is put back and paged again while still open. 0 is for good.
     */
    ackTimeoutMinutes: integer("ack_timeout_minutes").default(240).notNull(),
    /**
     * Minutes an automatic incident is open before subscribers are told;
     * -1 for never.
     */
    subscriberOutageMinutes: integer("subscriber_outage_minutes")
      .default(5)
      .notNull(),
    /** Uptime target in percent, e.g. 99.9. Null shows no error budget. */
    uptimeTarget: real("uptime_target"),
    /** One line under the headline. Null shows nothing. */
    description: text("description"),
    /** A link under the headline for visitors who need a person. */
    supportUrl: text("support_url"),
    /** Accent colour as #rrggbb, for links and buttons on the page. */
    accent: text("accent"),
    /** Whether the page follows the visitor's system theme or is fixed. */
    theme: text("theme", { enum: ["auto", "light", "dark"] })
      .default("auto")
      .notNull(),
    /** IANA zone the page shows times in, e.g. Europe/Copenhagen. */
    timezone: text("timezone").default("UTC").notNull(),
    /** Asks search engines to leave the page out. */
    noindex: integer("noindex", { mode: "boolean" }).default(false).notNull(),
    /** scrypt hash of the shared password. Null means the page is open. */
    passwordHash: text("password_hash"),
    /**
     * A key of the owner's own choosing (config.yaml, embedKey) that lets a
     * badge or a feed past the password as ?key=. Sealed.
     */
    embedKey: sealedText("embed_key"),
    /**
     * Private: only the people the owner allows see the page, each signing
     * in with a link mailed to their address (src/lib/page-viewers.ts).
     * Never together with a password.
     */
    isPrivate: integer("is_private", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** Email domains whose addresses may see a private page, lower case. */
    viewerDomains: text("viewer_domains", { mode: "json" })
      .$type<string[]>()
      .default([])
      .notNull(),
    /**
     * Mixed into every viewer's sign-in cookie and the page's feed key;
     * a new one signs everyone out. Null until the page is first private.
     */
    viewerSecret: text("viewer_secret"),
    /** Addresses and ranges (CIDR) from which a private page opens without signing in. */
    viewerNetworks: text("viewer_networks", { mode: "json" })
      .$type<string[]>()
      .default([])
      .notNull(),
    /** Whether deploy markers are drawn on the public page too. */
    showDeploys: integer("show_deploys", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** Whether the strips draw one response-time line per check location. */
    showLocations: integer("show_locations", { mode: "boolean" })
      .default(true)
      .notNull(),
    /**
     * The check locations, by prober name, whose readings count toward the
     * page's response times and slow alerts. Every location still counts
     * toward up and down. Null: all of them.
     */
    latencyLocations: text("latency_locations", { mode: "json" }).$type<
      string[]
    >(),
    /**
     * The regions (src/lib/regions.ts) whose checks count toward the page's
     * uptime and its monitors' state: a monitor down from one of them is
     * down. The others are still checked and shown. Null: all of them.
     */
    uptimeRegions: text("uptime_regions", { mode: "json" }).$type<string[]>(),
    /**
     * The place each region's checks run from, by place code, at most one
     * per region: the others there only look again at a failure or a slow
     * reading, and stand in while it is offline. A region not named here
     * runs from its fastest place (monitor_home). Null: every region's
     * fastest.
     */
    homePlaces: text("home_places", { mode: "json" }).$type<string[]>(),
    /**
     * Whether a vendor component's state counts toward the page's own
     * status, the badge and status.json. Off: a vendor's trouble is shown
     * on its row and named under the headline, and the page speaks for
     * what it runs.
     */
    vendorsCount: integer("vendors_count", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** The range the public page opens on; a longer one than is kept is cut to fit. */
    defaultRange: text("default_range", {
      enum: ["24h", "7d", "30d", "90d", "1y"],
    })
      .default("24h")
      .notNull(),
    /**
     * Whether the page's footer says "Powered by StatOSS". The poweredBy
     * setting (src/lib/settings.ts) turns it off on every page.
     */
    poweredBy: integer("powered_by", { mode: "boolean" })
      .default(true)
      .notNull(),
    /** CSS of the owner's own, put on the public page after ours. Null for none. */
    customCss: text("custom_css"),
    /** Links of the owner's own in the footer, in order. */
    footerLinks: text("footer_links", { mode: "json" })
      .$type<FooterLink[]>()
      .default([])
      .notNull(),
    /** Whether a group whose monitors are all up is folded to one line on the public page. */
    foldGroups: integer("fold_groups", { mode: "boolean" })
      .default(false)
      .notNull(),
    /**
     * Whether the public page lists its monitors by name with their state
     * under the headline, above the details (src/components/status/RollCall.tsx).
     * Drawn only on a page with OVERVIEW_MIN (src/lib/overview.ts) monitors or more.
     */
    overview: integer("overview", { mode: "boolean" }).default(true).notNull(),
    /**
     * Monitors left out of that list, by id. One that is down or slow is
     * listed anyway. Null: none left out.
     */
    overviewHidden: text("overview_hidden", { mode: "json" }).$type<string[]>(),
    /** Whether the owner gets the monthly report. */
    monthlyReport: integer("monthly_report", { mode: "boolean" })
      .default(true)
      .notNull(),
    /** "2026-08": the last month a report went out for, so none is sent twice. */
    lastReportMonth: text("last_report_month"),
    /** When the owner copied the address from the setup guide, which ends it. */
    setupDoneAt: integer("setup_done_at", { mode: "timestamp_ms" }),
    /** When the owner closed the alerts step that follows, or a test alert got through. */
    alertStepDoneAt: integer("alert_step_done_at", { mode: "timestamp_ms" }),
    /**
     * A project's on-call page (src/lib/on-call-page.ts): made for a
     * project with no status page of its own so its apps can open alerts.
     * It holds on-call's sources, alerts and settings and is never shown,
     * served, listed or counted as a status page (visiblePage in
     * src/lib/page-visibility.ts).
     */
    internal: integer("internal", { mode: "boolean" }).default(false).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [
    uniqueIndex("status_page_slug_idx").on(t.slug),
    uniqueIndex("status_page_custom_domain_idx").on(t.customDomain),
    index("status_page_user_id_idx").on(t.userId),
    index("status_page_project_idx").on(t.projectId),
  ],
);

export const monitor = sqliteTable(
  "monitor",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * What is checked. http: a URL. tcp, ping and certificate: a hostname
     * (with a port for tcp and certificate). dns: a hostname. domain: a
     * registrable domain. heartbeat and component: unused, kept empty.
     */
    type: text("type", { enum: MONITOR_TYPES }).default("http").notNull(),
    url: text("url").notNull(),
    /** tcp and certificate: the port. Null means 443 for certificates. */
    port: integer("port"),
    /** dns: the record type asked for, and what the answer must contain. */
    dnsType: text("dns_type"),
    dnsExpect: text("dns_expect"),
    /** certificate and domain: fail this many days before expiry. */
    warnDays: integer("warn_days"),
    /** heartbeat: the secret in the ping URL, and the rhythm expected. */
    heartbeatToken: text("heartbeat_token"),
    heartbeatPeriodSeconds: integer("heartbeat_period_seconds"),
    heartbeatGraceSeconds: integer("heartbeat_grace_seconds"),
    /** heartbeat: when the last ping arrived. Null until the first. */
    heartbeatLastAt: integer("heartbeat_last_at"),
    /** The check passes only on this exact status. Null means any 2xx. */
    expectStatus: integer("expect_status"),
    /** Monitors with the same group name are shown together on the page. */
    groupName: text("group_name"),
    method: text("method").default("GET").notNull(),
    /** Request headers as a JSON object, or null for none. Sealed. */
    headers: sealedText("headers"),
    /** Request body, sent as-is. Null for none. Sealed. */
    body: sealedText("body"),
    /** Text the response body must contain (or must not, by keywordMode). */
    keyword: text("keyword"),
    keywordMode: text("keyword_mode", { enum: ["present", "absent"] })
      .default("present")
      .notNull(),
    /** A successful check slower than this counts as slow. Null turns it off. */
    slowThresholdMs: integer("slow_threshold_ms"),
    /**
     * Thresholds of its own for some regions, by region: a reading from one
     * is judged against its number instead (src/lib/slow-thresholds.ts).
     * Null: slowThresholdMs everywhere.
     */
    slowThresholds: text("slow_thresholds", { mode: "json" }).$type<
      Partial<Record<string, number>>
    >(),
    /**
     * The locations whose readings count toward this monitor's response
     * time, overriding the page's. Null: the page's choice.
     */
    latencyLocations: text("latency_locations", { mode: "json" }).$type<
      string[]
    >(),
    /**
     * The place each region's checks run from, overriding the page's region
     * by region: a place runs its region's checks, a region's name leaves
     * it to its fastest place. A region left out, or null: the page's.
     */
    homePlaces: text("home_places", { mode: "json" }).$type<string[]>(),
    /**
     * component: the vendor's public status page it stands for, e.g.
     * https://www.githubstatus.com. Null means the owner sets the state.
     */
    vendorUrl: text("vendor_url"),
    /** component: one component on the vendor's page. Null means the whole page. */
    vendorComponent: text("vendor_component"),
    /**
     * certificate and domain: when the certificate or the registration
     * expires, as the newest check read it. Null until one has.
     */
    expiresAt: integer("expires_at"),
    /**
     * component: when the vendor's page last set this component's state.
     * Null once the vendor stops giving one (unreadable, or the component
     * gone from its page): the state goes back to up, once, and to the owner.
     */
    vendorStateAt: integer("vendor_state_at"),
    /**
     * How often the monitor is checked, in seconds, when that is less often
     * than the server's interval; a shorter one changes nothing. Null: the
     * server's (the checkIntervalSeconds setting).
     */
    intervalSeconds: integer("interval_seconds"),
    /**
     * Checked from this region alone, for a site that lets only the
     * region's fixed IP in: no turns elsewhere, and a failure is checked
     * again there. Null: every region with a prober.
     */
    pinnedRegion: text("pinned_region"),
    position: integer("position").notNull().default(0),
    /**
     * When the owner archived it: off the page and its feeds, not checked,
     * not counted against the limits, its history kept as long as any
     * other's. Null for a live monitor. See liveMonitor in monitor-ops.
     */
    archivedAt: integer("archived_at"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    /**
     * A short number for the monitor, which its check rows are keyed by
     * instead of the 36-character id. A trigger (monitor_num_assign,
     * scripts/baseline.mts) gives each new monitor the next one; nothing sets it.
     */
    num: integer("num"),
  },
  (t) => [
    index("monitor_page_id_idx").on(t.pageId),
    uniqueIndex("monitor_heartbeat_token_idx").on(t.heartbeatToken),
    uniqueIndex("monitor_num_idx").on(t.num),
  ],
);

/**
 * A deploy marker: a moment on the response-time chart with a version.
 * Posted by CI through the API, or written by hand.
 */
export const deploy = sqliteTable(
  "deploy",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** A short label: a version, a tag, a commit. */
    version: text("version").notNull(),
    /** Where the release lives, e.g. a GitHub release or a commit. */
    url: text("url"),
    note: text("note"),
    /** JSON array of monitor ids the deploy touched. Null means the whole page. */
    monitorIds: text("monitor_ids"),
    /** When the deploy happened. */
    ts: integer("ts").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [index("deploy_page_id_ts_idx").on(t.pageId, t.ts)],
);

export type Deploy = typeof deploy.$inferSelect;

/** A page's logo and favicon live in the database, so one file holds everything. */
export const pageAsset = sqliteTable(
  "page_asset",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["logo", "favicon"] }).notNull(),
    contentType: text("content_type").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.kind] })],
);

/**
 * One row per check: a WITHOUT ROWID table keyed by the monitor's number,
 * the time and the location that ran it ('' for none), so one monitor's
 * rows sit together in time order and a row is stored once, with no index
 * beside it for the key. Drizzle cannot express WITHOUT ROWID; see the note
 * before check_hour. Two checks of one monitor at the same location and
 * millisecond cannot both be kept: insertCheck moves the second on by a
 * millisecond.
 */
export const checkResult = sqliteTable(
  "check_result",
  {
    monitorNum: integer("monitor_num")
      .notNull()
      .references(() => monitor.num, { onDelete: "cascade" }),
    ts: integer("ts").notNull(),
    /** The location that ran the check, by prober name, or '' for none. */
    location: text("location").notNull(),
    ok: integer("ok").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    error: text("error"),
    /** 1 when the check ran inside a maintenance window: kept, not counted. */
    maintenance: integer("maintenance").default(0).notNull(),
    /** What the second location saw, or null when it was not asked. */
    remoteOk: integer("remote_ok"),
    remoteLatencyMs: integer("remote_latency_ms"),
    /** The location that gave the second opinion, when one was asked. */
    remoteLocation: text("remote_location"),
    /**
     * 0 when the recorded reading came from a location that does not count
     * toward the monitor's response time: kept for its own line, left out
     * of the means and the slow counts.
     */
    latencyCounted: integer("latency_counted").default(1).notNull(),
    /**
     * What the place on turn saw when the second place got through and
     * overruled it: its error, kept beside the success.
     */
    firstError: text("first_error"),
    /**
     * Where the recorded reading's time went, in ms: the address lookup,
     * the connection, the TLS handshake, and the rest until the response
     * headers. Null where a check has no such phase, and on rows from
     * before they were recorded.
     */
    dnsMs: integer("dns_ms"),
    connectMs: integer("connect_ms"),
    tlsMs: integer("tls_ms"),
    firstByteMs: integer("first_byte_ms"),
    /**
     * 1 when the check was judged slow against the threshold of the time
     * (both looks slow), as the rollups count it. Null on rows from before
     * it was kept, which are judged against today's threshold instead.
     */
    slow: integer("slow"),
    /**
     * The address the recorded reading connected to, which tells IPv4 from
     * IPv6 and one edge from another. Null where it did not connect, or
     * the prober did not say.
     */
    address: text("address"),
    /**
     * 1 on a failed run whose region was down: part of two or more failed
     * runs in a row there, the rule that takes a region down. 0 on any
     * other row written since it was kept; null on rows from before.
     */
    outage: integer("outage"),
  },
  (t) => [
    primaryKey({ columns: [t.monitorNum, t.ts, t.location] }),
    // The failed checks outside maintenance alone, with what the failure
    // runs read of them, so they never touch the table and a query planner
    // without statistics still picks this over the key.
    index("check_result_failed_idx")
      .on(t.monitorNum, t.ts, t.location, t.error, t.remoteOk, t.remoteLocation)
      .where(sql`ok = 0 AND maintenance = 0`),
  ],
);

/*
 * The rollups, like check_result, are WITHOUT ROWID tables in the database:
 * a row is stored once, in its key's order, where a rowid table keeps the
 * key a second time in an index. Drizzle cannot express that, so
 * scripts/baseline.mts adds the clause to the migration it generates, and
 * src/db/schema.test.ts fails if a later one ever rebuilds one of them as an
 * ordinary table. Every read and delete goes through the key,
 * monitor first and time second.
 */

/**
 * One row per monitor per UTC hour, kept up to date by every check insert.
 * Ranges longer than a day read from here instead of scanning raw checks.
 * Hours older than HOURLY_DAYS are added up into check_day once a day.
 */
export const checkHour = sqliteTable(
  "check_hour",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    /** Start of the hour. */
    ts: integer("ts").notNull(),
    /** Checks outside maintenance windows. */
    total: integer("total").notNull(),
    up: integer("up").notNull(),
    timeouts: integer("timeouts").notNull(),
    /** Successful checks over the threshold in force when they ran. */
    slow: integer("slow").notNull(),
    maintenance: integer("maintenance").notNull(),
    /** Sum of response times of the successful checks, for the mean. */
    latencySum: integer("latency_sum").notNull(),
    latencyMax: integer("latency_max").notNull(),
    /**
     * How many readings latency_sum holds: the successful checks whose
     * location counts toward the monitor's response time.
     */
    latencyN: integer("latency_n").default(0).notNull(),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.ts] })],
);

/**
 * The hours of one UTC day added up, for days older than HOURLY_DAYS: the
 * 90-day and 1-year ranges draw a bar per day, so a day row gives them the
 * same figures its 24 hours did. This is how a year of history stays small.
 */
export const checkDay = sqliteTable(
  "check_day",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    /** Start of the day. */
    ts: integer("ts").notNull(),
    total: integer("total").notNull(),
    up: integer("up").notNull(),
    timeouts: integer("timeouts").notNull(),
    slow: integer("slow").notNull(),
    maintenance: integer("maintenance").notNull(),
    latencySum: integer("latency_sum").notNull(),
    latencyMax: integer("latency_max").notNull(),
    latencyN: integer("latency_n").notNull(),
    /**
     * How many of the day's hours had a counted check: the error budget
     * spreads failed checks over the hours checks cover, not the whole day.
     */
    hours: integer("hours").notNull(),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.ts] })],
);

/**
 * Response times per location per monitor per UTC hour, next to check_hour,
 * for the per-location lines on ranges read from the rollups.
 */
export const checkLocationHour = sqliteTable(
  "check_location_hour",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    /** Start of the hour. */
    ts: integer("ts").notNull(),
    location: text("location").notNull(),
    /** Successful checks outside maintenance windows read from here. */
    up: integer("up").notNull(),
    latencySum: integer("latency_sum").notNull(),
    /** Runs whose region failed, here, outside maintenance windows. */
    down: integer("down").default(0).notNull(),
    /**
     * Those of them while the region was down (check_result.outage), the
     * rest being failed runs that never added up to an outage. Null on
     * hours from before it was kept, whose raw checks were gone.
     */
    outage: integer("outage"),
    /**
     * The median and the 95th percentile of the place's readings in the
     * hour, written once the hour is over (finishPlaceHours). Null until
     * then.
     */
    latencyP50: integer("latency_p50"),
    latencyP95: integer("latency_p95"),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.ts, t.location] })],
);

/** The same per day, for days older than HOURLY_DAYS, next to check_day. */
export const checkLocationDay = sqliteTable(
  "check_location_day",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    /** Start of the day. */
    ts: integer("ts").notNull(),
    location: text("location").notNull(),
    up: integer("up").notNull(),
    latencySum: integer("latency_sum").notNull(),
    down: integer("down").default(0).notNull(),
    /** The same from its hours; null on days added up before it was kept. */
    outage: integer("outage"),
    /**
     * The same for the day, from its hours' (rollUpOldHours). Null on
     * days added up before they were kept.
     */
    latencyP50: integer("latency_p50"),
    latencyP95: integer("latency_p95"),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.ts, t.location] })],
);

/**
 * What the other regions saw in a run that asked more than one: a region's
 * reading and, when it failed, the second one from the same region. The run
 * itself, the row uptime counts, is in check_result, and this row sits at
 * its time. Kept as long as check_result; WITHOUT ROWID like it.
 */
export const checkRegion = sqliteTable(
  "check_region",
  {
    monitorNum: integer("monitor_num")
      .notNull()
      .references(() => monitor.num, { onDelete: "cascade" }),
    ts: integer("ts").notNull(),
    region: text("region").notNull(),
    location: text("location").notNull(),
    ok: integer("ok").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    error: text("error"),
    remoteOk: integer("remote_ok"),
    remoteLatencyMs: integer("remote_latency_ms"),
    remoteLocation: text("remote_location"),
    /**
     * 0 when the reading is from a place that was not running its region's
     * turns: kept for up and down and its place's line. Null on rows from
     * before home places, which count by their region.
     */
    latencyCounted: integer("latency_counted"),
    /** 1 on a failed verdict while the region was down, as check_result has it. */
    outage: integer("outage"),
  },
  (t) => [primaryKey({ columns: [t.monitorNum, t.ts, t.region] })],
);

/** A monitor's state in each region it is checked from. */
export const monitorRegionState = sqliteTable(
  "monitor_region_state",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    status: text("status", { enum: ["up", "down"] }).notNull(),
    consecutiveFails: integer("consecutive_fails").notNull(),
    since: integer("since").notNull(),
    /** When the region last had a verdict for this monitor. */
    checkedAt: integer("checked_at").default(0).notNull(),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.region] })],
);

/**
 * The place each region's checks of a monitor run from while it is left to
 * the fastest: picked when the monitor is first checked there, and moved
 * when another place reads it faster three times in a row
 * (src/lib/home-places.ts). The others take one turn in six.
 */
export const monitorHome = sqliteTable(
  "monitor_home",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    place: text("place").notNull(),
    /** When it became the region's home place. */
    since: integer("since").notNull(),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.region] })],
);

export const monitorState = sqliteTable("monitor_state", {
  monitorId: text("monitor_id")
    .primaryKey()
    .references(() => monitor.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["up", "slow", "down"] }).notNull(),
  consecutiveFails: integer("consecutive_fails").notNull(),
  consecutiveSlow: integer("consecutive_slow").default(0).notNull(),
  /** When the current status began. */
  since: integer("since").notNull(),
  /** When the last alert for the current status went out, for repeats. */
  lastAlertAt: integer("last_alert_at"),
  /**
   * While down in some counted regions and up in others: those it is down
   * from, comma separated. Null when it is down everywhere, or not down.
   */
  scope: text("scope"),
});

// ---------------------------------------------------------------------------
// Incidents and maintenance windows. An incident is opened by the owner or by
// a monitor going down, carries a list of updates, and is resolved. A
// maintenance window is the same row with a planned start and end.

/**
 * Maintenance that repeats: one entry, from which the scheduler plans each
 * window a week ahead as an ordinary maintenance row. The times repeat in
 * the owner's zone, so a window at 02:00 stays at 02:00 across daylight
 * saving.
 */
export const maintenanceSeries = sqliteTable(
  "maintenance_series",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** weekly, monthly (the same date) or monthly-weekday (the second Tuesday). */
    cadence: text("cadence", {
      enum: ["weekly", "monthly", "monthly-weekday"],
    }).notNull(),
    /** The zone its times repeat in, e.g. Europe/Copenhagen. */
    zone: text("zone").notNull(),
    /** The first window's start; the rest follow it in `zone`. */
    firstStartsAt: integer("first_starts_at").notNull(),
    durationMs: integer("duration_ms").notNull(),
    title: text("title").notNull(),
    /** The notice each window is posted with. */
    body: text("body").notNull(),
    /** JSON array of monitor ids; empty means the whole page. */
    monitorIds: text("monitor_ids"),
    quiet: integer("quiet", { mode: "boolean" }).default(false).notNull(),
    remindHour: integer("remind_hour", { mode: "boolean" })
      .default(true)
      .notNull(),
    remindDay: integer("remind_day", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** The start of the latest window planned from it. */
    madeThrough: integer("made_through").notNull(),
    /** When the owner stopped it; windows already planned stay. */
    stoppedAt: integer("stopped_at"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [index("maintenance_series_page_id_idx").on(t.pageId)],
);

export type MaintenanceSeries = typeof maintenanceSeries.$inferSelect;

export const incident = sqliteTable(
  "incident",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["incident", "maintenance"] }).notNull(),
    title: text("title").notNull(),
    /** Incidents: investigating, identified, monitoring, resolved. Maintenance: scheduled. */
    status: text("status").notNull(),
    /** How badly the page is affected while the incident is open. */
    impact: text("impact", { enum: ["none", "degraded", "partial", "major"] })
      .default("partial")
      .notNull(),
    /** When the incident began, or when the maintenance window starts. */
    startedAt: integer("started_at").notNull(),
    /** Maintenance only: when the window is planned to end. */
    endsAt: integer("ends_at"),
    /** When the incident was resolved or the maintenance ended. */
    resolvedAt: integer("resolved_at"),
    /**
     * Subscribers are not told about this one, at the start or the end. A
     * deploy's short maintenance window is quiet; a real one is not.
     */
    quiet: integer("quiet", { mode: "boolean" }).default(false).notNull(),
    /** Opened by a monitor going down, and closed when it recovers. */
    auto: integer("auto", { mode: "boolean" }).default(false).notNull(),
    /**
     * Automatic: when it last went down again soon after it had recovered.
     * Such an incident closes, and the recovery alert goes, only once its
     * monitors have stayed up for a while.
     */
    reopenedAt: integer("reopened_at"),
    /**
     * When the monitor of a reopened incident came back, while its
     * recovery alert waits; null once it went, or down again.
     */
    watchSince: integer("watch_since"),
    postmortem: text("postmortem"),
    /** When subscribers were first told about this incident. */
    notifiedAt: integer("notified_at"),
    /** Maintenance: when the hour-before reminder went to subscribers. */
    remindedAt: integer("reminded_at"),
    /** Maintenance: whether subscribers get a reminder an hour before it starts. */
    remindHour: integer("remind_hour", { mode: "boolean" })
      .default(true)
      .notNull(),
    /** Maintenance: whether subscribers get a reminder a day before it starts. */
    remindDay: integer("remind_day", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** Maintenance: when the day-before reminder went to subscribers. */
    remindedDayAt: integer("reminded_day_at"),
    /** Maintenance planned from a repeating entry. */
    seriesId: text("series_id").references(() => maintenanceSeries.id, {
      onDelete: "set null",
    }),
    /** The start the repeating entry gave it, which names it in calendars. */
    seriesAt: integer("series_at"),
    /**
     * Incidents: when the owner was last told the incident has had no
     * update for an hour, so the next nudge waits another hour.
     */
    nudgedAt: integer("nudged_at"),
    /** Incidents: how many nudges it has had; they stop at a day's worth. */
    nudges: integer("nudges").default(0).notNull(),
    /**
     * On-call: kept off the page, its feeds and status.json, and never
     * mailed, until someone publishes it. Changes nothing public while so.
     */
    internal: integer("internal", { mode: "boolean" }).default(false).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("incident_page_id_started_at_idx").on(t.pageId, t.startedAt)],
);

export const incidentMonitor = sqliteTable(
  "incident_monitor",
  {
    incidentId: text("incident_id")
      .notNull()
      .references(() => incident.id, { onDelete: "cascade" }),
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    /**
     * The state the incident gives this monitor's row while it is open:
     * none leaves the row to its checks. Null, from before rows had their
     * own, means the incident's impact.
     */
    impact: text("impact", { enum: ["none", "degraded", "partial", "major"] }),
  },
  (t) => [
    primaryKey({ columns: [t.incidentId, t.monitorId] }),
    index("incident_monitor_monitor_id_idx").on(t.monitorId),
  ],
);

/**
 * A component's states over time, one row per change, so its row on the
 * page can draw a strip as a checked monitor does. Kept a year and a bit.
 */
export const componentState = sqliteTable(
  "component_state",
  {
    monitorId: text("monitor_id")
      .notNull()
      .references(() => monitor.id, { onDelete: "cascade" }),
    /** up, slow (degraded) or down, from this moment on. */
    status: text("status", { enum: ["up", "slow", "down"] }).notNull(),
    at: integer("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.at] })],
);

export const incidentUpdate = sqliteTable(
  "incident_update",
  {
    id: text("id").primaryKey(),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incident.id, { onDelete: "cascade" }),
    /** The incident's status when this update was posted. */
    status: text("status").notNull(),
    body: text("body").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Who posted it from the dashboard; null for the checks, the API and before teams. */
    authorId: text("author_id").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (t) => [index("incident_update_incident_id_idx").on(t.incidentId)],
);

export type Incident = typeof incident.$inferSelect;
export type IncidentUpdate = typeof incidentUpdate.$inferSelect;

/** On-call: the alerts an incident was opened from or has had added. */
export const incidentAlert = sqliteTable(
  "incident_alert",
  {
    incidentId: text("incident_id")
      .notNull()
      .references(() => incident.id, { onDelete: "cascade" }),
    alertId: text("alert_id")
      .notNull()
      .references(() => alert.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.incidentId, t.alertId] }),
    index("incident_alert_alert_idx").on(t.alertId),
  ],
);

/** A saved starting point for an incident or a maintenance window. */
export const incidentTemplate = sqliteTable(
  "incident_template",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** What the picker shows. */
    name: text("name").notNull(),
    kind: text("kind", { enum: ["incident", "maintenance"] }).notNull(),
    title: text("title").notNull(),
    /** Incidents only: the status the incident opens with. */
    status: text("status"),
    impact: text("impact", { enum: ["none", "degraded", "partial", "major"] })
      .default("partial")
      .notNull(),
    /** The first update or the maintenance notice. */
    body: text("body").notNull(),
    /** JSON array of monitor ids ticked by default. */
    monitorIds: text("monitor_ids"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [index("incident_template_page_id_idx").on(t.pageId)],
);

export type IncidentTemplate = typeof incidentTemplate.$inferSelect;

// ---------------------------------------------------------------------------
// The people allowed to see a private page, besides its email domains and
// the team's own members.

export const pageViewer = sqliteTable(
  "page_viewer",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** Lower case. */
    email: text("email").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** When they last signed in to the page, or null. */
    lastSignedInAt: integer("last_signed_in_at", { mode: "timestamp_ms" }),
  },
  (t) => [uniqueIndex("page_viewer_page_email_idx").on(t.pageId, t.email)],
);

export type PageViewer = typeof pageViewer.$inferSelect;

// One-time links into a private page: mailed to a viewer, or handed over
// after single sign-on. Only the hash of the token is kept.

export const pageViewerToken = sqliteTable(
  "page_viewer_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("page_viewer_token_expires_idx").on(t.expiresAt)],
);

// Email subscribers of a page. A row exists from the moment the address is
// entered; mail goes out only once confirmedAt is set.

export const subscriber = sqliteTable(
  "subscriber",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /**
     * email: mailed on updates. webhook: a signed JSON POST, added by the
     * owner. slack: a channel a visitor connected with "Add to Slack".
     * discord, teams: a channel's webhook or workflow URL, pasted by a
     * visitor (confirmed from the channel) or added by the owner.
     */
    kind: text("kind", {
      enum: ["email", "webhook", "slack", "discord", "teams"],
    })
      .default("email")
      .notNull(),
    /**
     * The address, or for a webhook or a channel the URL posted to, which
     * is sealed (addWebhookSubscriber, addSlackSubscriber, addChannelSubscriber).
     */
    email: unsealedText("email").notNull(),
    /** A channel: what the list shows instead of the URL, e.g. "#status in Acme". */
    label: text("label"),
    /**
     * slack: the workspace and channel ids; discord: the server and channel
     * ids. A channel can have several webhook URLs, so this is what says it
     * is already here.
     */
    externalId: text("external_id"),
    /** In the confirm and unsubscribe links. */
    token: text("token").notNull(),
    /** JSON array of monitor ids the subscriber wants. Null means all. */
    monitorIds: text("monitor_ids"),
    /** webhook: signs every POST. Sealed. */
    secret: sealedText("secret"),
    confirmedAt: integer("confirmed_at"),
    /** Sends that the mail server refused in a row. The address is dropped at 3. */
    failures: integer("failures").default(0).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [
    uniqueIndex("subscriber_page_id_email_idx").on(t.pageId, t.email),
    uniqueIndex("subscriber_token_idx").on(t.token),
  ],
);

export type Subscriber = typeof subscriber.$inferSelect;

// ---------------------------------------------------------------------------
// Vendor status. One row per vendor status page that any component points
// at, refreshed by the scheduler, so a page render never waits on a vendor.

export const vendorStatus = sqliteTable("vendor_status", {
  /** The vendor's status page, as stored on the components. */
  url: text("url").primaryKey(),
  /** The page's own name, e.g. "GitHub". */
  name: text("name"),
  /** JSON: the components and the open incidents, see src/lib/vendors.ts. */
  components: text("components"),
  incidents: text("incidents"),
  /** When the vendor last answered. */
  fetchedAt: integer("fetched_at"),
  /** When it was last asked, answered or not. */
  triedAt: integer("tried_at"),
  /** Why the last fetch failed, or null. */
  error: text("error"),
});

export type VendorStatusRow = typeof vendorStatus.$inferSelect;

// ---------------------------------------------------------------------------
// Alert destinations. An account keeps one list of places its alerts can
// go, and each page ticks the ones its own alerts go to. The account's
// own address is not a row: a page sends to it while alertOwnerEmail is on.

export const DESTINATION_KINDS = [
  "email",
  "slack",
  "discord",
  "webhook",
  "pagerduty",
  "opsgenie",
  "ntfy",
  "telegram",
  "pushover",
  "teams",
] as const;
export type DestinationKind = (typeof DESTINATION_KINDS)[number];

export const alertDestination = sqliteTable(
  "alert_destination",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: DESTINATION_KINDS }).notNull(),
    /**
     * The address, the URL posted to, the integration key, a Telegram chat
     * ID or a Pushover user key. Sealed.
     */
    target: sealedText("target").notNull(),
    /**
     * webhook: signs every POST. ntfy: the access token, if any. telegram:
     * the bot token. pushover: the application token. Sealed.
     */
    secret: sealedText("secret"),
    /** opsgenie: the account is on the EU instance. */
    eu: integer("eu", { mode: "boolean" }).default(false).notNull(),
    /**
     * pushover: down alerts go at emergency priority, repeated until
     * someone acknowledges them.
     */
    emergency: integer("emergency", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** What the list shows instead of the target, e.g. "#ops in Acme". */
    label: text("label"),
    /**
     * slack, when connected through Slack: the workspace and channel ids.
     * Connecting the same channel again replaces the webhook URL.
     */
    externalId: text("external_id"),
    /** email: in the link that confirms the address; null once it is used. */
    token: text("token"),
    /**
     * When the destination may be used. An email address other than the
     * account's waits for its link; everything else is confirmed at once.
     */
    confirmedAt: integer("confirmed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (t) => [
    index("alert_destination_user_idx").on(t.userId),
    uniqueIndex("alert_destination_token_idx").on(t.token),
  ],
);

export type AlertDestinationRow = typeof alertDestination.$inferSelect;

/** Which of the account's destinations a page's alerts go to. */
export const pageAlertDestination = sqliteTable(
  "page_alert_destination",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    destinationId: text("destination_id")
      .notNull()
      .references(() => alertDestination.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.pageId, t.destinationId] }),
    index("page_alert_destination_destination_idx").on(t.destinationId),
  ],
);

/**
 * The team's people a page's alerts go to, besides the owner's address and
 * the destinations: each member is a box on the Alerts tab, off until
 * ticked. A tick counts while the person is in the page's team.
 */
export const pageAlertMember = sqliteTable(
  "page_alert_member",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.pageId, t.userId] }),
    index("page_alert_member_user_idx").on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// On-call. A source is one integration key on a page: anything that speaks
// PagerDuty's Events API, Opsgenie's Alert API or Sentry's webhooks sends
// to it. An alert is open from its first trigger until it is resolved, and
// acknowledging it stops the repeats. A page's own monitors open alerts too.
// An app's issue alert rule, and its log alert rule, keeps its routing in a
// source of its own, with no key, so its alerts page and repeat as a
// source's do.

export const SOURCE_KINDS = ["key", "issues", "logs"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const alertSource = sqliteTable(
  "alert_source",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** What the owner calls it: "Grafana prod". */
    name: text("name").notNull(),
    /**
     * "key" takes events with its key; "issues" belongs to an issue alert
     * rule and takes none: its key hash is "issues:<id>", which no key
     * hashes to.
     */
    kind: text("kind", { enum: SOURCE_KINDS }).default("key").notNull(),
    /** SHA-256 of the key in hex, which every event is looked up by. */
    keyHash: text("key_hash").notNull(),
    /** The key, 32 lowercase hex characters, to show again. Sealed. */
    key: sealedText("key").notNull(),
    /**
     * Alerts go to the destinations and members the source ticked, not
     * to the page's.
     */
    ownRouting: integer("own_routing", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** Minutes between repeats while an alert is not acknowledged; 0 for none. */
    repeatMinutes: integer("repeat_minutes").default(5).notNull(),
    /**
     * Minutes after an alert opens in which the source's further new alerts
     * join it instead of paging on their own; 0 for none.
     */
    groupMinutes: integer("group_minutes").default(0).notNull(),
    /**
     * Who is paged for its alerts: the page's escalation policy, one of its
     * own (escalationPolicyId), or nobody.
     */
    paging: text("paging", { enum: ["page", "own", "none"] })
      .default("page")
      .notNull(),
    escalationPolicyId: text("escalation_policy_id"),
    /** "pagerduty:<integration id>" or "opsgenie:<id>" when an import made it. */
    importedFrom: text("imported_from"),
    /** When the last event arrived, for the list. */
    lastEventAt: integer("last_event_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("alert_source_key_hash_idx").on(t.keyHash),
    index("alert_source_page_idx").on(t.pageId),
  ],
);

export type AlertSource = typeof alertSource.$inferSelect;

/** Which of the account's destinations a source with its own routing sends to. */
export const alertSourceDestination = sqliteTable(
  "alert_source_destination",
  {
    sourceId: text("source_id")
      .notNull()
      .references(() => alertSource.id, { onDelete: "cascade" }),
    destinationId: text("destination_id")
      .notNull()
      .references(() => alertDestination.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.sourceId, t.destinationId] }),
    index("alert_source_destination_destination_idx").on(t.destinationId),
  ],
);

/** The team's people a source with its own routing sends to, by their account's address. */
export const alertSourceMember = sqliteTable(
  "alert_source_member",
  {
    sourceId: text("source_id")
      .notNull()
      .references(() => alertSource.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.sourceId, t.userId] }),
    index("alert_source_member_user_idx").on(t.userId),
  ],
);

export const ALERT_STATUSES = [
  "triggered",
  "acknowledged",
  "resolved",
] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

/** PagerDuty's four; Opsgenie's P1 to P5 map onto them. */
export const ALERT_SEVERITIES = [
  "critical",
  "error",
  "warning",
  "info",
] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/** Which way an alert came in. */
export const ALERT_VIAS = [
  "pagerduty",
  "pagerduty-v1",
  "opsgenie",
  "sentry",
  "monitor",
  "issue",
  "log",
] as const;
export type AlertVia = (typeof ALERT_VIAS)[number];

export const alert = sqliteTable(
  "alert",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** The source it came from; null for the page's own monitors. */
    sourceId: text("source_id").references(() => alertSource.id, {
      onDelete: "set null",
    }),
    /** The monitor whose outage it is; null for a source's. */
    monitorId: text("monitor_id").references(() => monitor.id, {
      onDelete: "set null",
    }),
    /** Counts up per page: #12 in the list, and Opsgenie's tiny id. */
    number: integer("number").notNull(),
    /**
     * What later events name it by while it is open: PagerDuty's
     * dedup_key, Opsgenie's alias, the monitor's id.
     */
    dedupKey: text("dedup_key").notNull(),
    /**
     * Where an open alert's key is unique: its source's id, or "monitor".
     * Kept when the source is removed, so its open alerts stay apart.
     */
    scope: text("scope").notNull(),
    status: text("status", { enum: ALERT_STATUSES }).notNull(),
    severity: text("severity", { enum: ALERT_SEVERITIES }).notNull(),
    summary: text("summary").notNull(),
    /** What the sender says is affected: PagerDuty's source, Opsgenie's entity. */
    affected: text("affected"),
    /**
     * The rest of what the sender said, as JSON: details, links, images,
     * tags, Opsgenie's priority and description.
     */
    details: text("details"),
    via: text("via", { enum: ALERT_VIAS }).notNull(),
    /** Triggers that matched it while open, the first among them. */
    count: integer("count").default(1).notNull(),
    createdAt: integer("created_at").notNull(),
    lastTriggeredAt: integer("last_triggered_at").notNull(),
    acknowledgedAt: integer("acknowledged_at"),
    /** Who acknowledged it and how: "Ana in the dashboard", "Pushover". */
    acknowledgedBy: text("acknowledged_by"),
    resolvedAt: integer("resolved_at"),
    resolvedBy: text("resolved_by"),
    /** When it last went to its destinations; repeats count from here. */
    notifiedAt: integer("notified_at"),
    repeats: integer("repeats").default(0).notNull(),
    /** Email repeats at most every 30 minutes and 24 times an alert. */
    emailedAt: integer("emailed_at"),
    emailRepeats: integer("email_repeats").default(0).notNull(),
    /**
     * Opened while its team had more new alerts in the hour than are sent
     * one by one: it goes out in a summary instead, at summarizedAt.
     */
    held: integer("held", { mode: "boolean" }).default(false).notNull(),
    summarizedAt: integer("summarized_at"),
    /**
     * When an acknowledgement runs out: the alert is put back to triggered
     * and paged again if it is still open. Null lasts until it is resolved.
     */
    ackUntil: integer("ack_until"),
    /** Acknowledged by a snooze, which says for how long, not by someone taking it. */
    snoozed: integer("snoozed", { mode: "boolean" }).default(false).notNull(),
    /**
     * The alert this one joined because its source groups alerts that come
     * close together: it pages nobody on its own. No foreign key, so adding
     * it does not rebuild the table.
     */
    groupedInto: text("grouped_into"),
    /**
     * The maintenance window that held it: it opened while the whole page
     * was in maintenance, and pages when the window ends if still open.
     */
    heldByMaintenance: text("held_by_maintenance"),
  },
  (t) => [
    // Held alerts not yet in a summary, for each run's look.
    index("alert_held_idx")
      .on(t.pageId)
      .where(sql`held = 1 AND summarized_at IS NULL`),
    // Acknowledgements and snoozes that run out, for each tick's look.
    index("alert_ack_until_idx")
      .on(t.ackUntil)
      .where(sql`status = 'acknowledged' AND ack_until IS NOT NULL`),
    // Alerts held by maintenance, for each tick's look.
    index("alert_maintenance_idx")
      .on(t.heldByMaintenance)
      .where(sql`held_by_maintenance IS NOT NULL`),
    // The alerts that joined each alert.
    index("alert_grouped_idx")
      .on(t.groupedInto)
      .where(sql`grouped_into IS NOT NULL`),
    uniqueIndex("alert_open_idx")
      .on(t.scope, t.dedupKey)
      .where(sql`resolved_at IS NULL`),
    uniqueIndex("alert_page_number_idx").on(t.pageId, t.number),
    index("alert_page_created_idx").on(t.pageId, t.createdAt),
    // Alerts that last went out in the hour, for a rule's count of pages
    // (alert-flood.ts), which a window's release makes older than the hour.
    index("alert_page_notified_idx").on(t.pageId, t.notifiedAt),
    index("alert_triggered_idx")
      .on(t.notifiedAt)
      .where(sql`status = 'triggered'`),
  ],
);

export type Alert = typeof alert.$inferSelect;

/** What happened to an alert, oldest first: its timeline. */
export const alertLog = sqliteTable(
  "alert_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    alertId: text("alert_id")
      .notNull()
      .references(() => alert.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    kind: text("kind", {
      enum: [
        "triggered",
        "retriggered",
        "acknowledged",
        "unacknowledged",
        "resolved",
        "note",
        "notified",
        "repeated",
        "paged",
        "snoozed",
        "grouped",
      ],
    }).notNull(),
    /** Who or what did it, as the timeline names them. */
    by: text("by"),
    /** The person, when it was someone signed in. */
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    body: text("body"),
  },
  (t) => [index("alert_log_alert_idx").on(t.alertId, t.at)],
);

export type AlertLogRow = typeof alertLog.$inferSelect;

/**
 * Opsgenie answers every change with a request id that a sender may ask
 * about afterwards (Zabbix does). The answer is kept a week.
 */
export const alertRequest = sqliteTable(
  "alert_request",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => alertSource.id, { onDelete: "cascade" }),
    /** Opsgenie's word for it: Create, Acknowledge, Close, AddNote. */
    action: text("action").notNull(),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    /** "Created alert", "Alert does not exist". */
    status: text("status").notNull(),
    alertId: text("alert_id"),
    alias: text("alias"),
    at: integer("at").notNull(),
  },
  (t) => [index("alert_request_at_idx").on(t.at)],
);

// ---------------------------------------------------------------------------
// On-call: people. Each person keeps the ways they can be reached and when
// each is used once they are paged; their account's address is always one.
// Escalation policies page people level by level until someone
// acknowledges; schedules say who a level means at a given moment.

export const CONTACT_KINDS = ["pushover", "ntfy", "telegram"] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

export const contactMethod = sqliteTable(
  "contact_method",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CONTACT_KINDS }).notNull(),
    /** A Pushover user key, an ntfy topic URL, a Telegram chat id. Sealed. */
    target: sealedText("target").notNull(),
    /** Pushover's application token, ntfy's access token, a Telegram bot token. Sealed. */
    secret: sealedText("secret"),
    /** pushover: sent at emergency priority, repeated until acknowledged. */
    emergency: integer("emergency", { mode: "boolean" })
      .default(true)
      .notNull(),
    label: text("label"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("contact_method_user_idx").on(t.userId)],
);

export type ContactMethod = typeof contactMethod.$inferSelect;

/**
 * When a paged person hears through which way: "account" for their
 * account's address, else a contact method's id. Without any, the account
 * address at once.
 */
export const notificationRule = sqliteTable(
  "notification_rule",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    delayMinutes: integer("delay_minutes").notNull(),
  },
  (t) => [index("notification_rule_user_idx").on(t.userId)],
);

export type NotificationRule = typeof notificationRule.$inferSelect;

export const escalationPolicy = sqliteTable(
  "escalation_policy",
  {
    id: text("id").primaryKey(),
    /** The team's id, its owner's user id. */
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** How many more times the levels run from the top after the last; 0 for once. */
    repeat: integer("repeat").default(0).notNull(),
    /** "pagerduty:<id>" or "opsgenie:<id>" when an import made it. */
    importedFrom: text("imported_from"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("escalation_policy_team_idx").on(t.teamId)],
);

export type EscalationPolicy = typeof escalationPolicy.$inferSelect;

export const escalationLevel = sqliteTable(
  "escalation_level",
  {
    id: text("id").primaryKey(),
    policyId: text("policy_id")
      .notNull()
      .references(() => escalationPolicy.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    /** Minutes this level has before the next one is paged. */
    delayMinutes: integer("delay_minutes").notNull(),
    /** Who it pages: [{"kind":"user"|"schedule","id":...}]. */
    targets: text("targets").notNull(),
  },
  (t) => [index("escalation_level_policy_idx").on(t.policyId, t.position)],
);

export type EscalationLevel = typeof escalationLevel.$inferSelect;

/** Where an alert's escalation stands; one row per alert that has one. */
export const alertEscalation = sqliteTable(
  "alert_escalation",
  {
    alertId: text("alert_id")
      .primaryKey()
      .references(() => alert.id, { onDelete: "cascade" }),
    policyId: text("policy_id").notNull(),
    /** The level paged last, from 0, and how many times the levels have run. */
    level: integer("level").notNull(),
    loop: integer("loop").notNull(),
    /** When the next level is paged; null once it has nowhere left to go. */
    nextAt: integer("next_at"),
  },
  (t) => [
    index("alert_escalation_next_idx")
      .on(t.nextAt)
      .where(sql`next_at IS NOT NULL`),
  ],
);

/**
 * A page to one person through one way, due at a moment. Kept until it is
 * sent or the alert is acknowledged, so a restart sends it all the same.
 */
export const alertPage = sqliteTable(
  "alert_page",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    alertId: text("alert_id")
      .notNull()
      .references(() => alert.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** "account", or a contact method's id. */
    method: text("method").notNull(),
    level: integer("level").notNull(),
    dueAt: integer("due_at").notNull(),
    /**
     * When a run took it to send. A run that dies before it is done leaves
     * it to be taken again once the claim is old (CLAIM_MS).
     */
    claimedAt: integer("claimed_at"),
    /** When it went, or was dropped because the alert was dealt with. */
    doneAt: integer("done_at"),
    /** When it went to the person; null when it was dropped. */
    sentAt: integer("sent_at"),
  },
  (t) => [
    index("alert_page_due_idx")
      .on(t.dueAt)
      .where(sql`done_at IS NULL`),
    index("alert_page_alert_idx").on(t.alertId),
  ],
);

export const schedule = sqliteTable(
  "schedule",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Turns, handoffs and limits are kept in this zone's wall clock. */
    timeZone: text("time_zone").notNull(),
    /** "pagerduty:<id>" or "opsgenie:<id>" when an import made it. */
    importedFrom: text("imported_from"),
    createdAt: integer("created_at").notNull(),
    /**
     * A Slack destination of the team's that hears of handoffs and cover
     * requests. No foreign key; a removed destination is skipped.
     */
    slackDestinationId: text("slack_destination_id"),
    /** Who was on call when last looked at, for telling of handoffs. */
    onCallNow: text("on_call_now"),
    /**
     * A Slack user group kept to whoever is on call: the workspace it is
     * in (slack_workspace.id), its id there, and its handle.
     */
    slackWorkspaceId: text("slack_workspace_id"),
    slackGroupId: text("slack_group_id"),
    slackGroupHandle: text("slack_group_handle"),
    /** The Slack user ids last put in the group, comma separated. */
    slackGroupMembers: text("slack_group_members"),
    /** Why the last update of the group did not go through, if it did not. */
    slackGroupError: text("slack_group_error"),
    slackGroupSyncedAt: integer("slack_group_synced_at"),
  },
  (t) => [index("schedule_team_idx").on(t.teamId)],
);

export type Schedule = typeof schedule.$inferSelect;

/**
 * One rotation in a schedule. A later layer (higher position) wins where it
 * has someone; earlier ones fill the rest.
 */
export const scheduleLayer = sqliteTable(
  "schedule_layer",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => schedule.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    /** How a turn is measured: days and weeks by the zone's calendar, hours by the clock. */
    unit: text("unit", { enum: ["day", "week", "hour"] }).notNull(),
    /** Turns last this many units. */
    length: integer("length").notNull(),
    /** The first handoff, which fixes the time of day (and weekday) of all. */
    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at"),
    /** User ids, in turn order, as JSON. */
    members: text("members").notNull(),
    /**
     * When the layer is on, as JSON {days:[1..7], start:"HH:MM", end:"HH:MM"}
     * in the zone (Monday is 1); null for always. An end before the start
     * runs past midnight.
     */
    restriction: text("restriction"),
  },
  (t) => [index("schedule_layer_schedule_idx").on(t.scheduleId)],
);

export type ScheduleLayer = typeof scheduleLayer.$inferSelect;

/** Someone covering a schedule for a while, over whatever the layers say. */
export const scheduleOverride = sqliteTable(
  "schedule_override",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => schedule.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("schedule_override_schedule_idx").on(t.scheduleId, t.endsAt)],
);

export type ScheduleOverride = typeof scheduleOverride.$inferSelect;

/** The secret in a person's on-call calendar feed address. */
export const oncallCalendar = sqliteTable("oncall_calendar", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
});

export type StatusPage = typeof statusPage.$inferSelect;
export type Monitor = typeof monitor.$inferSelect;
export type MonitorStateRow = typeof monitorState.$inferSelect;

// ---------------------------------------------------------------------------
// API keys. The key itself is shown once; only its hash is kept. A key
// reads, or reads and writes, and reaches every page or one page.

export const apiKey = sqliteTable(
  "api_key",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** SHA-256 of the key, hex. */
    keyHash: text("key_hash").notNull(),
    /** The first characters of the key, so the list can tell keys apart. */
    prefix: text("prefix").notNull(),
    access: text("access", { enum: ["read", "write"] }).notNull(),
    /** Null means every page on the account. */
    pageId: text("page_id").references(() => statusPage.id, {
      onDelete: "cascade",
    }),
    lastUsedAt: integer("last_used_at"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    /**
     * Who made it. A key goes when its maker leaves the team; null is the
     * owner, or a key from before teams.
     */
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "cascade",
    }),
    /**
     * The OAuth grant whose access token made it. A key made by a connected
     * app is deleted when someone ends the connection on purpose or it is no
     * longer safe (the explicit deletions in oauth.ts); a grant that only
     * runs out, or whose client is removed, leaves the key working with this
     * set to null. Null also for a key made in the dashboard or by another
     * key.
     */
    oauthGrantId: text("oauth_grant_id").references(() => oauthGrant.id, {
      onDelete: "set null",
    }),
    /** The name of the connected app that made it, as it was then. */
    oauthApp: text("oauth_app"),
  },
  (t) => [
    uniqueIndex("api_key_hash_idx").on(t.keyHash),
    index("api_key_user_id_idx").on(t.userId),
    index("api_key_oauth_grant_idx").on(t.oauthGrantId),
  ],
);

export type ApiKey = typeof apiKey.$inferSelect;

// ---------------------------------------------------------------------------
// The delivery record: one row per destination per thing sent, alerts and
// subscriber messages alike. A send the other side refused is "failed" with
// its answer; one that did not get through (a timeout, a 5xx) is "queued"
// and tried again with backoff, from the payload kept on the row.

export const delivery = sqliteTable(
  "delivery",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => statusPage.id, { onDelete: "cascade" }),
    /** alert: to the page's own destinations. subscriber: to one subscriber. */
    kind: text("kind", { enum: ["alert", "subscriber"] }).notNull(),
    /** A destination's kind (DESTINATION_KINDS), or a subscriber's. */
    channel: text("channel").notNull(),
    /** The address, the host of a URL, a chat, or a key's last four; never a secret. */
    target: text("target").notNull(),
    /** alert: which destination, without a reference since it may be removed. */
    destinationId: text("destination_id"),
    /** subscriber: which one, without a reference since the row may be dropped. */
    subscriberId: text("subscriber_id"),
    /** What was sent: the alert kind, or incident-update. */
    event: text("event").notNull(),
    subject: text("subject").notNull(),
    status: text("status", { enum: ["sent", "queued", "failed"] }).notNull(),
    attempts: integer("attempts").notNull().default(1),
    /** While queued: when the next try is due. */
    nextAt: integer("next_at"),
    /** The other side's answer, or what went wrong. */
    answer: text("answer"),
    /** While queued: JSON of what to send again. Cleared once settled. */
    payload: text("payload"),
    /** email: the mail provider's id for the message, which its reports name. */
    messageId: text("message_id"),
    /**
     * email: what the provider reported after taking the message. Null
     * until it says; delivered, delayed, bounced (for good, or the provider
     * gave up) or complained (marked as spam).
     */
    report: text("report", {
      enum: ["delivered", "delayed", "bounced", "complained"],
    }),
    /** The receiving server's answer or the provider's reason, with the report. */
    reportDetail: text("report_detail"),
    reportAt: integer("report_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("delivery_page_idx").on(t.pageId, t.createdAt),
    index("delivery_due_idx").on(t.status, t.nextAt),
    index("delivery_message_idx")
      .on(t.messageId)
      .where(sql`message_id IS NOT NULL`),
  ],
);

export type Delivery = typeof delivery.$inferSelect;

// ---------------------------------------------------------------------------
// Drafts asked for, per account and UTC day, so the daily allowance holds
// across restarts and releases. Days before yesterday are dropped as the
// account asks again.

export const draftUse = sqliteTable(
  "draft_use",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** YYYY-MM-DD, UTC. */
    day: text("day").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })],
);

// ---------------------------------------------------------------------------
// One value sealed with SECRETS_KEY when the stored secrets were first
// sealed (src/db/seal-secrets.ts). Each start opens it, so a wrong key stops
// the app rather than turning up on the first secret read.

export const secretsCheck = sqliteTable("secrets_check", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
});

/**
 * Someone on call asking others to take part of their time: anyone on
 * the schedule may take it, and the first to do so gets an override.
 */
export const coverRequest = sqliteTable(
  "cover_request",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => schedule.id, { onDelete: "cascade" }),
    requesterId: text("requester_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at").notNull(),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
    /** Who took it, when, and the override it became. */
    takenBy: text("taken_by"),
    takenAt: integer("taken_at"),
    overrideId: text("override_id"),
    /** Withdrawn by the person who asked. */
    cancelledAt: integer("cancelled_at"),
  },
  (t) => [index("cover_request_schedule_idx").on(t.scheduleId, t.endsAt)],
);

export type CoverRequest = typeof coverRequest.$inferSelect;

/**
 * A Slack workspace a team connected for on-call groups: the app's bot
 * token there, which may change user groups and look people up by email.
 */
export const slackWorkspace = sqliteTable(
  "slack_workspace",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Slack's id for the workspace, "T0123". */
    slackTeamId: text("slack_team_id").notNull(),
    name: text("name").notNull(),
    /** The bot token, sealed. */
    botToken: sealedText("bot_token").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("slack_workspace_team_idx").on(t.teamId, t.slackTeamId)],
);

export type SlackWorkspace = typeof slackWorkspace.$inferSelect;

/** Who a person is in a Slack workspace, found by their email. */
export const slackMember = sqliteTable(
  "slack_member",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => slackWorkspace.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Null when Slack has nobody with their email. */
    slackUserId: text("slack_user_id"),
    checkedAt: integer("checked_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
);

/** A person's own settings for on-call: the time zone their hours are read in. */
export const personSetting = sqliteTable("person_setting", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  timeZone: text("time_zone"),
});

/**
 * An app: one service that sends errors, and later logs, like a Sentry
 * project. It belongs to a team, has its own DSN keys and environments,
 * and can show on a status page; every page gets one, so a team with one
 * page sees one app.
 */
export const app = sqliteTable(
  "app",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * The number in its DSN, which Sentry's SDKs require to be digits.
     * Counts up across every team and is never reused.
     */
    num: integer("num").notNull(),
    name: text("name").notNull(),
    /** Unique in the team; the prefix of its issues' short ids, upper-cased. */
    slug: text("slug").notNull(),
    /** What the setup snippet is written for: "javascript", "node", "python". */
    platform: text("platform"),
    /** The status page it shows on, if any. */
    pageId: text("page_id").references(() => statusPage.id, {
      onDelete: "set null",
    }),
    /** The project it belongs to; null only until the next start, as a page's. */
    projectId: text("project_id").references(() => project.id),
    createdAt: integer("created_at").notNull(),
    /** When intake took its first and latest event; null until then. */
    firstEventAt: integer("first_event_at"),
    lastEventAt: integer("last_event_at"),
    /** The last issue number given; counts up, so a merged issue's is never reused. */
    issueSeq: integer("issue_seq").notNull().default(0),
    /**
     * The app got its first issue alert rule, made for it or by someone,
     * so the default is not made again after it is removed.
     */
    rulesSeeded: integer("rules_seeded", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** Counts the app's schema changes; a plan made before a later one is refused. */
    schemaVersion: integer("schema_version").notNull().default(0),
    /** Counts changes to the app's rules. */
    rulesVersion: integer("rules_version").notNull().default(0),
    /** The rules version the app's issues were last read through. */
    rulesRead: integer("rules_read").notNull().default(0),
    /**
     * The share of the team's monthly errors the app may use, in percent
     * (1 to 100): past it intake refuses the app's errors until the month
     * turns, so one app, a browser key someone floods, cannot use up the
     * quota the team's other apps send under. 100 is no cap of its own.
     */
    errorsShare: integer("errors_share").notNull().default(50),
    /**
     * The GitHub repository its code is in, as "owner/name"; null when not
     * set. Put in the links that open an issue in a coding agent, which
     * find the local project by it (src/lib/agent-links.ts).
     */
    repository: text("repository"),
  },
  (t) => [
    uniqueIndex("app_num_idx").on(t.num),
    uniqueIndex("app_team_slug_idx").on(t.teamId, t.slug),
    index("app_page_idx").on(t.pageId),
    index("app_project_idx").on(t.projectId),
  ],
);

export type App = typeof app.$inferSelect;

/**
 * Every app number ever given, kept after the app is removed, so no number
 * is given twice and a removed app's DSN never names another team's app.
 */
export const appNum = sqliteTable("app_num", {
  num: integer("num").primaryKey({ autoIncrement: true }),
  appId: text("app_id").notNull(),
});

/** A key in an app's DSN: https://<key>@ingest.<root>/<app num>. */
export const appKey = sqliteTable(
  "app_key",
  {
    /** 32 lowercase hex characters, the public part of the DSN. */
    key: text("key").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    createdAt: integer("created_at").notNull(),
    /** A revoked key is refused by intake, and kept so it can be named. */
    revokedAt: integer("revoked_at"),
    /**
     * The websites the key may be used from, as host names with an
     * optional leading `*.`, lower case (src/lib/dsn-protection.ts).
     * Intake refuses a request whose Origin or Referer names another host.
     * Empty: any website, and requests without either header.
     */
    allowedOrigins: text("allowed_origins", { mode: "json" })
      .$type<string[]>()
      .default([])
      .notNull(),
    /** Events a minute the key may send before intake answers 429 (10 to 1,200). */
    ratePerMinute: integer("rate_per_minute").notNull().default(1200),
  },
  (t) => [index("app_key_app_idx").on(t.appId)],
);

export type AppKey = typeof appKey.$inferSelect;

/** An app a person starred: first in the filter bar's list. */
export const appStar = sqliteTable(
  "app_star",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.appId] })],
);

/** An environment an app's events named, kept as intake first sees it. */
export const appEnvironment = sqliteTable(
  "app_environment",
  {
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    firstSeenAt: integer("first_seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.name] })],
);

export const ISSUE_STATUSES = ["unresolved", "resolved", "archived"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export const ISSUE_PRIORITIES = ["high", "medium", "low"] as const;
export type IssuePriority = (typeof ISSUE_PRIORITIES)[number];

/**
 * An issue: the events of an app that grouped together.
 * The events are in ClickHouse; this row keeps what people decide about
 * them. Made and moved on by the sync from ClickHouse (src/lib/errors-sync.ts).
 */
export const issue = sqliteTable(
  "issue",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    /** Counts up per app: the short id reads <APP SLUG>-<num>. */
    num: integer("num").notNull(),
    title: text("title").notNull(),
    culprit: text("culprit").notNull().default(""),
    level: text("level").notNull().default("error"),
    /** "error" (an exception) or "default" (a message). */
    type: text("type").notNull().default("error"),
    platform: text("platform").notNull().default(""),
    status: text("status", { enum: ISSUE_STATUSES })
      .notNull()
      .default("unresolved"),
    /** Why it is unresolved: "new", "ongoing" or "regressed". */
    substatus: text("substatus").notNull().default("new"),
    /** When the substatus last changed: new and regressed read ongoing a week on. */
    substatusAt: integer("substatus_at").notNull().default(0),
    priority: text("priority", { enum: ISSUE_PRIORITIES })
      .notNull()
      .default("high"),
    /** Once a person sets the priority, the level no longer moves it. */
    prioritySet: integer("priority_set", { mode: "boolean" })
      .default(false)
      .notNull(),
    assigneeId: text("assignee_id").references(() => user.id, {
      onDelete: "set null",
    }),
    firstSeen: integer("first_seen").notNull(),
    lastSeen: integer("last_seen").notNull(),
    /** Events counted by the sync since the issue was made. */
    timesSeen: integer("times_seen").notNull().default(0),
    resolvedAt: integer("resolved_at"),
    /** Archived until then; null with archived means for good. */
    archivedUntil: integer("archived_until"),
    /** When someone marked it reviewed, taking it off For review. */
    reviewedAt: integer("reviewed_at"),
    createdAt: integer("created_at").notNull(),
    /** The release its first event named, "" for none. */
    firstRelease: text("first_release").notNull().default(""),
    /** The release its latest event named, "" for none. */
    lastRelease: text("last_release").notNull().default(""),
    /**
     * "Resolve in the next release": the app's newest release when someone
     * asked ("" when it had none), and when. The issue resolves once a
     * release first seen after that reports in; events still naming this
     * release do not reopen it afterwards.
     */
    resolveAfter: text("resolve_after"),
    resolveAfterAt: integer("resolve_after_at"),
    /** The release that resolved it that way. */
    resolvedInRelease: text("resolved_in_release"),
    /**
     * The category of its latest event as sent or as the app's rules set
     * it, "" for none. Labels and merges are applied when read.
     */
    category: text("category").notNull().default(""),
    /**
     * How many grouping hashes it holds: 1, more after a merge (kept by
     * mergeIssues). The volume alerts read only the issues above 1.
     */
    hashCount: integer("hash_count").notNull().default(1),
  },
  (t) => [
    uniqueIndex("issue_app_num_idx").on(t.appId, t.num),
    index("issue_app_status_idx").on(t.appId, t.status, t.lastSeen),
    // The sync settles what is no longer new or regressed every few seconds.
    index("issue_substatus_idx").on(t.substatus, t.substatusAt),
    // Merged issues only: a few among many.
    index("issue_merged_idx")
      .on(t.appId)
      .where(sql`${t.hashCount} > 1`),
  ],
);

export type Issue = typeof issue.$inferSelect;

/**
 * Which grouping hashes an issue holds: one at first, more after a merge.
 * The hash is ClickHouse's UInt64 as a decimal string.
 */
export const issueHash = sqliteTable(
  "issue_hash",
  {
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    groupHash: text("group_hash").notNull(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.groupHash] }),
    index("issue_hash_issue_idx").on(t.issueId),
  ],
);

/** What happened to an issue: comments, and changes by people or the sync. */
export const issueActivity = sqliteTable(
  "issue_activity",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    /** Null for the sync's own entries (first seen, regressed). */
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    /** comment, resolved, unresolved, archived, regressed, priority, assigned, merged, first-seen. */
    kind: text("kind").notNull(),
    body: text("body").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("issue_activity_issue_idx").on(t.issueId, t.createdAt)],
);

/** When a person last opened an issue, for the unread dot. */
export const issueSeen = sqliteTable(
  "issue_seen",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    seenAt: integer("seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.issueId] })],
);

/**
 * A release of an app: made by the first event that names it, or by
 * sentry-cli's releases new.
 */
export const appRelease = sqliteTable(
  "app_release",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    /** First and latest arrival of an event naming it; null until one does. */
    firstSeen: integer("first_seen"),
    lastSeen: integer("last_seen"),
    events: integer("events").notNull().default(0),
    /** When sentry-cli finalized it. */
    releasedAt: integer("released_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("app_release_app_version_idx").on(t.appId, t.version),
    index("app_release_app_first_idx").on(t.appId, t.firstSeen),
  ],
);

export type AppRelease = typeof appRelease.$inferSelect;

/** An artifact bundle uploaded with sentry-cli: its source maps are in ClickHouse. */
export const artifactBundle = sqliteTable(
  "artifact_bundle",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    /** The sha1 of the zip, as the upload named it. */
    checksum: text("checksum").notNull(),
    release: text("release"),
    dist: text("dist"),
    /** Source maps stored from it. */
    maps: integer("maps").notNull(),
    /** JSON: the debug IDs of its maps. */
    debugIds: text("debug_ids").notNull(),
    /** Bytes of the zip. */
    size: integer("size").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("artifact_bundle_app_checksum_idx").on(t.appId, t.checksum),
    index("artifact_bundle_app_created_idx").on(t.appId, t.createdAt),
  ],
);

export type ArtifactBundle = typeof artifactBundle.$inferSelect;

/** How far the sync from ClickHouse has read, by events.inserted. */
export const errorsSync = sqliteTable("errors_sync", {
  id: integer("id").primaryKey(),
  receivedUpTo: integer("received_up_to").notNull(),
  keysPushedAt: integer("keys_pushed_at"),
});

/** How often a rule may alert for one issue: once per release, or at most every so many minutes. */
export const ISSUE_THROTTLES = [
  "release",
  "30",
  "60",
  "1440",
  "10080",
] as const;
export type IssueThrottle = (typeof ISSUE_THROTTLES)[number];

/**
 * An issue alert rule: when (a new issue, a regression, an escalation, or
 * so many events in so many minutes), if (priority, level, environment,
 * release, tags), then an on-call alert through its source, which holds
 * the page, the name, where its alerts go and who is paged
 * (src/lib/issue-alerts.ts).
 */
export const issueAlertRule = sqliteTable(
  "issue_alert_rule",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    sourceId: text("source_id")
      .notNull()
      .references(() => alertSource.id, { onDelete: "cascade" }),
    onNew: integer("on_new", { mode: "boolean" }).default(true).notNull(),
    onRegressed: integer("on_regressed", { mode: "boolean" })
      .default(true)
      .notNull(),
    onEscalating: integer("on_escalating", { mode: "boolean" })
      .default(false)
      .notNull(),
    /** So many events in eventMinutes; 0 is off. */
    eventCount: integer("event_count").default(0).notNull(),
    eventMinutes: integer("event_minutes").default(60).notNull(),
    /** The issue's priority at least this; "low" takes every issue. */
    minPriority: text("min_priority", { enum: ISSUE_PRIORITIES })
      .default("high")
      .notNull(),
    /** The event's level at least this; null takes every level. */
    minLevel: text("min_level"),
    /** JSON: the environments an event must be in; null for any. */
    environments: text("environments"),
    /** The release an event must name; a trailing * matches the start. Null for any. */
    release: text("release"),
    /** JSON: [key, value] pairs an event's tags must all have; null for none. */
    tags: text("tags"),
    /**
     * JSON: category keys, one of which the issue's category must read as
     * through the app's schema; null for any.
     */
    categories: text("categories"),
    throttle: text("throttle", { enum: ISSUE_THROTTLES })
      .default("release")
      .notNull(),
    enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
    createdAt: integer("created_at").notNull(),
    lastFiredAt: integer("last_fired_at"),
  },
  (t) => [
    index("issue_alert_rule_app_idx").on(t.appId),
    uniqueIndex("issue_alert_rule_source_idx").on(t.sourceId),
  ],
);

export type IssueAlertRule = typeof issueAlertRule.$inferSelect;

/**
 * When a rule alerted for an issue, by the release of the events that
 * did it ("" for none): what its throttle reads.
 */
export const issueAlertFire = sqliteTable(
  "issue_alert_fire",
  {
    ruleId: text("rule_id")
      .notNull()
      .references(() => issueAlertRule.id, { onDelete: "cascade" }),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    release: text("release").notNull().default(""),
    firedAt: integer("fired_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ruleId, t.issueId, t.release] }),
    index("issue_alert_fire_issue_idx").on(t.issueId),
  ],
);

/** An incident opened from an issue, or that an issue was added to. */
export const incidentIssue = sqliteTable(
  "incident_issue",
  {
    incidentId: text("incident_id")
      .notNull()
      .references(() => incident.id, { onDelete: "cascade" }),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.incidentId, t.issueId] }),
    index("incident_issue_issue_idx").on(t.issueId),
  ],
);

/** What a schema row describes. */
export const SCHEMA_KINDS = ["level", "category", "field"] as const;
export type SchemaKind = (typeof SCHEMA_KINDS)[number];

/**
 * A level, category or field of an app: seen when events first name it,
 * kept once a person or an agent says so, or added before any event does.
 * Applied when events and issues are read, so a change reaches old ones.
 */
export const schemaItem = sqliteTable(
  "schema_item",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: SCHEMA_KINDS }).notNull(),
    /** The value as events carry it: a level, a category, a tag key. */
    key: text("key").notNull(),
    kept: integer("kept", { mode: "boolean" }).notNull().default(false),
    /** Null reads as the key. */
    label: text("label"),
    /** A colour's name (SCHEMA_COLORS in src/lib/app-schema.ts); null for the default. */
    color: text("color"),
    /** Levels: OpenTelemetry's severity number, 1 to 24. */
    severity: integer("severity"),
    /** Categories and fields: their order, lowest first. */
    position: integer("position").notNull().default(0),
    /** Categories: left out of filters and lists. */
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    /** The key of another row of its kind this one reads as. */
    mergedInto: text("merged_into"),
    /** Categories: the team member who looks after it. */
    ownerId: text("owner_id").references(() => user.id, {
      onDelete: "set null",
    }),
    /** Fields: "text" or "number". */
    fieldType: text("field_type"),
    /** Fields: what a number counts, such as "ms". */
    unit: text("unit"),
    /** Fields: offered as a filter in Explore and a search on Issues. */
    filterable: integer("filterable", { mode: "boolean" })
      .notNull()
      .default(false),
    /** When events first and last named it; null for a row added before any did. */
    firstSeen: integer("first_seen"),
    lastSeen: integer("last_seen"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("schema_item_app_kind_key_idx").on(t.appId, t.kind, t.key),
  ],
);

export type SchemaItem = typeof schemaItem.$inferSelect;

/** What a rule tests: a tag by key, the logger, or one of the event's own fields. */
export const RULE_SUBJECTS = [
  "tag",
  "logger",
  "exception",
  "culprit",
  "title",
  "message",
] as const;
export type RuleSubject = (typeof RULE_SUBJECTS)[number];
export const RULE_MATCHES = ["is", "starts", "contains"] as const;
export type RuleMatch = (typeof RULE_MATCHES)[number];

/** Sets a level or a category for events that match, in order, first match wins. */
export const schemaRule = sqliteTable(
  "schema_rule",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    subject: text("subject", { enum: RULE_SUBJECTS }).notNull(),
    /** The tag's key, for subject "tag". */
    tagKey: text("tag_key"),
    match: text("match", { enum: RULE_MATCHES }).notNull(),
    value: text("value").notNull(),
    /** The level and the category it sets; at least one. */
    level: text("level"),
    category: text("category"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("schema_rule_app_idx").on(t.appId, t.position)],
);

export type SchemaRule = typeof schemaRule.$inferSelect;

/** How a schema change was made. */
export const SCHEMA_VIAS = ["dashboard", "api", "mcp"] as const;
export type SchemaVia = (typeof SCHEMA_VIAS)[number];

/**
 * One applied set of schema changes, with every row and rule it touched as
 * it was before and after, so it can be undone.
 */
export const schemaChange = sqliteTable(
  "schema_change",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    /** The person, or the person who made the API key; null once they are gone. */
    actorId: text("actor_id").references(() => user.id, {
      onDelete: "set null",
    }),
    actor: text("actor").notNull(),
    via: text("via", { enum: SCHEMA_VIAS }).notNull(),
    summary: text("summary").notNull(),
    /** JSON: the changes as given. */
    changes: text("changes").notNull(),
    /** JSON: the rows and rules touched, before and after. */
    touched: text("touched").notNull(),
    /** The change this one undid. */
    undoOf: text("undo_of"),
    undoneAt: integer("undone_at"),
  },
  (t) => [index("schema_change_app_at_idx").on(t.appId, t.at)],
);

export type SchemaChange = typeof schemaChange.$inferSelect;

/** A planned set of changes, applied by its id within 15 minutes. */
export const schemaPlan = sqliteTable(
  "schema_plan",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    /** The app's schema version when planned. */
    version: integer("version").notNull(),
    /** JSON: the changes, as checked. */
    changes: text("changes").notNull(),
    /** The API key that planned it; only it may apply it. */
    keyId: text("key_id").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("schema_plan_expires_idx").on(t.expiresAt)],
);

/**
 * A dashboard of the team's own, made of widgets.
 * Anyone on the team may make and change one.
 */
export const dashboard = sqliteTable(
  "dashboard",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("dashboard_team_idx").on(t.teamId)],
);

export type Dashboard = typeof dashboard.$inferSelect;

/**
 * What a widget shows: the measure over time, its total, its top groups,
 * text, or a log stream (a search's newest lines). The
 * column has no CHECK, so a new kind needs no migration.
 */
export const WIDGET_KINDS = [
  "bar",
  "line",
  "number",
  "table",
  "text",
  "stream",
] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];
export const WIDGET_WIDTHS = ["half", "full"] as const;
export type WidgetWidth = (typeof WIDGET_WIDTHS)[number];

/** One panel of a team's dashboard, in its place. */
export const dashboardWidget = sqliteTable(
  "dashboard_widget",
  {
    id: text("id").primaryKey(),
    dashboardId: text("dashboard_id")
      .notNull()
      .references(() => dashboard.id, { onDelete: "cascade" }),
    /** Its order on the dashboard, lowest first. */
    position: integer("position").notNull(),
    kind: text("kind", { enum: WIDGET_KINDS }).notNull(),
    /** "" for the name its query gives it. */
    title: text("title").notNull().default(""),
    /** JSON: the widget's query (WidgetQuery in src/lib/widgets.ts); null for text. */
    query: text("query"),
    /** Text widgets: what the team wrote. */
    body: text("body"),
    width: text("width", { enum: WIDGET_WIDTHS }).notNull().default("half"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("dashboard_widget_dashboard_idx").on(t.dashboardId, t.position),
  ],
);

export type DashboardWidget = typeof dashboardWidget.$inferSelect;

// ---------------------------------------------------------------------------
// OAuth 2.1 (src/lib/oauth.ts): StatOSS is its own
// authorization server, so an MCP client signs in as a person. Codes and
// tokens are kept as SHA-256 hashes, like API keys.

/**
 * A client that signs people in: registered by POST /oauth/register
 * (RFC 7591), or read from its client ID metadata document, the https
 * address that is its id. A document's copy is read again once
 * `expiresAt` has passed.
 */
export const oauthClient = sqliteTable("oauth_client", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["registered", "document"] }).notNull(),
  /** The name it gives; null shows its address instead. */
  name: text("name"),
  /** Its home page, as it gives it. */
  uri: text("uri"),
  /** JSON: where it may send people back, matched exactly. */
  redirectUris: text("redirect_uris").notNull(),
  /** A native client's loopback addresses match on any port (RFC 8252). */
  applicationType: text("application_type", {
    enum: ["web", "native"],
  }).notNull(),
  createdAt: integer("created_at").notNull(),
  /**
   * Documents: when the copy was read, and until when it is used as it is.
   * Registered clients: null until a grant is made; then how long the client
   * is kept once nothing holds a grant.
   */
  fetchedAt: integer("fetched_at"),
  expiresAt: integer("expires_at"),
});

export type OAuthClient = typeof oauthClient.$inferSelect;

/** The scopes a grant holds: reading, or reading and writing. */
export const OAUTH_SCOPES = ["read", "read write"] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

/** A code the consent page sent back: a minute to live, used once. */
export const oauthCode = sqliteTable(
  "oauth_code",
  {
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.id, { onDelete: "cascade" }),
    /** The person who approved. */
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: OAUTH_SCOPES }).notNull(),
    appId: text("app_id").references(() => app.id, { onDelete: "cascade" }),
    /** The address the tokens are for (RFC 8707). */
    resource: text("resource").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    /** PKCE, S256 only. */
    codeChallenge: text("code_challenge").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    /** Set when redeemed. A second try revokes what the first one got. */
    usedAt: integer("used_at"),
    grantId: text("grant_id"),
  },
  (t) => [index("oauth_code_expires_idx").on(t.expiresAt)],
);

/**
 * What a person allowed a client: one team, read or read and write,
 * optionally one app, for one address. Account, Connected apps lists them;
 * revoking one deletes it with its tokens.
 */
export const oauthGrant = sqliteTable(
  "oauth_grant",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: OAUTH_SCOPES }).notNull(),
    appId: text("app_id").references(() => app.id, { onDelete: "cascade" }),
    resource: text("resource").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    /** When its newest refresh token runs out; past it the grant is gone. */
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    index("oauth_grant_user_idx").on(t.userId),
    index("oauth_grant_team_idx").on(t.teamId),
  ],
);

export type OAuthGrant = typeof oauthGrant.$inferSelect;

/**
 * Access tokens (an hour) and refresh tokens (30 days, turned over on each
 * use). A turned-over refresh token is kept, revoked, until it would have
 * run out: one used again revokes the whole grant.
 */
export const oauthToken = sqliteTable(
  "oauth_token",
  {
    id: text("id").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrant.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["access", "refresh"] }).notNull(),
    tokenHash: text("token_hash").notNull(),
    /** At most the grant's; a refresh may ask for less. */
    scope: text("scope", { enum: OAUTH_SCOPES }).notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    uniqueIndex("oauth_token_hash_idx").on(t.tokenHash),
    index("oauth_token_grant_idx").on(t.grantId),
    index("oauth_token_expires_idx").on(t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// Logs. The lines live in ClickHouse; these are the team's settings, saved
// views and log alert rules.

/**
 * A team's daily cap and retention for logs. Without a row the team has
 * LOGS_DEFAULT_CAP_BYTES and LOGS_DEFAULT_RETENTION_DAYS (src/lib/logs-settings.ts).
 */
export const logsSetting = sqliteTable("logs_setting", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Bytes a day, counted as intake stores them, before intake refuses lines. */
  dailyCapBytes: integer("daily_cap_bytes").notNull(),
  /** Days a line is kept: 3, 7, 14 or 30. */
  retentionDays: integer("retention_days").notNull(),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").references(() => user.id, {
    onDelete: "set null",
  }),
});

export type LogsSetting = typeof logsSetting.$inferSelect;

/** The areas a saved view belongs to. */
export const VIEW_AREAS = ["logs", "issues", "explore"] as const;
export type ViewArea = (typeof VIEW_AREAS)[number];

/** A search and filters kept under a name for the team, opened by link. */
export const savedView = sqliteTable(
  "saved_view",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    area: text("area", { enum: VIEW_AREAS }).notNull(),
    name: text("name").notNull(),
    /** The area's search box as written. */
    query: text("query").notNull().default(""),
    /**
     * JSON: the filter bar's apps, environment and range, and what else the
     * area keeps (Issues' tab and sort).
     */
    filters: text("filters").notNull().default("{}"),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("saved_view_team_idx").on(t.teamId, t.area)],
);

export type SavedView = typeof savedView.$inferSelect;

/**
 * What a log alert watches for in its window: at least `threshold` lines
 * (match), fewer than `threshold` (fewer), or none at all (absent).
 */
export const LOG_ALERT_KINDS = ["match", "fewer", "absent"] as const;
export type LogAlertKind = (typeof LOG_ALERT_KINDS)[number];

/**
 * A log alert rule of an app: a search and a condition over a window, held
 * for `confirmMinutes` before it fires and false for `recoverMinutes`
 * before it resolves. Its source (kind "logs") holds the page, the name,
 * where its alerts go and who is paged, as an issue rule's does.
 */
export const logAlertRule = sqliteTable(
  "log_alert_rule",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => app.id, { onDelete: "cascade" }),
    sourceId: text("source_id")
      .notNull()
      .references(() => alertSource.id, { onDelete: "cascade" }),
    /** The search, as src/lib/log-query.ts reads it. */
    query: text("query").notNull().default(""),
    kind: text("kind", { enum: LOG_ALERT_KINDS }).notNull(),
    /** Lines in the window: at least this for match, fewer for fewer. */
    threshold: integer("threshold").default(1).notNull(),
    /** 1 to 1,440. */
    windowMinutes: integer("window_minutes").default(5).notNull(),
    /** 0 to 60: how long the condition holds before it fires. */
    confirmMinutes: integer("confirm_minutes").default(0).notNull(),
    /** 0 to 60: how long it is false before the alert resolves. */
    recoverMinutes: integer("recover_minutes").default(5).notNull(),
    /** JSON: the environments a line must be in; null for any. */
    environments: text("environments"),
    enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
    /** Since when the condition has held, while it does. */
    holdingSince: integer("holding_since"),
    /** Since when it has been false, while the rule is firing. */
    clearSince: integer("clear_since"),
    firing: integer("firing", { mode: "boolean" }).default(false).notNull(),
    lastCheckedAt: integer("last_checked_at"),
    /** Lines in the window at the last check. */
    lastCount: integer("last_count"),
    lastFiredAt: integer("last_fired_at"),
    /**
     * Why the rule is not counted: ClickHouse refused its search (skipped
     * until it is edited), or it was too heavy to count (skipped until
     * retryAt).
     */
    lastError: text("last_error"),
    /** When a rule set apart as too heavy is counted again; null for a refused one. */
    retryAt: integer("retry_at"),
    /**
     * Where the last counted window ended. The next window starts there
     * when that was within two windows, so consecutive windows tile.
     */
    lastWindowEnd: integer("last_window_end"),
    /**
     * When a count first found the rule's condition false: for fewer, at
     * least its threshold; for absent, a line. Until then a fewer or absent
     * rule does not fire, so one made before its app sends anything waits
     * for the first lines. Cleared when its condition is edited.
     */
    armedAt: integer("armed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("log_alert_rule_app_idx").on(t.appId),
    uniqueIndex("log_alert_rule_source_idx").on(t.sourceId),
  ],
);

export type LogAlertRule = typeof logAlertRule.$inferSelect;

// ---------------------------------------------------------------------------
// The server itself: what its admin set in the dashboard, and its probers.

/**
 * A setting saved in the dashboard (src/lib/settings.ts), as text. The
 * environment and config.yaml come before it. Read into memory at start
 * and after each save (src/db/settings.ts).
 */
export const serverSetting = sqliteTable("server_setting", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").references(() => user.id, {
    onDelete: "set null",
  }),
});

export const PROBER_SOURCES = ["self", "fly"] as const;
export type ProberSource = (typeof PROBER_SOURCES)[number];

/**
 * A prober that has polled this server, or that the dashboard started: its
 * name is what its checks are recorded under. Kept while it is offline, so
 * its label and region stay with its history.
 */
export const prober = sqliteTable("prober", {
  name: text("name").primaryKey(),
  /** What people see it called; null shows the name. */
  label: text("label"),
  region: text("region").notNull(),
  /** self: started by whoever runs the server. fly: a Fly.io machine the dashboard made. */
  source: text("source", { enum: PROBER_SOURCES }).default("self").notNull(),
  flyMachineId: text("fly_machine_id"),
  firstSeenAt: integer("first_seen_at").notNull(),
  /** When it last polled; null for one that was started and has not yet. */
  lastSeenAt: integer("last_seen_at"),
});

export type Prober = typeof prober.$inferSelect;

export const PROVISIONED_KINDS = [
  "account",
  "page",
  "monitor",
  "destination",
  "maintenance",
  "incident",
  "template",
  "legacy",
] as const;
export type ProvisionedKind = (typeof PROVISIONED_KINDS)[number];

/**
 * What config.yaml and the incident files made (src/lib/config-file): one
 * row for each thing, by the name the file gives it. A thing without a row
 * here was made in the dashboard, and the files never touch it.
 */
export const provisioned = sqliteTable(
  "provisioned",
  {
    kind: text("kind", { enum: PROVISIONED_KINDS }).notNull(),
    /** What the file calls it: a hostname, a page and a monitor's name. */
    key: text("key").notNull(),
    /** The id of the row it stands for. */
    itemId: text("item_id").notNull(),
    /** What the last apply left behind that the next one needs. */
    detail: text("detail", { mode: "json" })
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    /** When it was no longer in the file; what it made is put away then. */
    goneAt: integer("gone_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.key] }),
    index("provisioned_item_idx").on(t.itemId),
  ],
);

export type Provisioned = typeof provisioned.$inferSelect;
