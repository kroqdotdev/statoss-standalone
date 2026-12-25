import { OVERVIEW_MIN } from "./overview";
import { getDrizzle } from "@/db";
import { callerPage, type Caller } from "./api";
import {
  checkMonitorFor,
  deleteIncidentFor,
  deleteMonitorFor,
  orderMonitorsFor,
  updateIncidentFor,
  updateMonitorFor,
} from "./api-page-items";
import {
  callerCanManage,
  clearPageDomain,
  createPageFor,
  getPageAccess,
  patchPage,
  patchPageAccess,
  reachesEveryPage,
  removePageFor,
  setPageDomain,
} from "./api-pages";
import {
  createProjectFor,
  getProject,
  listProjects,
  updateProjectFor,
} from "./api-projects";
import { MARK_HUES } from "./app-mark";
import { domainView } from "./page-domain";
import { objectSchema, type McpTool } from "./mcp";

/**
 * MCP tools for what the dashboard does to a status page and its monitors
 * and incidents: making and changing pages, the own domain, who can open a
 * page, changing and removing monitors and incidents, and checking a
 * monitor now. Each answers with what the REST call answers, from the same
 * module (src/lib/api-pages.ts, src/lib/api-page-items.ts). Logo and
 * favicon uploads are REST only: MCP carries JSON, and an image is not.
 */

const PAGE_ID = {
  type: "string",
  description: "The page id, from list_pages.",
};
const PROJECT_ID = {
  type: "string",
  description: "The project's id or slug, from list_projects.",
};
const MONITOR_ID = {
  type: "string",
  description: "The monitor id, from list_monitors.",
};
const INCIDENT_ID = {
  type: "string",
  description: "The incident id, from list_incidents.",
};

/** What a monitor takes, to make one and to change one. */
export const MONITOR_FIELDS = {
  name: {
    type: "string",
    description:
      "Shown on the page. Left out, the host of url or host. Required for heartbeat and component.",
  },
  type: {
    type: "string",
    description:
      "http, tcp, dns, ping, certificate, domain, heartbeat or component.",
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
  },
  url: {
    type: "string",
    description:
      "http: the URL to request. Without a scheme, https:// is added.",
  },
  host: {
    type: "string",
    description: "tcp, dns, ping, certificate, domain: the hostname.",
  },
  port: {
    type: "integer",
    description:
      "tcp and certificate: the port. A certificate on 25, 587 or 2525 is read after SMTP's STARTTLS.",
  },
  dnsType: {
    type: "string",
    description: "dns: A, AAAA, CNAME, MX, TXT or NS.",
  },
  dnsExpect: {
    type: "string",
    description: "dns: text an answer must contain.",
  },
  warnDays: {
    type: "integer",
    description: "certificate and domain: fail this many days before expiry.",
  },
  periodMinutes: {
    type: "integer",
    description: "heartbeat: minutes between pings.",
  },
  graceMinutes: {
    type: "integer",
    description: "heartbeat: minutes of grace after the period.",
  },
  groupName: {
    type: ["string", "null"],
    description:
      "Monitors with the same group are shown together. Answers call it group, and group is taken here too. Up to 60 characters; empty or null for no group.",
  },
  group: {
    type: ["string", "null"],
    description: "The same as groupName.",
  },
  position: {
    type: "integer",
    description:
      "The monitor's place in the page's order, from 0; past the end is the end. Left out: a new monitor goes last, a changed one stays. A group stands where its first monitor does.",
  },
  slowThresholdMs: {
    type: "integer",
    description:
      "A successful response slower than this many ms is slow. 1 to 9999.",
  },
  slowThresholds: {
    type: "object",
    additionalProperties: { type: "integer" },
    description:
      'Some regions\' own thresholds, region to ms, e.g. {"north-america": 800}: a reading from one is slow above its number instead. Left out: they stay.',
  },
  latencyLocations: {
    type: "array",
    items: { type: "string" },
    description:
      "The regions (europe, north-america, south-america, africa, asia, oceania) whose readings count toward response time and slowness. Left out: the page's choice.",
  },
  homePlaces: {
    type: ["array", "null"],
    items: { type: "string" },
    description:
      "Overrides the page's homePlaces region by region: a place runs that region's checks, a region name leaves it to its fastest place. A region left out, or null, follows the page. Left out: it stays.",
  },
  pinnedRegion: {
    type: "string",
    description:
      "Check from this region alone, for a site that lets only its fixed IP in. Empty: every region.",
  },
  keyword: {
    type: "string",
    description:
      "http: text the body must contain. tcp: text the server's greeting must contain, such as 220 for SMTP.",
  },
  keywordMode: {
    type: "string",
    description:
      "http: present (default) fails without the keyword, absent fails with it.",
    enum: ["present", "absent"],
  },
  method: {
    type: "string",
    description: "http: GET (default), HEAD, POST, PUT, PATCH or DELETE.",
    enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  },
  headers: {
    type: "object",
    additionalProperties: { type: "string" },
    description:
      "http: request headers, as name to value. A value has no line breaks.",
  },
  body: {
    type: "string",
    description: "http: sent as is with methods that take one.",
  },
  expectStatus: {
    type: "integer",
    description: "http: the exact status to pass on.",
  },
  intervalSeconds: {
    type: ["integer", "null"],
    maximum: 86400,
    description:
      "Seconds between its checks: from the server's check interval to 86400, a day. null: the server's interval.",
  },
  vendorUrl: {
    type: "string",
    description:
      "component: a vendor's status page to follow (Statuspage, incident.io, Instatus, Better Stack, status.io, Sorry, StatOSS, or Slack's or Heroku's), e.g. https://www.githubstatus.com.",
  },
  vendorComponent: {
    type: "string",
    description:
      "component: one component on the vendor's page, by name, up to 200 characters. Left out, the whole page is followed.",
  },
};

/** A monitor's type cannot change, so it is not among the fields to change. */
const MONITOR_CHANGES = Object.fromEntries(
  Object.entries(MONITOR_FIELDS).filter(([name]) => name !== "type"),
);

/** What a page takes when it is changed. */
const PAGE_FIELDS = {
  projectId: {
    type: "string",
    description:
      "The project to move the page to, from list_projects. The apps that show on the page move with it. A key held to one page cannot move it.",
  },
  name: { type: "string", description: "1 to 80 characters." },
  slug: {
    type: "string",
    description:
      "The address under /s/ on this server: 3 to 40 lowercase letters, digits and hyphens. The old address stops working.",
  },
  description: {
    type: ["string", "null"],
    description:
      "One line under the headline, up to 200 characters. null clears it.",
  },
  supportUrl: {
    type: ["string", "null"],
    description:
      "A link under the headline, starting with http://, https:// or mailto:. null clears it.",
  },
  uptimeTarget: {
    type: ["number", "null"],
    description:
      "The uptime target in percent, 90 to 99.999. null turns the error budget off.",
  },
  timezone: {
    type: "string",
    description:
      "An IANA zone such as Europe/Copenhagen, for the times the page shows before a visitor's own.",
  },
  showDeploys: {
    type: "boolean",
    description: "Draw deploy markers on the public page.",
  },
  showLocations: {
    type: "boolean",
    description: "Show each region under the strips.",
  },
  latencyLocations: {
    type: ["array", "null"],
    items: { type: "string" },
    description:
      "The regions whose readings count toward response times and slow alerts. null: Europe.",
  },
  homePlaces: {
    type: ["array", "null"],
    items: { type: "string" },
    description:
      "The place each region's checks run from, one per region at most (office, for one). A region left out runs from its fastest place. null: every region's fastest.",
  },
  uptimeRegions: {
    type: ["array", "null"],
    items: { type: "string" },
    description:
      "The regions whose checks count toward uptime. null: all of them.",
  },
  accent: {
    type: ["string", "null"],
    description:
      "The accent colour as #rrggbb, for links and buttons. null clears it.",
  },
  theme: {
    type: "string",
    description: "auto follows the visitor's system; light or dark fixes it.",
    enum: ["auto", "light", "dark"],
  },
  noindex: {
    type: "boolean",
    description: "true asks search engines to leave the page out.",
  },
  range: {
    type: "string",
    description:
      "The range the page opens on: 24h, 7d, 30d, 90d or 1y, within the server's history.",
    enum: ["24h", "7d", "30d", "90d", "1y"],
  },
  poweredBy: {
    type: "boolean",
    description: 'false leaves "Powered by StatOSS" out of the footer.',
  },
  customCss: {
    type: ["string", "null"],
    description:
      "CSS of the page's own, up to 20,000 characters, put on the public page after StatOSS's. It may not contain \"<\"; inside a string write \\3c. null or empty clears it.",
  },
  footerLinks: {
    type: "array",
    maxItems: 5,
    items: {
      type: "object",
      properties: {
        label: { type: "string", description: "Up to 40 characters." },
        url: {
          type: "string",
          description:
            "An https, http or mailto address, up to 500 characters.",
        },
      },
      required: ["label", "url"],
    },
    description:
      "Links in the page's footer, in order, up to 5. Replaces the list; [] takes them all away.",
  },
  foldGroups: {
    type: "boolean",
    description: "Show the page's groups folded.",
  },
  overview: {
    type: "boolean",
    description: `List the monitors by name with their state under the headline, on a page with ${OVERVIEW_MIN} monitors or more.`,
  },
  overviewHidden: {
    type: ["array", "null"],
    items: { type: "string" },
    description:
      "Monitor ids to leave out of that list; one that is down, slow or in an open incident is listed anyway. null: none.",
  },
  vendorsCount: {
    type: "boolean",
    description:
      "Count components that follow a vendor in the page's headline status.",
  },
};

/** The monitors an incident names, each with its own state. */
const INCIDENT_MONITORS = {
  type: "array",
  description:
    "Monitors affected, each with the state its row shows while the incident is open. Instead of monitorIds.",
  items: {
    type: "object",
    properties: {
      id: { type: "string", description: "A monitor id." },
      impact: {
        type: "string",
        description: "none, degraded, partial or major.",
        enum: ["none", "degraded", "partial", "major"],
      },
    },
    required: ["id"],
  },
};

/**
 * The tools that make and change pages, their domains and access, and
 * change or remove their monitors and incidents. A read key is not shown
 * the ones that write; a key held to one page does not see create_page, and
 * a key whose person only works in the team does not see delete_page.
 */
export function pageTools(caller: Caller, request: Request | null): McpTool[] {
  return [
    {
      name: "list_projects",
      description:
        "The team's projects by name, each with its id, slug, colour, status pages and apps. A key held to one page gets only the project that page is in.",
      inputSchema: objectSchema({}),
      run: () => listProjects(getDrizzle(), caller),
    },
    {
      name: "get_project",
      description:
        "One project, by id or slug: its name, colour, status pages and apps.",
      inputSchema: objectSchema({ projectId: PROJECT_ID }, ["projectId"]),
      run: (args) =>
        getProject(getDrizzle(), caller, String(args.projectId ?? "")),
    },
    {
      name: "create_project",
      write: true,
      hidden: !reachesEveryPage(caller),
      description:
        "Makes an empty project. Its slug and colour are chosen for it. A key held to one page cannot make projects. Needs a write key.",
      inputSchema: objectSchema(
        {
          name: {
            type: "string",
            description: "The project's name, 1 to 80 characters.",
          },
        },
        ["name"],
      ),
      run: (args) => createProjectFor(getDrizzle(), caller, args, Date.now()),
    },
    {
      name: "update_project",
      write: true,
      hidden: !reachesEveryPage(caller),
      annotations: { destructiveHint: true },
      description:
        "Changes a project's name, slug or colour; what is left out stays. Move a page with update_page and an app with update_app. A key held to one page cannot change projects. Needs a write key.",
      inputSchema: objectSchema(
        {
          projectId: PROJECT_ID,
          name: { type: "string", description: "The new name." },
          slug: {
            type: "string",
            description:
              "Lowercase letters, digits and dashes, up to 40, unique in the team.",
          },
          hue: {
            type: "string",
            description: "The colour its marks are drawn in.",
            enum: [...MARK_HUES],
          },
        },
        ["projectId"],
      ),
      run: (args) => {
        const { projectId, ...body } = args;
        return updateProjectFor(
          getDrizzle(),
          caller,
          String(projectId ?? ""),
          body,
        );
      },
    },
    {
      name: "create_page",
      write: true,
      hidden: !reachesEveryPage(caller),
      description:
        "Makes a status page, and its first monitor when url is given. slug chooses the address. The server's page limit applies. A key held to one page cannot make pages. Needs a write key.",
      inputSchema: objectSchema({
        name: {
          type: "string",
          description:
            "Shown in the headline, 1 to 80 characters. Left out, taken from url.",
        },
        slug: {
          type: "string",
          description:
            "The address under /s/ on this server. Left out, one is made from the name.",
        },
        url: {
          type: "string",
          description:
            "The first monitor's address. Without a scheme, https:// is added.",
        },
        projectId: {
          type: "string",
          description:
            "The project it goes in, from list_projects. Left out, a new project of its name.",
        },
      }),
      run: (args) => createPageFor(caller, request, args),
    },
    {
      name: "update_page",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Changes a page: its words, its address, how it looks. Send only what changes; null clears a field that can be empty. Changing the address makes the old one stop working. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID, ...PAGE_FIELDS }, [
        "pageId",
      ]),
      run: (args) => {
        const { pageId, ...body } = args;
        return patchPage(caller, request, String(pageId ?? ""), body);
      },
    },
    {
      name: "set_custom_domain",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Serves a page at a hostname of its own, such as status.example.com, from now on. Point the hostname at this server in DNS; the server's proxy gets its certificate. A hostname another page has is refused. Replaces the page's earlier domain. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          domain: {
            type: "string",
            description: "The hostname, such as status.example.com.",
          },
        },
        ["pageId", "domain"],
      ),
      run: (args) =>
        setPageDomain(caller, request, String(args.pageId ?? ""), args),
    },
    {
      name: "check_custom_domain",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "The page's own domain and whether it is served. A saved domain is served at once, so this only reads it back. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID }, ["pageId"]),
      run: (args) => ({
        domain: domainView(callerPage(caller, String(args.pageId ?? ""))),
      }),
    },
    {
      name: "remove_custom_domain",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Takes a page's own domain off. The page keeps its address under /s/ on this server. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID }, ["pageId"]),
      run: (args) => {
        clearPageDomain(caller, request, String(args.pageId ?? ""));
        return { removed: true };
      },
    },
    {
      name: "delete_page",
      write: true,
      hidden: !callerCanManage(caller),
      annotations: { destructiveHint: true },
      description:
        "Deletes a page with its monitors, history, incidents and subscribers, and frees its address. Only the team's owner and admins can. Set confirm to the page's address (its slug); without it, the answer says what would go and nothing is deleted. Show that to the person first. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          confirm: {
            type: "string",
            description:
              "The page's address, its slug, exactly. Left out, nothing is deleted.",
          },
        },
        ["pageId"],
      ),
      run: (args) =>
        removePageFor(caller, request, String(args.pageId ?? ""), args.confirm),
    },
    {
      name: "get_page_access",
      description:
        "Who can open a page: public, behind a password, or private to the people and email domains allowed. The list of people, with when each last signed in, is in the answer for a write key only; a read key gets the rest. A password is never shown.",
      inputSchema: objectSchema({ pageId: PAGE_ID }, ["pageId"]),
      run: (args) => getPageAccess(caller, String(args.pageId ?? "")),
    },
    {
      name: "update_page_access",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Changes who can open a page. private makes it private to the people in addViewers and the email domains in viewerDomains; each person added is mailed a link. password sets a shared password (6 to 200 characters) on a page that is not private, and null takes it away. signOutViewers signs every viewer out. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          private: {
            type: "boolean",
            description:
              "true makes the page private and takes its password away; false opens it.",
          },
          password: {
            type: ["string", "null"],
            description:
              "A shared password for a page that is not private. null takes it away.",
          },
          viewerDomains: {
            type: "array",
            items: { type: "string" },
            description:
              "Private page: email domains whose addresses may open it. Replaces the list.",
          },
          viewerNetworks: {
            type: "array",
            items: { type: "string" },
            description:
              "Private page: addresses and CIDR ranges that open it without signing in. Replaces the list.",
          },
          addViewers: {
            type: "array",
            items: { type: "string" },
            description: "Email addresses to allow, up to 100.",
          },
          removeViewers: {
            type: "array",
            items: { type: "string" },
            description: "Email addresses to take off the list, up to 100.",
          },
          signOutViewers: {
            type: "boolean",
            description:
              "true signs every viewer out and changes the page's key.",
          },
        },
        ["pageId"],
      ),
      run: (args) => {
        const { pageId, ...body } = args;
        return patchPageAccess(caller, request, String(pageId ?? ""), body);
      },
    },
    {
      name: "update_monitor",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Changes a monitor. Send only what changes; a field left out keeps its value and null clears one. The type cannot change; make a new monitor instead. archived true takes it off the page and stops its checks, keeping its history; false brings it back, last on the page, within the server's monitor limit. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          monitorId: MONITOR_ID,
          ...MONITOR_CHANGES,
          archived: {
            type: "boolean",
            description:
              "true archives it: off the page and its feeds, not checked, not counted toward the server's limits, history kept. false restores it.",
          },
        },
        ["pageId", "monitorId"],
      ),
      run: (args) => {
        const { pageId, monitorId, ...body } = args;
        return updateMonitorFor(
          caller,
          request,
          String(pageId ?? ""),
          String(monitorId ?? ""),
          body,
        );
      },
    },
    {
      name: "reorder_monitors",
      write: true,
      annotations: { idempotentHint: true },
      description:
        "Sets the order of a page's monitors, and so of its groups: a group stands where its first monitor does. Send monitorIds (every monitor on the page, once each, in the new order) or groups (group names in the new order, null for the monitors in no group; each group's monitors keep their order, and groups left out follow in the order they had). Answers with the monitors in their new order. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          monitorIds: {
            type: "array",
            items: { type: "string" },
            description: "Every monitor id on the page, in the new order.",
          },
          groups: {
            type: "array",
            items: { type: ["string", "null"] },
            description:
              "Group names in the new order; null stands for the monitors in no group.",
          },
        },
        ["pageId"],
      ),
      run: (args) => {
        const { pageId, ...body } = args;
        return orderMonitorsFor(caller, request, String(pageId ?? ""), body);
      },
    },
    {
      name: "delete_monitor",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Removes a monitor with its history; an automatic incident on it is resolved. To keep the history, use update_monitor with archived true instead. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID, monitorId: MONITOR_ID }, [
        "pageId",
        "monitorId",
      ]),
      run: (args) => {
        deleteMonitorFor(
          caller,
          request,
          String(args.pageId ?? ""),
          String(args.monitorId ?? ""),
        );
        return { removed: true };
      },
    },
    {
      name: "check_monitor",
      write: true,
      annotations: { openWorldHint: true },
      description:
        "Runs one check on a monitor now and records it, as the dashboard's Check now does: twelve presses a minute for the account. A monitor paused by the server's limits is not checked. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID, monitorId: MONITOR_ID }, [
        "pageId",
        "monitorId",
      ]),
      run: (args) =>
        checkMonitorFor(
          caller,
          String(args.pageId ?? ""),
          String(args.monitorId ?? ""),
        ),
    },
    {
      name: "update_incident",
      write: true,
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Edits an incident or a maintenance window: title, impact, the monitors it covers, a window's start and end, reminders, the post-mortem. Posts no update; use post_update for that, and post_update with status completed to end a maintenance window now. repeat null stops a window repeating. On-call teams can publish an internal incident with internal false. Needs a write key.",
      inputSchema: objectSchema(
        {
          pageId: PAGE_ID,
          incidentId: INCIDENT_ID,
          title: {
            type: "string",
            description: "What is wrong, or what is being done.",
          },
          impact: {
            type: "string",
            description: "none, degraded, partial or major.",
            enum: ["none", "degraded", "partial", "major"],
          },
          startsAt: {
            type: "string",
            description: "Maintenance: when it starts, ISO 8601.",
          },
          endsAt: {
            type: "string",
            description:
              "Maintenance: when it ends, ISO 8601, within 7 days of the start.",
          },
          monitorIds: {
            type: "array",
            items: { type: "string" },
            description:
              "Monitor ids affected, each in the incident's impact. Empty means the whole page.",
          },
          monitors: INCIDENT_MONITORS,
          remind: {
            type: "array",
            items: { type: "string", enum: ["day", "hour"] },
            description:
              'Maintenance: reminders before it starts, "day", "hour", both, or [] for none.',
          },
          postmortem: {
            type: ["string", "null"],
            description: "The post-mortem text. null clears it.",
          },
          repeat: {
            type: "null",
            description:
              "null stops a repeating window from planning more windows.",
          },
          internal: {
            type: "boolean",
            description:
              "On-call: false publishes an internal incident to the page. It cannot go back.",
          },
          notify: {
            type: "boolean",
            description:
              "With internal false: false publishes without telling subscribers. Default true.",
          },
        },
        ["pageId", "incidentId"],
      ),
      run: (args) => {
        const { pageId, incidentId, ...body } = args;
        return updateIncidentFor(
          caller,
          request,
          String(pageId ?? ""),
          String(incidentId ?? ""),
          body,
        );
      },
    },
    {
      name: "delete_incident",
      write: true,
      annotations: { destructiveHint: true },
      description:
        "Deletes an incident or a maintenance window with all its updates. Needs a write key.",
      inputSchema: objectSchema({ pageId: PAGE_ID, incidentId: INCIDENT_ID }, [
        "pageId",
        "incidentId",
      ]),
      run: (args) => {
        deleteIncidentFor(
          caller,
          request,
          String(args.pageId ?? ""),
          String(args.incidentId ?? ""),
        );
        return { removed: true };
      },
    },
  ];
}
