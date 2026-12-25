import { OVERVIEW_MIN } from "./overview";
import { RULE_MATCHES, RULE_SUBJECTS, SCHEMA_KINDS } from "@/db/schema";
import { FIELD_TYPES, LIKES, SCHEMA_COLORS } from "./app-schema";
import { env } from "./env";
import { accountPaths, accountSchemas, accountTags } from "./openapi-account";
import { issuePaths, issueSchemas, issueTags } from "./openapi-issues";
import {
  logPaths,
  logSchemas,
  logTags,
  viewPaths,
  viewSchemas,
  viewTags,
} from "./openapi-logs";
import { projectPaths, projectSchemas, projectTag } from "./openapi-projects";
import {
  createPageOperation,
  deletePageOperation,
  pageApiSchemas,
  pageSettingsPaths,
  pageSettingsTag,
} from "./openapi-pages";
import {
  appsApiPaths,
  appsApiSchemas,
  appsApiTags,
  mergePaths,
  onCallPaths,
  onCallSchemas,
  onCallTag,
} from "./openapi-apps";

/**
 * The OpenAPI document for /api/v1, written by hand next to the handlers
 * and served at /api/v1/openapi.json. The docs reference is rendered from
 * this object, so the two cannot drift apart without the drift showing.
 */

type Schema = Record<string, unknown>;

const str = (description: string, extra: Schema = {}): Schema => ({
  type: "string",
  description,
  ...extra,
});
const num = (description: string, extra: Schema = {}): Schema => ({
  type: "number",
  description,
  ...extra,
});
/** A whole number. */
const int = (description: string, extra: Schema = {}): Schema => ({
  type: "integer",
  description,
  ...extra,
});
const bool = (description: string): Schema => ({
  type: "boolean",
  description,
});
/** OpenAPI 3.1 spells "or null" as a type list, or a oneOf for a reference. */
const nullable = (schema: Schema): Schema =>
  typeof schema.type === "string"
    ? { ...schema, type: [schema.type, "null"] }
    : { oneOf: [schema, { type: "null" }] };
const ref = (name: string): Schema => ({
  $ref: `#/components/schemas/${name}`,
});
const list = (items: Schema): Schema => ({ type: "array", items });
const obj = (
  properties: Record<string, Schema>,
  required: string[] = [],
): Schema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
});

const TIME = str("ISO 8601, UTC.", { format: "date-time" });

export const schemas: Record<string, Schema> = {
  ...projectSchemas,
  Error: obj(
    {
      error: obj(
        {
          code: str(
            "A short machine-readable reason: unauthenticated, read_only, forbidden, not_found, bad_request, conflict, limit_reached, too_broad, rate_limited, suspended, out_of_reach, internal, unavailable.",
          ),
          message: str("What went wrong, in words."),
        },
        ["code", "message"],
      ),
    },
    ["error"],
  ),
  Key: obj({
    id: str("The key's id."),
    name: str("The name given at creation."),
    access: str("read, or write for read and write.", {
      enum: ["read", "write"],
    }),
    pageId: nullable(
      str("The one page the key reaches, or null for every page."),
    ),
    createdAt: TIME,
  }),
  Page: obj({
    id: str("The page id. Use it in every page route."),
    name: str("Shown in the headline."),
    slug: str("The address label under the root domain."),
    projectId: nullable(str("The project it is in, from GET /projects.")),
    url: str("Where the page is served for visitors."),
    customDomain: nullable(str("The owner's own hostname, if one is set.")),
    description: nullable(str("One line under the headline.")),
    supportUrl: nullable(str("A link under the headline.")),
    timezone: str(
      "The IANA zone the page shows times in until a visitor's browser has loaded it; visitors then see their own.",
    ),
    uptimeTarget: nullable(num("The uptime target in percent, e.g. 99.9.")),
    passwordProtected: bool("Whether visitors need the page's password."),
    private: bool(
      "Whether only the people and email domains the owner allows can see the page.",
    ),
    showDeploys: bool("Whether deploy markers are drawn on the public page."),
    showLocations: bool(
      "Whether the public page shows each region under the strips: a lane of its checks and its response times.",
    ),
    latencyLocations: nullable({
      ...list(
        str(
          "A region: europe, north-america, south-america, africa, asia or oceania.",
        ),
      ),
      description:
        "The regions whose readings count toward response times and slow alerts. The others count toward up and down only. Null: Europe, where StatOSS runs.",
    }),
    homePlaces: nullable({
      ...list(str("A place, by name: office.")),
      description:
        "The place each region's checks run from, one per region at most; the other places there only look again at failures and slow readings. A region left out runs from its fastest place. Null: every region's fastest.",
    }),
    uptimeRegions: nullable({
      ...list(str("A region, as in latencyLocations.")),
      description:
        "The regions whose checks count toward uptime: a monitor down from one of them is down. The others are still checked and shown. Null: all of them.",
    }),
    accent: nullable(
      str("The accent colour as #rrggbb, for links and buttons."),
    ),
    theme: str("auto follows the visitor's system; light or dark fixes it.", {
      enum: ["auto", "light", "dark"],
    }),
    noindex: bool("Whether search engines are asked to leave the page out."),
    range: str("The range the page opens on.", {
      enum: ["24h", "7d", "30d", "90d", "1y"],
    }),
    poweredBy: bool(
      'Whether the footer says "Powered by StatOSS". The server setting poweredBy can take it off every page.',
    ),
    customCss: nullable(
      str(
        "The page's own CSS, put on the public page after StatOSS's. Null for none.",
      ),
    ),
    footerLinks: {
      ...list(
        obj({
          label: str("Up to 40 characters."),
          url: str("An https, http or mailto address."),
        }),
      ),
      description: "The page's own links in its footer, in order.",
    },
    foldGroups: bool("Whether the page shows its groups folded."),
    overview: bool(
      `Whether the page lists its monitors by name with their state under the headline, on a page with ${OVERVIEW_MIN} monitors or more.`,
    ),
    overviewHidden: {
      ...list(str("A monitor id.")),
      description:
        "Monitors left out of that list. One that is down, slow or in an open incident is listed anyway.",
    },
    vendorsCount: bool(
      "Whether components that follow a vendor count in the headline status.",
    ),
    logoUrl: nullable(
      str("Where the logo is served, or null when there is none."),
    ),
    faviconUrl: nullable(
      str("Where the favicon is served, or null when there is none."),
    ),
    createdAt: TIME,
  }),
  PagePatch: obj({
    name: str("1 to 80 characters."),
    projectId: str(
      "The project to move the page to, from GET /projects. The apps that show on it move with it. A key held to one page cannot move it.",
    ),
    slug: str(
      "The address under /s/ on this server: 3 to 40 lowercase letters, digits and hyphens. The old address stops working.",
    ),
    description: nullable(str("Up to 200 characters. Null clears it.")),
    supportUrl: nullable(
      str(
        "Starts with http://, https:// or mailto:, up to 300 characters. Null clears it.",
      ),
    ),
    uptimeTarget: nullable(
      num("90 to 99.999. Null turns the error budget off."),
    ),
    timezone: str("An IANA zone such as Europe/Copenhagen."),
    showDeploys: bool("Draw deploy markers on the public page."),
    showLocations: bool("Show each region under the strips."),
    latencyLocations: nullable({
      ...list(
        str("A region, by name. A location's name stands for its region."),
      ),
      description:
        "The regions whose readings count toward response times and slow alerts. Null: Europe.",
    }),
    homePlaces: nullable({
      ...list(str("A place, by name.")),
      description:
        "The place each region's checks run from, one per region at most; the other places there only look again at failures and slow readings. A region left out runs from its fastest place. Null: every region's fastest.",
    }),
    uptimeRegions: nullable({
      ...list(str("A region, by name.")),
      description:
        "The regions whose checks count toward uptime. Null or every region: all, including ones added later.",
    }),
    accent: nullable(str("#rrggbb, for links and buttons. Null clears it.")),
    theme: str("auto follows the visitor's system; light or dark fixes it.", {
      enum: ["auto", "light", "dark"],
    }),
    noindex: bool("true asks search engines to leave the page out."),
    range: str(
      "The range the page opens on, within the server's history: 24h, 7d, 30d, 90d or 1y.",
      { enum: ["24h", "7d", "30d", "90d", "1y"] },
    ),
    poweredBy: bool('false leaves "Powered by StatOSS" out of the footer.'),
    customCss: nullable(
      str(
        "CSS of the page's own, up to 20,000 characters, put on the public page after StatOSS's. It may not contain \"<\"; inside a string write \\3c. Null or empty clears it.",
        { maxLength: 20000 },
      ),
    ),
    footerLinks: {
      ...list(
        obj(
          {
            label: str("Up to 40 characters.", { maxLength: 40 }),
            url: str("An https, http or mailto address, up to 500 characters."),
          },
          ["label", "url"],
        ),
      ),
      description:
        "The footer's own links, at most 5, in order. Replaces the list; an empty list clears it.",
    },
    foldGroups: bool("Show the page's groups folded."),
    overview: bool(
      `List the monitors by name with their state under the headline, on a page with ${OVERVIEW_MIN} monitors or more.`,
    ),
    overviewHidden: nullable({
      ...list(str("A monitor id on this page.")),
      description:
        "Monitors to leave out of that list; one that is down, slow or in an open incident is listed anyway. Null or an empty list: none.",
    }),
    vendorsCount: bool(
      "Count components that follow a vendor in the headline status.",
    ),
  }),
  ...pageApiSchemas,
  Monitor: obj({
    id: str("The monitor id."),
    pageId: str("The page it is on."),
    name: str("Shown on the page."),
    type: str("What is checked.", {
      enum: [
        "http",
        "tcp",
        "dns",
        "ping",
        "certificate",
        "domain",
        "heartbeat",
        "component",
      ],
    }),
    target: str("The URL, host and port, or record, in words."),
    url: nullable(str("http: the URL requested.")),
    host: nullable(str("tcp, dns, ping, certificate, domain: the hostname.")),
    port: nullable(int("tcp and certificate: the port.")),
    dnsType: nullable(str("dns: A, AAAA, CNAME, MX, TXT or NS.")),
    dnsExpect: nullable(str("dns: text an answer must contain.")),
    warnDays: nullable(
      int("certificate and domain: fails this many days before expiry."),
    ),
    expiresAt: nullable(
      str(
        "certificate and domain: when the certificate or the registration expires, ISO 8601, as the newest check read it.",
      ),
    ),
    heartbeat: nullable(
      obj({
        periodSeconds: nullable(int("Seconds between expected pings.")),
        graceSeconds: nullable(int("Seconds of grace after the period.")),
        lastPingAt: nullable(TIME),
        pingUrl: nullable(
          str(
            "The address the job requests, by GET or POST, each time it runs. Only for a key with write access; null for a read key.",
          ),
        ),
      }),
    ),
    group: nullable(
      str(
        "Monitors with the same group are shown together, where the group's first monitor stands. A body may send it as group or groupName.",
      ),
    ),
    method: nullable(
      str("http: the request method.", {
        enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      }),
    ),
    expectStatus: nullable(
      int(
        "http: the exact status expected, or null for any 2xx. Redirects are followed and the last answer judged, unless this is 300 to 399: then nothing is followed and the first answer must have it.",
      ),
    ),
    keyword: nullable(
      str(
        "http: text the body must contain, or must not. tcp: text the server's greeting must contain.",
      ),
    ),
    keywordMode: nullable(
      str("present or absent.", { enum: ["present", "absent"] }),
    ),
    slowThresholdMs: nullable(
      int("A successful response slower than this is slow."),
    ),
    intervalSeconds: nullable(
      int(
        "Seconds between its checks, when longer than the server's check interval. Null: the server's.",
      ),
    ),
    slowThresholds: nullable({
      type: "object",
      additionalProperties: { type: "integer" },
      description:
        "Some regions' own thresholds, region to ms: a reading from one is slow above its number instead. Null: slowThresholdMs everywhere.",
    }),
    latencyLocations: nullable({
      ...list(str("A region, by name.")),
      description:
        "The monitor's own regions for response times. Null: its page's.",
    }),
    homePlaces: nullable({
      ...list(str("A place or a region, by name.")),
      description:
        "Overrides the page's homePlaces region by region: a place runs that region's checks, a region name leaves it to its fastest place. A region left out, or null, follows the page.",
    }),
    pinnedRegion: nullable(
      str(
        "Checked from this region alone, for a site that lets only its fixed IP in. Null: every region.",
      ),
    ),
    vendorUrl: nullable(str("component: the vendor status page it follows.")),
    vendorComponent: nullable(
      str("component: one component on the vendor's page, by name."),
    ),
    position: int(
      "Order on the page, from 0. Set by position on create and update, or by PUT /pages/{pageId}/monitors/order.",
    ),
    archivedAt: nullable(
      str(
        "When it was archived, ISO 8601: off the page and its feeds, not checked, not counted toward the server's limits, its history kept. Null for a live monitor.",
        { format: "date-time" },
      ),
    ),
    status: str("up, slow, down or unknown before the first check.", {
      enum: ["up", "slow", "down", "unknown"],
    }),
    since: nullable(TIME),
    downFrom: nullable({
      ...list(str("A region, by name: North America.")),
      description:
        "While down from some regions and up in the others: those regions. Null when not down, or down everywhere.",
    }),
    lastCheck: nullable(
      obj({
        at: TIME,
        ok: bool("Whether it passed."),
        statusCode: nullable(
          int("http: the status received; after redirects, the last hop's."),
        ),
        latencyMs: nullable(int("The response time, in milliseconds.")),
        error: nullable(str("Why it failed, when it did.")),
      }),
    ),
    uptime24h: nullable(
      num("Share of checks passed in the last 24 hours, in percent."),
    ),
    latencyMs24h: nullable(
      num(
        "Median response time over the last 24 hours, as the page shows it: each counted region levelled to its fastest shared place, several regions averaged. Null for heartbeat, certificate and domain monitors.",
      ),
    ),
    createdAt: TIME,
  }),
  MonitorInput: obj(
    {
      name: str(
        "1 to 80 characters. Left out on a new monitor, the host of url or host. Required for heartbeat and component.",
        { maxLength: 80 },
      ),
      type: str("http unless given. Cannot change after creation.", {
        enum: [
          "http",
          "tcp",
          "dns",
          "ping",
          "certificate",
          "domain",
          "heartbeat",
          "component",
        ],
      }),
      url: str(
        "http: a URL, http or https. Without a scheme, https:// is added.",
      ),
      host: str("tcp, dns, ping, certificate, domain: a hostname."),
      port: int(
        "tcp: required. certificate: defaults to 443; on 25, 587 and 2525 the check asks for SMTP's STARTTLS before the handshake.",
        {
          minimum: 1,
          maximum: 65535,
        },
      ),
      dnsType: str("dns: A (default), AAAA, CNAME, MX, TXT or NS.", {
        enum: ["A", "AAAA", "CNAME", "MX", "TXT", "NS"],
      }),
      dnsExpect: str(
        "dns: text an answer must contain, up to 500 characters.",
        {
          maxLength: 500,
        },
      ),
      warnDays: int("certificate: default 14. domain: default 30.", {
        minimum: 1,
        maximum: 365,
      }),
      periodMinutes: int(
        "heartbeat: required, minutes between pings, 1 to 44640.",
        { minimum: 1, maximum: 44640 },
      ),
      graceMinutes: int(
        "heartbeat: minutes of grace after the period, 0 to 10080. Default 0.",
        { minimum: 0, maximum: 10080 },
      ),
      groupName: str(
        "The group it is shown in, up to 60 characters; empty or null for none. Answers call it group.",
        { maxLength: 60 },
      ),
      group: str(
        "The same as groupName, under the name answers use. Sent with groupName, the two must agree.",
        { maxLength: 60 },
      ),
      position: int(
        "Its place in the page's order, from 0; past the end is the end, and the others keep their order around it. Left out, a new monitor goes last and a changed one stays.",
        { minimum: 0 },
      ),
      archived: bool(
        "On a change only. true archives it: off the page and its feeds, not checked, not counted toward the server's limits, its history kept, and an automatic incident or alert it left open resolved. false restores it, last on the page, within the server's monitor limit (422 when there is no room).",
      ),
      slowThresholdMs: int(
        "http, tcp, dns, ping: 1 to 9999, under the check timeout.",
        { minimum: 1, maximum: 9999 },
      ),
      intervalSeconds: nullable(
        int(
          "Seconds between its checks: from the server's check interval to 86400, a day. Null or the server's interval: the server's. Left out on an update, it stays.",
          { maximum: 86400 },
        ),
      ),
      slowThresholds: nullable({
        type: "object",
        additionalProperties: { type: "integer", minimum: 1, maximum: 9999 },
        description:
          'http, tcp, dns, ping: some regions\' own thresholds, region to ms (1 to 9999), e.g. {"north-america": 800}. A reading from one is slow above its number instead of slowThresholdMs. Null: none. Left out on an update, they stay.',
      }),
      latencyLocations: nullable({
        ...list(
          str("A region, by name. A location's name stands for its region."),
        ),
        description:
          "http, tcp, dns, ping: the regions whose readings count toward response time and slowness. Null: the page's. Left out on an update, it stays.",
      }),
      homePlaces: nullable({
        ...list(str("A place or a region, by name.")),
        description:
          "http, tcp, dns, ping, certificate, domain: overrides the page's homePlaces region by region: a place runs that region's checks, a region name leaves it to its fastest place. A region left out, or null, follows the page. Left out on an update, it stays.",
      }),
      pinnedRegion: nullable(
        str(
          "http, tcp, dns, ping, certificate, domain: check from this region alone (europe, north-america, south-america, africa, asia, oceania). Null or empty: every region. Left out on an update, it stays.",
        ),
      ),
      vendorUrl: str(
        "component: a vendor's status page to follow (Statuspage, incident.io, Instatus, Better Stack, status.io, Sorry, StatOSS, or Slack's or Heroku's), e.g. https://www.githubstatus.com.",
      ),
      vendorComponent: str(
        "component: one component on the vendor's page, by name, up to 200 characters. Left out, the whole page is followed.",
        { maxLength: 200 },
      ),
      method: str("http: GET (default), HEAD, POST, PUT, PATCH or DELETE.", {
        enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      }),
      headers: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          "http: request headers as name to value. A name is letters, digits and hyphens; a value has no line breaks or other control characters. Up to 4000 characters in all. Stored, never returned.",
      },
      body: str(
        "http: sent as-is with methods that take one, up to 10,000 characters. Stored, never returned.",
        { maxLength: 10_000 },
      ),
      expectStatus: int(
        "http: the exact status to pass on, 100 to 599; left out, any 2xx. Redirects (301, 302, 303, 307, 308) are followed up to five hops and the last answer is judged, unless this is 300 to 399: then nothing is followed and the first answer must have this status.",
        { minimum: 100, maximum: 599 },
      ),
      keyword: str(
        "http: text the body must contain, or must not (keywordMode). tcp: text the server's greeting must contain within the timeout, such as 220 for SMTP or SSH-2.0; left out, connecting is enough. Up to 200 characters.",
        { maxLength: 200 },
      ),
      keywordMode: str("present or absent.", { enum: ["present", "absent"] }),
    },
    [],
  ),
  Update: obj({
    id: str("The update id."),
    status: str(
      "The incident's status when it was posted. Imported history can carry in-progress, or the other service's own words.",
    ),
    body: str("The words."),
    createdAt: TIME,
  }),
  StatusIncident: obj({
    id: str("The incident id."),
    kind: str("incident or maintenance.", {
      enum: ["incident", "maintenance"],
    }),
    title: str("The title."),
    status: str("The current status."),
    impact: str("none, degraded, partial or major."),
    startedAt: int("Epoch milliseconds."),
    endsAt: nullable(int("Epoch milliseconds; maintenance only.")),
    resolvedAt: nullable(int("Epoch milliseconds.")),
    auto: bool("Opened by a monitor going down."),
    postmortem: nullable(str("The post-mortem, if one was written.")),
    monitors: list(
      obj({
        id: str("The monitor id."),
        name: str("Its name."),
        impact: str(
          "incident: the state its row shows while open, none, degraded, partial or major; its checks still win when they say worse.",
        ),
      }),
    ),
    updates: list(
      obj({
        id: str("The update id."),
        status: str("The status when it was posted."),
        body: str("The words."),
        createdAt: int("Epoch milliseconds."),
      }),
    ),
  }),
  Incident: obj({
    id: str("The incident id."),
    kind: str("incident or maintenance.", {
      enum: ["incident", "maintenance"],
    }),
    title: str("The title."),
    status: str(
      "investigating, identified, monitoring or resolved; scheduled or completed for maintenance.",
    ),
    impact: str("none, degraded, partial or major.", {
      enum: ["none", "degraded", "partial", "major"],
    }),
    startedAt: TIME,
    endsAt: nullable(TIME),
    resolvedAt: nullable(TIME),
    automatic: bool("Opened by a monitor going down."),
    remind: nullable(
      list(
        str(
          'maintenance: the reminders subscribers get before it starts, "day" and "hour". Null for an incident.',
        ),
      ),
    ),
    repeat: nullable(
      obj({
        every: str("weekly, monthly or monthly-weekday.", {
          enum: ["weekly", "monthly", "monthly-weekday"],
        }),
        timezone: str("The zone its time repeats in."),
        seriesId: str("The repeating entry every window from it shares."),
        stoppedAt: nullable(TIME),
      }),
    ),
    postmortem: nullable(str("The post-mortem, once written.")),
    monitors: list(
      obj({
        id: str("The monitor id."),
        name: str("Its name."),
        impact: str(
          "incident: the state its row shows while open, none, degraded, partial or major; its checks still win when they say worse.",
        ),
      }),
    ),
    updates: list(ref("Update")),
  }),
  IncidentInput: obj(
    {
      kind: str("incident (default) or maintenance.", {
        enum: ["incident", "maintenance"],
      }),
      title: str("1 to 120 characters."),
      status: str(
        "incident: investigating (default), identified or monitoring.",
      ),
      impact: str("incident: none, degraded, partial (default) or major."),
      message: str(
        "The first update or the notice, up to 4000 characters. Left empty, a standard line is used.",
      ),
      startsAt: str("maintenance: ISO 8601."),
      endsAt: str("maintenance: ISO 8601, within 7 days of the start."),
      monitorIds: list(
        str(
          "Monitor ids. Empty means the whole page. Each row takes the incident's impact; use monitors for a state each.",
        ),
      ),
      monitors: list(
        obj(
          {
            id: str("A monitor id."),
            impact: str(
              "incident: the state its row shows while open, none, degraded, partial or major. Left out, the incident's impact. With monitors named, the incident's impact becomes the worst of theirs.",
            ),
          },
          ["id"],
        ),
      ),
      startedAt: str(
        "incident: when it began, ISO 8601, up to a year back. Default now.",
      ),
      resolvedAt: str(
        "incident: when it ended, ISO 8601, for one entered after it was over. Nobody is told.",
      ),
      notify: bool(
        "false keeps subscribers out of it: an incident's first update, or a maintenance window at the start and the end. Default true.",
      ),
      remind: list(
        str(
          'maintenance: when subscribers are reminded before it starts, "day" and "hour". Default ["hour"]; [] for none.',
        ),
      ),
      repeat: str(
        "maintenance: weekly (the same weekday), monthly (the same date, or the month's last day) or monthly-weekday (the second Tuesday, the last Friday). Each window after the first is planned a week before it starts.",
        { enum: ["weekly", "monthly", "monthly-weekday"] },
      ),
      timezone: str(
        "maintenance with repeat: the IANA zone the time repeats in, e.g. Europe/Copenhagen. Default UTC.",
      ),
    },
    ["title"],
  ),
  IncidentPatch: obj({
    title: str("1 to 120 characters."),
    impact: str("incident: none, degraded, partial or major."),
    startsAt: str("maintenance: ISO 8601."),
    endsAt: str("maintenance: ISO 8601."),
    remind: list(
      str('maintenance: "day" and "hour", the reminders before it starts.'),
    ),
    monitorIds: list(str("Monitor ids. Empty means the whole page.")),
    monitors: list(
      obj(
        {
          id: str("A monitor id."),
          impact: str("incident: none, degraded, partial or major."),
        },
        ["id"],
      ),
    ),
    postmortem: nullable(str("Up to 20,000 characters. Null clears it.")),
    repeat: nullable(
      str(
        "maintenance: null stops the repeating entry this window was planned from. The windows already planned stay.",
      ),
    ),
  }),
  UpdateInput: obj(
    {
      status: str(
        "incident: investigating, identified, monitoring or resolved. maintenance: completed ends it now.",
      ),
      message: str("The update. Required unless status is completed."),
      notify: bool("false posts it without telling subscribers. Default true."),
    },
    ["message"],
  ),
  Deploy: obj({
    id: str("The deploy id."),
    pageId: str("The page."),
    version: str("What was deployed."),
    url: nullable(str("Where the release lives.")),
    note: nullable(str("A line about it.")),
    monitorIds: nullable(
      list(str("The monitors it touched, or null for the whole page.")),
    ),
    at: TIME,
    createdAt: TIME,
  }),
  DeployInput: obj(
    {
      version: str("1 to 80 characters: a version, a tag, a commit."),
      url: str("http or https, up to 500 characters."),
      note: str("Up to 500 characters."),
      at: str(
        "ISO 8601. Defaults to now; up to a year back and not more than five minutes ahead.",
      ),
      monitorIds: list(str("Monitor ids. Empty means the whole page.")),
    },
    ["version"],
  ),
  ...accountSchemas,
};

const SEEN = (what: string) =>
  nullable(
    str(`When events ${what} named it, ISO 8601; null for one added before.`, {
      format: "date-time",
    }),
  );
const KEPT = bool("Kept by someone; false while it is only seen.");
const MERGED = nullable(
  str("The key of the row of its kind it reads as, if merged."),
);
const COLOR = str("A colour by name.", { enum: [...SCHEMA_COLORS] });

/** Apps and their schemas: in the document once errors are open to every team. */
export const appSchemas: Record<string, Schema> = {
  App: obj({
    id: str("The app id."),
    name: str("The app's name."),
    slug: str("Unique in the team. Works wherever an app id does."),
    num: int("The number in its DSN."),
    platform: nullable(
      str("What the setup snippet is written for, such as node or python."),
    ),
    pageId: nullable(str("The status page it shows on, if any.")),
    projectId: nullable(str("The project it is in, from GET /projects.")),
    errorsShare: int(
      "The percent of the team's monthly errors the app may use; past it intake refuses the app's errors until the month turns.",
      { minimum: 1, maximum: 100 },
    ),
    repository: nullable(
      str(
        "The GitHub repository its code is in, as owner/name. Coding agents open its issues in this project.",
      ),
    ),
    createdAt: TIME,
  }),
  SchemaLevel: obj({
    key: str("The level as events carry it, lowercase."),
    label: str("The name shown; the key unless one is set."),
    color: COLOR,
    severity: int("OpenTelemetry's severity number, 1 to 24.", {
      minimum: 1,
      maximum: 24,
    }),
    like: str("The severity range it ranks in.", { enum: [...LIKES] }),
    kept: KEPT,
    builtIn: bool("One of Sentry's five: fatal, error, warning, info, debug."),
    mergedInto: MERGED,
    firstSeen: SEEN("first"),
    lastSeen: SEEN("last"),
  }),
  SchemaCategory: obj({
    key: str("The category as events carry it in the statoss.category tag."),
    label: str("The name shown; the key unless one is set."),
    color: COLOR,
    position: int("Order, lowest first."),
    hidden: bool("Left out of filters and lists."),
    owner: nullable(
      obj({
        id: str("The team member's id."),
        email: str("Their email."),
      }),
    ),
    kept: KEPT,
    mergedInto: MERGED,
    firstSeen: SEEN("first"),
    lastSeen: SEEN("last"),
  }),
  SchemaField: obj({
    key: str("The tag key."),
    label: str("The name shown; the key unless one is set."),
    type: str("text or number.", { enum: [...FIELD_TYPES] }),
    unit: nullable(str("What a number counts, such as ms.")),
    filterable: bool("A filter in Explore and a key:value search on Issues."),
    kept: KEPT,
    builtIn: bool("A tag every event carries, such as release or browser."),
    mergedInto: MERGED,
    position: int("Order, lowest first."),
    firstSeen: SEEN("first"),
    lastSeen: SEEN("last"),
  }),
  SchemaRule: obj({
    id: str("The rule id."),
    position: int(
      "Order, from 0; of the rules that set a level, the first match sets it, categories the same.",
    ),
    subject: str("What it tests.", { enum: [...RULE_SUBJECTS] }),
    tagKey: nullable(str("The tag, for subject tag.")),
    match: str("is, starts with, or contains.", { enum: [...RULE_MATCHES] }),
    value: str("What it tests for."),
    level: nullable(str("The level it sets.")),
    category: nullable(str("The category it sets.")),
  }),
  AppSchema: obj({
    app: ref("App"),
    version: int(
      "Counts the app's changes; a plan made before a later one is refused.",
    ),
    levels: list(ref("SchemaLevel")),
    categories: list(ref("SchemaCategory")),
    fields: list(ref("SchemaField")),
    rules: list(ref("SchemaRule")),
  }),
  SchemaChangeInput: obj(
    {
      op: str(
        "keep, set, move, merge, unmerge or remove a level, category or field; add_rule, move_rule or remove_rule.",
        {
          enum: [
            "keep",
            "set",
            "move",
            "merge",
            "unmerge",
            "remove",
            "add_rule",
            "move_rule",
            "remove_rule",
          ],
        },
      ),
      kind: str("Every op but the rule ones.", { enum: [...SCHEMA_KINDS] }),
      key: str("The value as events carry it: a level, a category, a tag key."),
      label: nullable(
        str("set: the name shown, up to 60 characters. Null shows the key."),
      ),
      color: nullable(
        str("set, level or category. Null for the default.", {
          enum: [...SCHEMA_COLORS],
        }),
      ),
      like: str("set, level: the severity range it ranks in.", {
        enum: [...LIKES],
      }),
      severity: int("set, level: 1 to 24, inside the range of like.", {
        minimum: 1,
        maximum: 24,
      }),
      hidden: bool("set, category: left out of filters and lists."),
      owner: nullable(
        str("set, category: a team member's email or id. Null for none."),
      ),
      type: str("set, field.", { enum: [...FIELD_TYPES] }),
      unit: nullable(str("set, field: up to 16 characters, such as ms.")),
      filterable: bool(
        "set, field: a filter in Explore and a search on Issues.",
      ),
      position: int("move, move_rule, add_rule: the place, from 0.", {
        minimum: 0,
      }),
      into: str("merge: the key of its kind it reads as from then on."),
      id: str("move_rule, remove_rule: the rule id."),
      rule: obj(
        {
          subject: str("What it tests.", { enum: [...RULE_SUBJECTS] }),
          tagKey: str("The tag, for subject tag."),
          match: str("is (default), starts or contains.", {
            enum: [...RULE_MATCHES],
          }),
          value: str("Up to 200 characters."),
          level: str("The level it sets."),
          category: str("The category it sets."),
        },
        ["subject", "value"],
      ),
    },
    ["op"],
  ),
  SchemaEffect: obj({
    what: str("The row or rule, in words: category billing."),
    action: str("What happened to it.", {
      enum: ["added", "changed", "removed"],
    }),
    before: nullable({
      type: "object",
      description: "Its settings before; null when added.",
    }),
    after: nullable({
      type: "object",
      description: "Its settings after; null when removed.",
    }),
  }),
  SchemaPlan: obj({
    handle: nullable(
      str(
        "Give it to apply, with the same key. Null when there is no change to apply.",
      ),
    ),
    expiresAt: nullable({
      ...TIME,
      description: "When the handle stops working; null without a handle.",
    }),
    version: int("The schema's version the plan was made against."),
    summary: str("What the changes do, in words."),
    effects: list(ref("SchemaEffect")),
    warnings: list(
      str("Something to know first, such as issues a merge moves."),
    ),
    confirm: bool(
      "A merge or a remove: an agent asks its person before applying.",
    ),
    changes: {
      ...list(ref("SchemaChangeInput")),
      description:
        "Only with desired: the changes the server worked out from it, empty for none.",
    },
  }),
  SchemaChange: obj({
    id: str("The change id. Undo takes it."),
    at: TIME,
    actor: str("Who: a person's email or an API key."),
    via: str("How.", { enum: ["dashboard", "api", "mcp"] }),
    summary: str("What it did, in words."),
    undoOf: nullable(str("The change this one undid.")),
  }),
  SchemaChangeEntry: obj({
    id: str("The change id. Undo takes it."),
    at: TIME,
    actor: str("Who: a person's email or an API key."),
    via: str("How.", { enum: ["dashboard", "api", "mcp"] }),
    summary: str("What it did, in words."),
    undoOf: nullable(str("The change this one undid.")),
    undoneAt: nullable(TIME),
    effects: list(ref("SchemaEffect")),
  }),
  SchemaApplied: obj({
    change: ref("SchemaChange"),
    effects: list(ref("SchemaEffect")),
    schema: ref("AppSchema"),
  }),
};

const PAGE_PARAM = {
  name: "pageId",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The page id, from GET /pages.",
};

const errors = (...codes: number[]) =>
  Object.fromEntries(
    codes.map((c) => [
      String(c),
      {
        description:
          c === 401
            ? "No key, or a key that is not valid."
            : c === 403
              ? "A read-only key on a write route, or a key whose maker cannot open the team now: a key works while the person who made it can open the team."
              : c === 404
                ? "Nothing by that id that this key reaches."
                : c === 409
                  ? "Something changed since: plan again, or undo the later change first."
                  : c === 422
                    ? "A limit of this server is reached."
                    : c === 429
                      ? "More than 120 requests in a minute on this key. Retry-After says in how many seconds the minute is up."
                      : c === 500
                        ? "Something went wrong on the server."
                        : "The body did not pass validation.",
        ...(c === 429
          ? {
              headers: {
                "Retry-After": {
                  description: "Seconds until the minute is up.",
                  schema: { type: "integer" },
                },
              },
            }
          : {}),
        content: { "application/json": { schema: ref("Error") } },
      },
    ]),
  );

const jsonBody = (schema: Schema, example: unknown) => ({
  required: true,
  content: { "application/json": { schema, example } },
});

const jsonResponse = (
  description: string,
  schema: Schema,
  example?: unknown,
) => ({
  description,
  content: {
    "application/json": {
      schema,
      ...(example !== undefined ? { example } : {}),
    },
  },
});

const exampleMonitor = {
  id: "0f7c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
  pageId: "9b1d4f2a-1111-4e3c-9a8b-7c6d5e4f3a2b",
  name: "API",
  type: "http",
  target: "https://api.example.com/health",
  url: "https://api.example.com/health",
  host: null,
  port: null,
  dnsType: null,
  dnsExpect: null,
  warnDays: null,
  expiresAt: null,
  heartbeat: null,
  group: "Backend",
  method: "GET",
  expectStatus: null,
  keyword: "ok",
  keywordMode: "present",
  slowThresholdMs: 800,
  position: 0,
  status: "up",
  since: "2026-09-13T20:11:00.000Z",
  lastCheck: {
    at: "2026-09-15T09:41:03.000Z",
    ok: true,
    statusCode: 200,
    latencyMs: 142,
    error: null,
  },
  uptime24h: 100,
  latencyMs24h: 151,
  createdAt: "2026-09-01T08:00:00.000Z",
};

const exampleIncident = {
  id: "3c9e8f7a-2222-4b1c-8d7e-6f5a4b3c2d1e",
  kind: "incident",
  title: "Elevated API error rate",
  status: "identified",
  impact: "partial",
  startedAt: "2026-09-15T09:02:00.000Z",
  endsAt: null,
  resolvedAt: null,
  automatic: false,
  postmortem: null,
  monitors: [{ id: exampleMonitor.id, name: "API" }],
  updates: [
    {
      id: "7a6b5c4d-3333-4e2f-9a8b-1c2d3e4f5a6b",
      status: "identified",
      body: "A bad deploy. Rolling back.",
      createdAt: "2026-09-15T09:20:00.000Z",
    },
    {
      id: "8b7c6d5e-4444-4f3a-8b9c-2d3e4f5a6b7c",
      status: "investigating",
      body: "We are seeing elevated error rates on the API and are looking into it.",
      createdAt: "2026-09-15T09:02:00.000Z",
    },
  ],
};

const exampleDeploy = {
  id: "5d4c3b2a-5555-4a9b-8c7d-6e5f4a3b2c1d",
  pageId: exampleMonitor.pageId,
  version: "v2.14.0",
  url: "https://github.com/example/api/releases/tag/v2.14.0",
  note: null,
  monitorIds: null,
  at: "2026-09-15T08:58:00.000Z",
  createdAt: "2026-09-15T08:58:04.000Z",
};

const APP_PARAM = {
  name: "app",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The app's id or slug, from GET /apps.",
};

const exampleApp = {
  id: "6e5d4c3b-7777-4b8a-9c0d-1e2f3a4b5c6d",
  name: "Checkout API",
  slug: "checkout-api",
  num: 42,
  platform: "node",
  pageId: exampleMonitor.pageId,
  projectId: "3c2b1a09-5555-4d6e-8f7a-9b8c7d6e5f4a",
  createdAt: "2026-09-01T08:00:00.000Z",
};

const exampleCategory = {
  kept: false,
  label: null,
  color: null,
  severity: null,
  position: 0,
  hidden: false,
  mergedInto: null,
  ownerId: null,
  fieldType: null,
  unit: null,
  filterable: false,
};

const examplePlan = {
  handle: "q3V9cXJ0eW1vZGVsc2NoZW1h",
  expiresAt: "2026-10-08T12:15:00.000Z",
  version: 3,
  summary: "Changed the category billing",
  effects: [
    {
      what: "category billing",
      action: "changed",
      before: exampleCategory,
      after: {
        ...exampleCategory,
        kept: true,
        label: "Billing",
        color: "plum",
      },
    },
  ],
  warnings: [],
  confirm: false,
};

/** The apps routes: in the document once errors are open to every team. */
function appPaths() {
  const applied = (description: string) =>
    jsonResponse(description, ref("SchemaApplied"));
  return {
    "/apps": {
      get: {
        tags: ["Apps"],
        operationId: "listApps",
        summary: "List apps",
        description:
          "The apps the key reaches: all of the team's, or those on the key's page. With project, only that project's.",
        parameters: [
          {
            name: "project",
            in: "query",
            schema: { type: "string" },
            description: "A project's id or slug, from GET /projects.",
          },
        ],
        responses: {
          "200": jsonResponse("The apps.", obj({ apps: list(ref("App")) }), {
            apps: [exampleApp],
          }),
          ...errors(401, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/schema": {
      get: {
        tags: ["Apps"],
        operationId: "getAppSchema",
        summary: "An app's schema",
        description:
          "Its levels, categories, fields and rules, with the version. The five built-in levels are always there.",
        parameters: [APP_PARAM],
        responses: {
          "200": jsonResponse("The schema.", ref("AppSchema")),
          ...errors(401, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/schema/plan": {
      post: {
        tags: ["Apps"],
        operationId: "planSchemaChange",
        summary: "Plan a change",
        description:
          'Checks up to 50 changes without making them, and answers with what each would do, any warnings and a handle that apply takes within 15 minutes, with the same key. confirm is true for a merge or a remove. Instead of changes, desired takes a whole schema as code declares it (levels, categories and fields, each with only the settings to set, and rules); the server works out the changes and answers them in changes, or no handle and the summary "No change". prune also removes kept values and rules it leaves out.',
        parameters: [APP_PARAM],
        requestBody: jsonBody(
          obj({
            changes: list(ref("SchemaChangeInput")),
            desired: {
              type: "object",
              description:
                'A whole schema: {"levels": {"payment-failed": {"like": "error"}}, "categories": {"billing": {"label": "Billing"}}, "fields": {"route": {"filterable": true}}, "rules": [...]}.',
            },
            prune: {
              type: "boolean",
              description:
                "With desired: remove kept values and rules it leaves out.",
            },
          }),
          {
            changes: [
              {
                op: "set",
                kind: "category",
                key: "billing",
                label: "Billing",
                color: "plum",
              },
            ],
          },
        ),
        responses: {
          "200": jsonResponse("The plan.", ref("SchemaPlan"), examplePlan),
          ...errors(400, 401, 403, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/schema/apply": {
      post: {
        tags: ["Apps"],
        operationId: "applySchemaChange",
        summary: "Apply a plan",
        description:
          "Makes the planned changes, if the schema has not changed since the plan. The change is recorded and can be undone.",
        parameters: [APP_PARAM],
        requestBody: jsonBody(
          obj({ handle: str("The handle plan gave.") }, ["handle"]),
          { handle: examplePlan.handle },
        ),
        responses: {
          "200": applied("The change, what it did, and the schema after."),
          ...errors(400, 401, 403, 404, 409, 429, 500),
        },
      },
    },
    "/apps/{app}/schema/changes": {
      get: {
        tags: ["Apps"],
        operationId: "listSchemaChanges",
        summary: "List changes",
        description:
          "The app's schema changes, newest first, from the dashboard, the API and the MCP.",
        parameters: [
          APP_PARAM,
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", default: 20, minimum: 1, maximum: 100 },
            description: "How many, from 1 to 100; a 400 outside that.",
          },
        ],
        responses: {
          "200": jsonResponse(
            "The changes.",
            obj({ changes: list(ref("SchemaChangeEntry")) }),
          ),
          ...errors(400, 401, 404, 429, 500),
        },
      },
    },
    "/apps/{app}/schema/changes/{changeId}/undo": {
      post: {
        tags: ["Apps"],
        operationId: "undoSchemaChange",
        summary: "Undo a change",
        description:
          "Puts back what the change touched, if each row and rule still reads as the change left it; otherwise a 409 says which changed since. The undo is a change of its own.",
        parameters: [
          APP_PARAM,
          {
            name: "changeId",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "The change id, from apply or the list of changes.",
          },
        ],
        responses: {
          "200": applied("The undo, what it did, and the schema after."),
          ...errors(401, 403, 404, 409, 429, 500),
        },
      },
    },
  };
}

/**
 * The document, at /api/v1/openapi.json and rendered at /docs/api. The
 * switches leave parts out for tests that look at one part alone; every
 * part is on for everyone.
 */
export function openApiDocument(
  withApps: boolean = true,
  withOnCall: boolean = true,
  withLogs: boolean = true,
  withOAuth: boolean = true,
) {
  const base = env.appUrl;
  const logs = withApps && withLogs;
  return {
    openapi: "3.1.0",
    info: {
      title: "StatOSS API",
      version: "1",
      description:
        "Everything the dashboard does to a status page, over HTTPS with a key. Keys are made under Settings, API keys; each reads, or reads and writes, and reaches every page or one page.",
    },
    servers: [{ url: `${base}/api/v1` }],
    security: [{ bearer: [] }],
    tags: [
      { name: "Keys", description: "What the key in use can do." },
      projectTag,
      { name: "Pages", description: "Status pages and their current status." },
      pageSettingsTag,
      { name: "Monitors", description: "What a page checks." },
      {
        name: "Incidents",
        description: "Incidents and maintenance windows, with updates.",
      },
      { name: "Deploys", description: "Markers on the response-time chart." },
      ...accountTags,
      ...(withApps
        ? [
            {
              name: "Apps",
              description:
                "Apps that send errors, and each app's own levels, categories, fields and the rules that sort events into them.",
            },
            ...issueTags,
            ...appsApiTags,
          ]
        : []),
      ...(withApps ? viewTags : []),
      ...(logs ? logTags : []),
      ...(withOnCall ? [onCallTag] : []),
    ],
    paths: {
      "/me": {
        get: {
          tags: ["Keys"],
          operationId: "getKey",
          summary: "The key in use",
          description: withOAuth
            ? "Says what the key may do and which pages it reaches. Through an OAuth access token, `key` stands for the grant and `oauth` says who it acts for."
            : "Says what the key may do and which pages it reaches.",
          responses: {
            "200": jsonResponse(
              "The key.",
              obj(
                {
                  key: ref("Key"),
                  ...(withOAuth
                    ? {
                        oauth: obj({
                          client: str("The app the person connected."),
                          clientId: str("Its client_id."),
                          person: str("The address of the person it acts for."),
                          teamId: str("The team it acts in."),
                          scope: str("What the token may do.", {
                            enum: ["read", "read write"],
                          }),
                          appId: nullable(
                            str(
                              "The one app it is held to, or null for every app.",
                            ),
                          ),
                        }),
                      }
                    : {}),
                },
                ["key"],
              ),
              {
                key: {
                  id: "1a2b3c4d-6666-4d5e-8f7a-9b8c7d6e5f4a",
                  name: "CI",
                  access: "write",
                  pageId: exampleMonitor.pageId,
                  createdAt: "2026-09-15T08:00:00.000Z",
                },
              },
            ),
            ...errors(401, 429, 500),
          },
        },
      },
      "/pages": {
        get: {
          tags: ["Pages"],
          operationId: "listPages",
          summary: "List pages",
          description: "Every page the key reaches, oldest first.",
          responses: {
            "200": jsonResponse(
              "The pages.",
              obj({ pages: list(ref("Page")) }),
            ),
            ...errors(401, 429, 500),
          },
        },
        post: createPageOperation(),
      },
      "/pages/{pageId}": {
        get: {
          tags: ["Pages"],
          operationId: "getPage",
          summary: "One page",
          parameters: [PAGE_PARAM],
          responses: {
            "200": jsonResponse("The page.", obj({ page: ref("Page") })),
            ...errors(401, 404, 429, 500),
          },
        },
        patch: {
          tags: ["Pages"],
          operationId: "updatePage",
          summary: "Change a page",
          description:
            "Name, address, description, support link, uptime target, time zone, which regions count, and how the page looks: accent, theme, search engines, the opening range, the footer. Send only what changes. projectId moves the page to another project, and with it the apps that show on it. The logo, the domain and who can open the page have routes of their own.",
          parameters: [PAGE_PARAM],
          requestBody: jsonBody(ref("PagePatch"), {
            description:
              "Current status of the Northwind API, dashboard and website.",
            uptimeTarget: 99.9,
          }),
          responses: {
            "200": jsonResponse(
              "The page after the change.",
              obj({ page: ref("Page") }),
            ),
            ...errors(400, 401, 403, 404, 422, 429, 500),
            "409": {
              description: "The new address is taken.",
              content: { "application/json": { schema: ref("Error") } },
            },
          },
        },
        delete: deletePageOperation(),
      },
      "/pages/{pageId}/status": {
        get: {
          tags: ["Pages"],
          operationId: "getPageStatus",
          summary: "Current status",
          description:
            "The same document the page serves at /status.json, whatever its password: the headline state, every monitor with its state and 24-hour figures, open incidents, and maintenance in progress or planned within the next week. Times inside incidents and maintenance are epoch milliseconds, as on the public feed; the Incident resource elsewhere uses ISO 8601.",
          parameters: [PAGE_PARAM],
          responses: {
            "200": jsonResponse(
              "The status.",
              obj({
                page: obj({
                  name: str("The page name."),
                  url: str("Where it is served."),
                  status: str(
                    "operational, degraded, partial, major or unknown.",
                  ),
                  updatedAt: TIME,
                  lastCheckedAt: nullable(
                    str("The oldest last check among the page's own monitors."),
                  ),
                  stale: bool(
                    "True when a monitor's checks have stopped arriving; the status is as old as lastCheckedAt.",
                  ),
                }),
                monitors: list(
                  obj({
                    id: str("The monitor id."),
                    name: str("Its name."),
                    type: str("Its type."),
                    group: nullable(str("Its group.")),
                    status: str(
                      "up, slow, down or unknown: the worse of its checks and the state an open incident gives it.",
                    ),
                    stated: nullable(
                      str(
                        "degraded, partial or major from an open incident, or maintenance while a window covers it.",
                      ),
                    ),
                    since: nullable(TIME),
                    lastCheckedAt: nullable(TIME),
                    late: bool(
                      "True when the last check is older than three intervals.",
                    ),
                    uptime24h: nullable(num("Percent.")),
                    latencyMs24h: nullable(
                      num(
                        "Median milliseconds over 24 hours, as the page shows it.",
                      ),
                    ),
                    downFrom: nullable({
                      ...list(str("A region, by name.")),
                      description:
                        "While down from some regions and up in the others: those regions. Null when not down, or down everywhere.",
                    }),
                    vendor: nullable(
                      obj({
                        name: str("The vendor whose status page it follows."),
                        url: str("That status page."),
                      }),
                    ),
                  }),
                ),
                incidents: list(ref("StatusIncident")),
                maintenance: list(ref("StatusIncident")),
              }),
            ),
            ...errors(401, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/monitors": {
        get: {
          tags: ["Monitors"],
          operationId: "listMonitors",
          summary: "List monitors",
          parameters: [
            PAGE_PARAM,
            {
              name: "archived",
              in: "query",
              schema: { type: "boolean", default: false },
              description:
                "true lists the archived monitors instead, the latest archived first.",
            },
          ],
          responses: {
            "200": jsonResponse(
              "The monitors in page order.",
              obj({ monitors: list(ref("Monitor")) }),
              {
                monitors: [exampleMonitor],
              },
            ),
            ...errors(401, 404, 429, 500),
          },
        },
        post: {
          tags: ["Monitors"],
          operationId: "createMonitor",
          summary: "Add a monitor",
          description:
            "The fields that count depend on type; the rest are ignored. The server's monitor limit applies, except to components. The first check runs within a minute. It goes last on the page unless position says where.",
          parameters: [PAGE_PARAM],
          requestBody: jsonBody(ref("MonitorInput"), {
            name: "API",
            type: "http",
            url: "https://api.example.com/health",
            groupName: "Backend",
            keyword: "ok",
            slowThresholdMs: 800,
          }),
          responses: {
            "201": jsonResponse(
              "The new monitor.",
              obj({ monitor: ref("Monitor") }),
              {
                monitor: {
                  ...exampleMonitor,
                  status: "unknown",
                  since: null,
                  lastCheck: null,
                  uptime24h: null,
                  latencyMs24h: null,
                },
              },
            ),
            ...errors(400, 401, 403, 404, 422, 429, 500),
          },
        },
      },
      "/pages/{pageId}/monitors/order": {
        put: {
          tags: ["Monitors"],
          operationId: "orderMonitors",
          summary: "Set the monitors' order",
          description:
            "Sets the order of a page's monitors, and so of its groups: a group stands where its first monitor does. Send monitorIds, every monitor on the page once in the new order, or groups, group names in the new order with null for the monitors in no group; each group's monitors keep their order, and groups left out follow in the order they had.",
          parameters: [PAGE_PARAM],
          requestBody: jsonBody(
            obj(
              {
                monitorIds: list(
                  str("A monitor id. Every monitor on the page, once each."),
                ),
                groups: list(
                  nullable(
                    str("A group name; null for the monitors in no group."),
                  ),
                ),
              },
              [],
            ),
            { groups: ["Website", "API", "Third parties"] },
          ),
          responses: {
            "200": jsonResponse(
              "The monitors in their new order.",
              obj({ monitors: list(ref("Monitor")) }),
            ),
            ...errors(400, 401, 403, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/monitors/{monitorId}": {
        parameters: [
          PAGE_PARAM,
          {
            name: "monitorId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        get: {
          tags: ["Monitors"],
          operationId: "getMonitor",
          summary: "One monitor",
          responses: {
            "200": jsonResponse(
              "The monitor.",
              obj({ monitor: ref("Monitor") }),
              { monitor: exampleMonitor },
            ),
            ...errors(401, 404, 429, 500),
          },
        },
        patch: {
          tags: ["Monitors"],
          operationId: "updateMonitor",
          summary: "Change a monitor",
          description:
            "Send only what changes; a field left out keeps its value and null clears it. The type cannot change; make a new monitor instead. position moves it in the page's order. archived true archives it and false restores it.",
          requestBody: jsonBody(ref("MonitorInput"), {
            slowThresholdMs: 500,
          }),
          responses: {
            "200": jsonResponse(
              "The monitor after the change.",
              obj({ monitor: ref("Monitor") }),
            ),
            ...errors(400, 401, 403, 404, 422, 429, 500),
          },
        },
        delete: {
          tags: ["Monitors"],
          operationId: "deleteMonitor",
          summary: "Remove a monitor",
          description:
            "Removes the monitor and its history: its checks, uptime and response times are gone from the page and the API. No undo. To take it off the page and keep its history, PATCH archived true instead.",
          responses: {
            "204": { description: "Removed." },
            ...errors(401, 403, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/incidents": {
        get: {
          tags: ["Incidents"],
          operationId: "listIncidents",
          summary: "List incidents",
          description:
            "Newest first, with every update. Pass open=true for only what is still open.",
          parameters: [
            PAGE_PARAM,
            {
              name: "open",
              in: "query",
              schema: { type: "boolean" },
              description: "Only open incidents and unfinished maintenance.",
            },
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", default: 50, maximum: 200 },
            },
          ],
          responses: {
            "200": jsonResponse(
              "The incidents.",
              obj({ incidents: list(ref("Incident")) }),
              { incidents: [exampleIncident] },
            ),
            ...errors(401, 404, 429, 500),
          },
        },
        post: {
          tags: ["Incidents"],
          operationId: "createIncident",
          summary: "Open an incident or plan maintenance",
          description:
            "Opens an incident, or with kind maintenance plans a window. Subscribers are told, the same as from the dashboard. An incident with an impact sets the page's headline while it is open.",
          parameters: [PAGE_PARAM],
          requestBody: jsonBody(ref("IncidentInput"), {
            title: "Elevated API error rate",
            status: "investigating",
            impact: "partial",
            message:
              "We are seeing elevated error rates on the API and are looking into it.",
            monitorIds: [exampleMonitor.id],
          }),
          responses: {
            "201": jsonResponse(
              "The incident.",
              obj({ incident: ref("Incident") }),
              { incident: exampleIncident },
            ),
            ...errors(400, 401, 403, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/incidents/{incidentId}": {
        parameters: [
          PAGE_PARAM,
          {
            name: "incidentId",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        get: {
          tags: ["Incidents"],
          operationId: "getIncident",
          summary: "One incident",
          responses: {
            "200": jsonResponse(
              "The incident.",
              obj({ incident: ref("Incident") }),
              { incident: exampleIncident },
            ),
            ...errors(401, 404, 429, 500),
          },
        },
        patch: {
          tags: ["Incidents"],
          operationId: "updateIncident",
          summary: "Edit an incident",
          description:
            "Title, impact, the window, the monitors, the post-mortem. Nothing is posted or mailed; that is what updates are for.",
          requestBody: jsonBody(ref("IncidentPatch"), { impact: "major" }),
          responses: {
            "200": jsonResponse(
              "The incident after the change.",
              obj({ incident: ref("Incident") }),
            ),
            ...errors(400, 401, 403, 404, 429, 500),
          },
        },
        delete: {
          tags: ["Incidents"],
          operationId: "deleteIncident",
          summary: "Delete an incident",
          description: "Removes it and its updates from the page. No undo.",
          responses: {
            "204": { description: "Deleted." },
            ...errors(401, 403, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/incidents/{incidentId}/updates": {
        post: {
          tags: ["Incidents"],
          operationId: "postUpdate",
          summary: "Post an update",
          description:
            "Adds an update and tells subscribers. On an incident, status resolved closes it. On a maintenance window, status completed ends it now. An update on an automatic incident makes it manual: it no longer resolves itself.",
          parameters: [
            PAGE_PARAM,
            {
              name: "incidentId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          requestBody: jsonBody(ref("UpdateInput"), {
            status: "resolved",
            message: "Rolled back. Error rates are normal again.",
          }),
          responses: {
            "201": jsonResponse(
              "The incident with the new update.",
              obj({ incident: ref("Incident") }),
            ),
            ...errors(400, 401, 403, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/deploys": {
        get: {
          tags: ["Deploys"],
          operationId: "listDeploys",
          summary: "List deploys",
          description: "The last 50 markers, newest first.",
          parameters: [PAGE_PARAM],
          responses: {
            "200": jsonResponse(
              "The deploys.",
              obj({ deploys: list(ref("Deploy")) }),
              { deploys: [exampleDeploy] },
            ),
            ...errors(401, 404, 429, 500),
          },
        },
        post: {
          tags: ["Deploys"],
          operationId: "createDeploy",
          summary: "Mark a deploy",
          description:
            "Draws a marker on the response-time chart in the dashboard and, when the page shows deploys, on the public page. Post it from CI after a release.",
          parameters: [PAGE_PARAM],
          requestBody: jsonBody(ref("DeployInput"), {
            version: "v2.14.0",
            url: "https://github.com/example/api/releases/tag/v2.14.0",
          }),
          responses: {
            "201": jsonResponse("The marker.", obj({ deploy: ref("Deploy") }), {
              deploy: exampleDeploy,
            }),
            ...errors(400, 401, 403, 404, 429, 500),
          },
        },
      },
      "/pages/{pageId}/deploys/{deployId}": {
        delete: {
          tags: ["Deploys"],
          operationId: "deleteDeploy",
          summary: "Remove a deploy marker",
          parameters: [
            PAGE_PARAM,
            {
              name: "deployId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "204": { description: "Removed." },
            ...errors(401, 403, 404, 429, 500),
          },
        },
      },
      ...projectPaths(),
      ...accountPaths(),
      ...(withApps
        ? { ...mergePaths(appsApiPaths(), appPaths()), ...issuePaths() }
        : {}),
      ...pageSettingsPaths(),
      ...(withApps ? viewPaths() : {}),
      ...(logs ? logPaths() : {}),
      ...(withOnCall ? onCallPaths() : {}),
    },
    components: {
      securitySchemes: {
        bearer: {
          type: "http",
          scheme: "bearer",
          description: withOAuth
            ? "Authorization: Bearer sk_... with a key from Settings, API keys, or an OAuth access token (sat_...) from /oauth/token, which /.well-known/oauth-authorization-server describes."
            : "Authorization: Bearer sk_... with a key from Settings, API keys.",
        },
      },
      schemas: {
        ...schemas,
        ...(withApps
          ? { ...appSchemas, ...appsApiSchemas, ...issueSchemas }
          : {}),
        ...(withApps ? viewSchemas : {}),
        ...(logs ? logSchemas : {}),
        ...(withOnCall ? onCallSchemas : {}),
      },
    },
  };
}

export type OpenApiDocument = ReturnType<typeof openApiDocument>;
