/**
 * Where an address is in the dashboard, for the sidebar's markers. The
 * sidebar has the team's own areas (Now, On-call, Dashboards, Settings),
 * the admin's (Server, Probers) and one block of sections that belongs to a scope: one
 * project, or all projects. This file says which area an address is in,
 * which scope's sections show for it, and which of them is the current one.
 * It only chooses the shortcuts on show: no data is read by it.
 */

export type Area =
  "now" | "new" | "oncall" | "dashboards" | "settings" | "server" | "probers";

/** The team's own area an address is in, or null inside a scope's sections. */
export function areaOf(pathname: string): Area | null {
  if (pathname === "/app") return "now";
  switch (pathname.split("/")[2] ?? "") {
    case "new":
      return "new";
    case "on-call":
      return "oncall";
    case "dashboards":
      return "dashboards";
    case "account":
      return "settings";
    case "server":
      return "server";
    case "probers":
      return "probers";
    default:
      // An alert and a source are On-call's, though their address is a
      // status page's: /app/<page>/alerts/...
      return pathname.split("/")[3] === "alerts" ? "oncall" : null;
  }
}

/** A scope's sections, in the order the sidebar lists them. */
export type Section =
  | "overview"
  | "issues"
  | "logs"
  | "monitors"
  | "incidents"
  | "page"
  | "settings";

/** The scope that is every project of the team. */
export const ALL_PROJECTS = "all";

/** The cookie the last scope is kept in: a project's id, or "all". */
export const SCOPE_COOKIE = "statoss-scope";
export const SCOPE_COOKIE_DAYS = 90;

/** A project as the resolver needs it: its id, its state and what it holds. */
export interface AreaProject {
  id: string;
  /** Its worst page's state: with nothing remembered, a troubled one shows. */
  state?: string;
  /** Its status pages' ids. */
  pages: string[];
  /** Its apps' ids. */
  apps: string[];
}

export interface ScopeInput {
  pathname: string;
  /**
   * The team's projects by name. With nothing remembered, the first that
   * is down, slow or in maintenance shows, else the first.
   */
  projects: AreaProject[];
  /** The project the page on show said it is in (InProject), or null. */
  marker: string | null;
  /** The scope shown last: a project's id, "all", or null. */
  last: string | null;
}

export interface ScopeNow {
  /** Whose sections show: a project's id, "all", or null for a team with no project. */
  scope: string | null;
  /** The section the address is in, or null on a screen outside them. */
  section: Section | null;
  /** The address or the page chose the scope, so it is the one to remember. */
  settled: boolean;
}

/** After /app/projects/<id>/: the section each address is in. */
const IN_PROJECT: Record<string, Section> = {
  issues: "issues",
  explore: "issues",
  releases: "issues",
  alerts: "issues",
  logs: "logs",
  monitors: "monitors",
  incidents: "incidents",
  "status-page": "page",
  settings: "settings",
};

/** The lists of all projects, each at /app/<name> and nothing after it. */
const IN_ALL: Record<string, Section> = {
  projects: "overview",
  issues: "issues",
  explore: "issues",
  releases: "issues",
  logs: "logs",
  apps: "overview",
};

/** A page that names its project (an issue's, a release's): the section its address is in. */
const BY_MARKER: Record<string, Section> = {
  issues: "issues",
  explore: "issues",
  releases: "issues",
  logs: "logs",
  apps: "overview",
};

/**
 * Which scope's sections the sidebar shows for an address, and the current
 * one. In this order:
 *   a. the address names a project: /app/projects/<id>/...;
 *   b. the address is a status page's (/app/<pageId>/...) or an app's
 *      (/app/apps/<appId>/...): its project;
 *   c. the page on show said which project it is in (an issue, a release);
 *   d. the lists of all projects: /app/projects, /app/issues, /app/explore,
 *      /app/releases, /app/logs, /app/apps and /app/apps/new;
 *   e. anything else (Now, On-call, Settings, an issue's page before it
 *      has said its project): the last scope, with no section current.
 * A team with one project has no "all": that project always shows, and the
 * lists of all projects count as its own.
 */
export function resolveScope({
  pathname,
  projects,
  marker,
  last,
}: ScopeInput): ScopeNow {
  if (projects.length === 0)
    return { scope: null, section: null, settled: false };
  const [, first = "", second = "", third = ""] = pathname
    .split("/")
    .filter((part) => part !== "");
  const only = projects.length === 1 ? projects[0].id : null;
  const has = (id: string) => projects.some((p) => p.id === id);
  const at = (scope: string, section: Section | null): ScopeNow => ({
    scope: only ?? scope,
    section,
    settled: true,
  });
  const kept: ScopeNow = {
    scope:
      only ??
      (last === ALL_PROJECTS || (last !== null && has(last))
        ? last
        : troubleFirst(projects.map((p) => ({ ...p, state: p.state ?? "" })))[0]
            .id),
    section: null,
    settled: false,
  };

  // a. A project's own addresses. One that is not the team's is a 404.
  if (first === "projects" && second !== "") {
    if (!has(second)) return kept;
    return at(second, third === "" ? "overview" : (IN_PROJECT[third] ?? null));
  }

  // b. An app's addresses, and a status page's.
  if (first === "apps" && second !== "" && second !== "new") {
    const owner = projects.find((p) => p.apps.includes(second));
    // An app's own page is under the overview, which lists the apps.
    return owner ? at(owner.id, "overview") : kept;
  }
  const owner = projects.find((p) => p.pages.includes(first));
  if (owner)
    return at(
      owner.id,
      second === "monitors"
        ? "monitors"
        : second === "incidents"
          ? "incidents"
          : // On-call's alerts and sources: its project shows, On-call is current.
            second === "alerts"
            ? null
            : "page",
    );

  // c. The page said so.
  if (marker !== null && has(marker))
    return at(marker, BY_MARKER[first] ?? null);

  // d. The lists of all projects.
  const list =
    second === "" || (first === "apps" && second === "new")
      ? IN_ALL[first]
      : undefined;
  if (list) return only ? at(only, list) : at(ALL_PROJECTS, list);

  // e. A team screen, or a page that has not said its project yet.
  return kept;
}

export interface SectionLink {
  key: Section;
  label: string;
  href: string;
}

/** The sections of a scope: a project's seven, or the three of all projects. */
export function sectionsOf(scope: string): SectionLink[] {
  if (scope === ALL_PROJECTS)
    return [
      { key: "overview", label: "Overview", href: "/app/projects" },
      { key: "issues", label: "Issues", href: "/app/issues" },
      { key: "logs", label: "Logs", href: "/app/logs" },
    ];
  const base = `/app/projects/${scope}`;
  return [
    { key: "overview", label: "Overview", href: base },
    { key: "issues", label: "Issues", href: `${base}/issues` },
    { key: "logs", label: "Logs", href: `${base}/logs` },
    { key: "monitors", label: "Monitors", href: `${base}/monitors` },
    { key: "incidents", label: "Incidents", href: `${base}/incidents` },
    { key: "page", label: "Status page", href: `${base}/status-page` },
    { key: "settings", label: "Project settings", href: `${base}/settings` },
  ];
}

/** Past this many projects the sidebar's list scrolls, troubled ones first. */
export const PROJECTS_BEFORE_SCROLL = 10;

const TROUBLE: Record<string, number> = { down: 0, slow: 1, maintenance: 2 };

/** The ones that are down, then slow, then in maintenance, before the rest; else as given. */
export function troubleFirst<T extends { state: string }>(projects: T[]): T[] {
  const rank = (p: T) => TROUBLE[p.state] ?? 3;
  return projects
    .map((p, i) => ({ p, i }))
    .sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i)
    .map(({ p }) => p);
}

/**
 * The projects as the sidebar lists them: by name, each where it was a
 * moment ago, and once the list is long enough to scroll, the troubled
 * ones before the rest.
 */
export function listOrder<T extends { state: string }>(projects: T[]): T[] {
  return projects.length <= PROJECTS_BEFORE_SCROLL
    ? projects
    : troubleFirst(projects);
}
