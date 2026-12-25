"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { switchTeam } from "@/app/app/account/team/actions";
import { PulseMark } from "@/components/PulseMark";
import {
  ALL_PROJECTS,
  PROJECTS_BEFORE_SCROLL,
  SCOPE_COOKIE,
  SCOPE_COOKIE_DAYS,
  areaOf,
  listOrder,
  resolveScope,
  sectionsOf,
  type Area,
  type ScopeNow,
  type Section,
} from "@/lib/app-areas";
import type { PageState, ShellProject } from "@/lib/shell";
import { AppMark } from "../AppMark";
import { MenuButton, type MenuItem } from "../Menu";
import { ShellScope } from "./InProject";
import { PersonMenu } from "./PersonMenu";
import { CommandPalette, PALETTE_EVENT } from "../rail/CommandPalette";
import { RailIcon, type RailIconName } from "../rail/RailIcons";

/**
 * The dashboard's frame: one sidebar with the team and the person at the
 * ends and, between them, Now, the sections of one scope (a project, or all
 * projects), the list of projects to pick the scope from, and the team's
 * other areas. On a phone the sidebar is a sheet behind a menu button.
 */

const DOT: Record<PageState, string> = {
  down: "bg-fail",
  slow: "bg-slow",
  up: "bg-up",
  none: "bg-faint",
  paused: "bg-transparent ring-1 ring-inset ring-faint",
  maintenance: "bg-transparent ring-2 ring-inset ring-slow",
};

const DOT_LABEL: Record<PageState, string> = {
  down: "down",
  slow: "slow",
  up: "up",
  none: "no checks",
  paused: "paused",
  maintenance: "in maintenance",
};

const SECTION_ICON: Record<Section, RailIconName> = {
  overview: "overview",
  issues: "issues",
  logs: "logs",
  monitors: "monitors",
  incidents: "incidents",
  page: "pages",
  settings: "project",
};

export interface AppShellProps {
  children: ReactNode;
  /** The pulse band, drawn on the server. */
  band: ReactNode;
  teams: Array<{ id: string; name: string }>;
  activeTeam: string;
  teamName: string;
  userName: string;
  userEmail: string;
  /** The server's name, from the appName setting. */
  appName: string;
  /** The server's admin (src/lib/admin.ts), who sees Server and Probers. */
  admin: boolean;
  /** Whether the team has on-call. */
  onCall: boolean;
  /** Every project of the team, by name. */
  projects: ShellProject[];
  /** The scope shown last, from its cookie: a project's id, "all", or null. */
  scope: string | null;
  /** Counts beside the areas: things needing someone now, open alerts. */
  counts: { now: number; oncall: number };
}

function Count({
  n,
  quiet = false,
  id,
  what,
}: {
  n: number;
  quiet?: boolean;
  /** The link points at this for its description, so its name stays the area's. */
  id: string;
  /** What is counted, said after the number: "15 to review". */
  what?: string;
}) {
  if (n <= 0) return null;
  return (
    <span
      id={id}
      // Read as the link's description, so its name stays the area's alone.
      aria-hidden="true"
      className={`font-display ml-auto min-w-5 rounded-full px-1.5 text-center text-[12.5px] leading-5 font-semibold tabular-nums ${
        quiet ? "text-muted" : "bg-fail text-white"
      }`}
    >
      {n > 99 ? "99+" : n}
      {what && <span className="sr-only"> {what}</span>}
    </span>
  );
}

const ROW =
  "relative flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[14.5px] font-medium transition-colors pointer-coarse:min-h-11";
const ROW_ON =
  "bg-bg text-ink before:bg-brand shadow-[inset_0_0_0_1px_var(--rule)] before:absolute before:top-2 before:bottom-2 before:-left-3 before:w-[3px] before:rounded-r";
const ROW_OFF = "text-ink hover:bg-hover";

function Nav({
  props,
  area,
  now,
}: {
  props: AppShellProps;
  area: Area | null;
  now: ScopeNow;
}) {
  // The sidebar and the phone sheet each draw the list: ids per copy.
  const idBase = useId();
  const row = (
    key: string,
    href: string,
    label: string,
    icon: RailIconName,
    active: boolean,
    count = 0,
    quiet = false,
    what?: string,
  ) => {
    const countId = `${idBase}-${key}`;
    return (
      <Link
        key={key}
        href={href}
        aria-current={active ? "page" : undefined}
        aria-describedby={count > 0 ? countId : undefined}
        className={`${ROW} ${active ? ROW_ON : ROW_OFF}`}
      >
        <RailIcon
          name={icon}
          className={`!h-[18px] !w-[18px] ${active ? "text-ink" : "text-muted"}`}
        />
        {label}
        <Count n={count} quiet={quiet} id={countId} what={what} />
      </Link>
    );
  };
  const item = (
    key: Area,
    href: string,
    label: string,
    icon: RailIconName,
    count = 0,
  ) => row(key, href, label, icon, key === area, count);

  const { projects } = props;
  // One project is the whole dashboard: no header, no list to pick from.
  const many = projects.length > 1;
  const shown = projects.find((p) => p.id === now.scope);
  const all = now.scope === ALL_PROJECTS;
  const review = all
    ? projects.reduce((n, p) => n + p.review, 0)
    : (shown?.review ?? 0);
  const listed = listOrder(projects);
  const scrolls = projects.length > PROJECTS_BEFORE_SCROLL;
  const pick =
    "flex items-center gap-2 rounded-md px-2.5 py-1 text-[14px] -outline-offset-2 pointer-coarse:min-h-11";
  const picked = (on: boolean) =>
    on
      ? "bg-bg text-ink font-medium shadow-[inset_0_0_0_1px_var(--rule)]"
      : "text-ink hover:bg-hover";

  return (
    <nav aria-label="Areas" className="flex flex-1 flex-col gap-px">
      {item("now", "/app", "Now", "now", props.counts.now)}
      {projects.length === 0 && item("new", "/app/new", "New project", "plus")}

      {now.scope !== null && (
        <div
          role="group"
          aria-label={all ? "All projects" : (shown?.name ?? "Project")}
          className={`flex flex-col gap-px ${many ? "mt-3" : ""}`}
        >
          {many && (
            // Whose sections these are. Not a link: Overview under it and
            // its row in the list both go there.
            <div
              className="flex items-center gap-2.5 px-2.5 py-1.5 text-[15px] font-semibold"
              title={all ? undefined : shown?.name}
            >
              {all ? (
                <RailIcon name="grid" className="!h-[18px] !w-[18px]" />
              ) : (
                shown && <AppMark mark={shown.mark} />
              )}
              <span className="truncate">
                {all ? "All projects" : shown?.name}
              </span>
            </div>
          )}
          {/* Room for all seven, so the list under it stays where it is
              when a scope with fewer is picked. */}
          <div
            className={`flex flex-col gap-px ${many ? "pointer-fine:min-h-[245px]" : ""}`}
          >
            {sectionsOf(now.scope).map((s) =>
              row(
                `section-${s.key}`,
                s.href,
                s.label,
                SECTION_ICON[s.key],
                s.key === now.section,
                s.key === "issues" ? review : 0,
                true,
                "to review",
              ),
            )}
          </div>
        </div>
      )}

      {many && (
        <div className="mt-3 mb-3 flex flex-col">
          <div className="flex items-center pr-1 pl-2.5">
            {/* Not a heading: the page beside it has its own. */}
            <span
              id={`${idBase}-projects`}
              className="text-muted text-[13px] font-medium"
            >
              Projects
            </span>
            <Link
              href="/app/new"
              aria-label="New project"
              title="New project"
              className="text-muted hover:bg-hover hover:text-ink ml-auto grid size-7 place-items-center rounded-md pointer-coarse:size-11"
            >
              <RailIcon name="plus" className="!h-4 !w-4" />
            </Link>
          </div>
          <ul
            aria-labelledby={`${idBase}-projects`}
            className={`flex flex-col gap-px ${
              scrolls
                ? "border-rule max-h-[17.75rem] overflow-y-auto overscroll-contain border-y py-px"
                : ""
            }`}
          >
            {listed.map((p) => {
              // Marked only when the address is in it: on a team screen
              // its sections stay showing, and nothing here is current.
              const on = now.settled && p.id === now.scope;
              const countId = `${idBase}-review-${p.id}`;
              return (
                <li key={p.id}>
                  <Link
                    href={`/app/projects/${p.id}`}
                    aria-current={on ? "true" : undefined}
                    // Its name and its state, said as one: "Northwind, down".
                    aria-label={`${p.name}, ${DOT_LABEL[p.state]}`}
                    title={p.name}
                    aria-describedby={p.review > 0 ? countId : undefined}
                    className={`${pick} ${picked(on)}`}
                  >
                    <span
                      className={`size-2 shrink-0 rounded-full ${DOT[p.state]}`}
                      aria-hidden="true"
                    />
                    <AppMark mark={p.mark} />
                    <span className="truncate">{p.name}</span>
                    <Count n={p.review} quiet id={countId} what="to review" />
                  </Link>
                </li>
              );
            })}
          </ul>
          <Link
            href="/app/projects"
            aria-current={all && now.settled ? "true" : undefined}
            className={`${pick} mt-px ${picked(all && now.settled)}`}
          >
            {/* Under the dots and the marks: the glyph spans both columns. */}
            <span className="grid w-9 shrink-0 place-items-center">
              <RailIcon name="grid" className="text-muted !h-4 !w-4" />
            </span>
            All projects
          </Link>
        </div>
      )}

      {props.onCall &&
        item(
          "oncall",
          "/app/on-call",
          "On-call",
          "oncall",
          props.counts.oncall,
        )}
      {item("dashboards", "/app/dashboards", "Dashboards", "dashboards")}
      <div className="border-rule mt-auto flex flex-col gap-px border-t pt-3">
        {item("settings", "/app/account", "Settings", "settings")}
        {props.admin && (
          <>
            {item("server", "/app/server", "Server", "operations")}
            {item("probers", "/app/probers", "Probers", "monitors")}
          </>
        )}
        {row("help", "/docs", "Help", "help", false)}
      </div>
    </nav>
  );
}

function Top({ props }: { props: AppShellProps }) {
  const switching: MenuItem[] =
    props.teams.length > 1
      ? props.teams.map((t) => ({
          label: t.id === props.activeTeam ? `${t.name} (now)` : t.name,
          action: switchTeam,
          fields: { teamId: t.id },
        }))
      : [];
  return (
    <div className="flex items-center gap-2.5 px-1.5">
      <Link
        href="/app"
        aria-label={`${props.appName}, now`}
        className="bg-ink text-bg grid size-7 shrink-0 place-items-center rounded-[7px]"
      >
        <PulseMark className="h-[9px] w-auto" />
      </Link>
      <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
        {props.teamName}
      </span>
      {switching.length > 0 && (
        <MenuButton items={switching} label="Switch team">
          <span aria-hidden="true">⇅</span>
          <span className="sr-only">Switch team</span>
        </MenuButton>
      )}
    </div>
  );
}

function Find({ mac }: { mac: boolean }) {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event(PALETTE_EVENT))}
      className="border-rule-strong bg-bg text-muted hover:border-muted hover:text-ink flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[14px] transition-colors pointer-coarse:min-h-11"
    >
      <RailIcon name="explore" className="!h-4 !w-4" />
      <span className="flex-1">Search or jump to</span>
      <kbd className="border-rule-strong rounded border px-1 font-sans text-[11px] pointer-coarse:hidden">
        {mac ? "⌘K" : "Ctrl K"}
      </kbd>
    </button>
  );
}

export function AppShell(props: AppShellProps) {
  const pathname = usePathname();
  const area = areaOf(pathname);
  // The project the page on show said it is in: an issue's, a release's.
  const [marker, setMarker] = useState<string | null>(null);
  const shellScope = useMemo(() => ({ setProject: setMarker }), []);
  // The scope shown last, kept for the screens that belong to none.
  const [last, setLast] = useState(props.scope);
  const held = useMemo(
    () =>
      props.projects.map((p) => ({
        id: p.id,
        pages: p.pages.map((page) => page.id),
        apps: p.apps,
        // Which one shows first on a screen that names none: the troubled.
        state: p.state,
      })),
    [props.projects],
  );
  const now = resolveScope({ pathname, projects: held, marker, last });
  if (now.settled && now.scope !== null && now.scope !== last)
    setLast(now.scope);
  // The project whose sections show, for the palette; none with all projects.
  const shown = props.projects.find((p) => p.id === now.scope);
  const [sheet, setSheet] = useState(false);
  const [mac, setMac] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const sheetId = useId();
  const opener = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMac(/Mac|iPhone|iPad/.test(navigator.platform));
  }, []);

  // The next first paint starts on the same scope. It only picks which
  // shortcuts show: every screen reads its scope from its own address.
  useEffect(() => {
    if (!last) return;
    document.cookie = `${SCOPE_COOKIE}=${encodeURIComponent(last)}; path=/app; max-age=${SCOPE_COOKIE_DAYS * 24 * 3600}; samesite=lax`;
  }, [last]);

  // A new page closes the sheet.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSheet(false);
  }, [pathname]);

  // The sheet is modal: focus starts in it and stays in it, the page
  // under it does not scroll, and Escape gives focus back to Menu.
  useEffect(() => {
    if (!sheet) return;
    const el = sheetRef.current;
    el?.querySelector<HTMLElement>("a, button")?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSheet(false);
        opener.current?.focus();
        return;
      }
      if (e.key !== "Tab" || !el) return;
      const all = Array.from(
        el.querySelectorAll<HTMLElement>(
          "a[href], button:not([disabled]), input, select, [tabindex]:not([tabindex='-1'])",
        ),
      );
      const first = all[0];
      const last = all.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = overflow;
    };
  }, [sheet]);

  const column = (
    <>
      <Top props={props} />
      <div className="mt-3 mb-3">
        <Find mac={mac} />
      </div>
      {/* Out to the sidebar's edges, so the current item's edge is not cut off. */}
      <div className="-mx-3 flex min-h-0 flex-1 flex-col overflow-y-auto px-3">
        <Nav props={props} area={area} now={now} />
      </div>
      <PersonMenu userName={props.userName} email={props.userEmail} />
    </>
  );

  return (
    <>
      <div className="flex min-h-full flex-1 flex-col lg:flex-row">
        {/* Past the sidebar's links, for the keyboard. */}
        <a
          href="#content"
          className="bg-bg-raised text-ink border-rule sr-only rounded-md border px-3 py-2 text-[14px] font-medium focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[60]"
        >
          Skip to the content
        </a>
        <aside
          className={`border-rule bg-bg-sunken hidden w-60 shrink-0 flex-col border-r px-3 py-3.5 lg:sticky lg:top-0 lg:z-30 lg:flex lg:h-screen`}
        >
          {column}
        </aside>

        {/* On a phone: the team, search and the menu, in one row. */}
        <div className="border-rule bg-bg-sunken flex items-center gap-2 border-b px-4 py-2.5 lg:hidden">
          <Link
            href="/app"
            aria-label={`${props.appName}, now`}
            className="bg-ink text-bg grid size-7 shrink-0 place-items-center rounded-[7px]"
          >
            <PulseMark className="h-[9px] w-auto" />
          </Link>
          <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
            {props.teamName}
          </span>
          <button
            type="button"
            aria-label="Search or jump to"
            onClick={() => window.dispatchEvent(new Event(PALETTE_EVENT))}
            className="text-muted hover:text-ink grid size-11 place-items-center rounded-lg"
          >
            <RailIcon name="explore" />
          </button>
          <button
            ref={opener}
            type="button"
            aria-label="Menu"
            aria-expanded={sheet}
            aria-controls={sheet ? sheetId : undefined}
            onClick={() => setSheet(true)}
            className="text-muted hover:text-ink relative grid size-11 place-items-center rounded-lg"
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
              className="size-5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
            {props.counts.now > 0 && (
              <span
                aria-hidden="true"
                className="bg-fail absolute top-2 right-2 size-2 rounded-full"
              />
            )}
          </button>
        </div>
        {sheet && (
          <div className="fixed inset-0 z-50 lg:hidden">
            <button
              type="button"
              aria-label="Close the menu"
              onClick={() => setSheet(false)}
              className="absolute inset-0 bg-black/40"
            />
            <div
              ref={sheetRef}
              id={sheetId}
              role="dialog"
              aria-modal="true"
              aria-label="Menu"
              // A link taken closes the sheet, the one to the screen
              // already open too: its address does not change.
              onClick={(e) => {
                if ((e.target as HTMLElement).closest("a")) setSheet(false);
              }}
              className="bg-bg-sunken absolute inset-y-0 left-0 flex w-[min(19rem,85vw)] flex-col px-3 py-3.5 shadow-[var(--shadow-deep)]"
            >
              {column}
            </div>
          </div>
        )}

        {props.children && (
          <div className="flex min-w-0 flex-1 flex-col">
            {props.band}
            <ShellScope.Provider value={shellScope}>
              {props.children}
            </ShellScope.Provider>
          </div>
        )}
        <CommandPalette
          onCall={props.onCall}
          projects={props.projects.length}
          scope={shown ? { id: shown.id, name: shown.name } : null}
        />
      </div>
    </>
  );
}
