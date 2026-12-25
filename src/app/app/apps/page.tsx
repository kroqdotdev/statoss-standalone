import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { and, count, eq, inArray } from "drizzle-orm";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { AppMark } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { PageHeader } from "@/components/app/PageHeader";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { issue } from "@/db/schema";
import { teamMarker } from "@/lib/projects";
import { platformOf, starredApps, teamApps } from "@/lib/apps";
import { formatCount, pluralize } from "@/lib/format";
import { canManage } from "@/lib/teams";
import { removeAppFromMenu, starAppFromMenu } from "./actions";
import { projectPath } from "@/lib/scope";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Apps" };

export default async function AppsPage() {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const apps = teamApps(db, team.id);
  const marks = teamMarker(db, team.id);
  const ids = apps.map((a) => a.id);
  const starred = starredApps(db, session.user.id, ids);
  const manager = canManage(team);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const open = new Map(
    ids.length === 0
      ? []
      : db
          .select({ appId: issue.appId, n: count() })
          .from(issue)
          .where(and(inArray(issue.appId, ids), eq(issue.status, "unresolved")))
          .groupBy(issue.appId)
          .all()
          .map((r) => [r.appId, r.n]),
  );
  // Starred first, then the troubled, then by name.
  const ordered = [...apps].sort(
    (a, b) =>
      Number(starred.has(b.id)) - Number(starred.has(a.id)) ||
      (open.get(b.id) ?? 0) - (open.get(a.id) ?? 0) ||
      a.name.localeCompare(b.name),
  );
  const sending = apps.filter((a) => a.lastEventAt !== null).length;
  // The sheet's table sets each cell's sides, head and hairline.
  const cell = "align-top";
  return (
    <>
      <PageHeader
        title="Apps"
        sub={
          apps.length > 0
            ? `${pluralize(apps.length, "app")}, ${sending} sending events`
            : undefined
        }
        actions={
          manager && (
            <Link href="/app/apps/new" className="btn-primary">
              New app
            </Link>
          )
        }
      />
      {ordered.length === 0 ? (
        <EmptyState
          action={
            manager && (
              <Link href="/app/apps/new" className="btn-secondary btn-sm">
                New app
              </Link>
            )
          }
        >
          No apps yet.
        </EmptyState>
      ) : (
        <div className="sheet">
          <table className="sheet-table text-[14.5px]">
            <thead>
              <tr>
                <th scope="col">App</th>
                <th scope="col" className="hidden sm:table-cell">
                  Platform
                </th>
                <th scope="col" className="!text-right">
                  Open issues
                </th>
                <th scope="col" className="!text-right">
                  Last error
                </th>
                <th scope="col" className="hidden md:table-cell">
                  Project
                </th>
                <th scope="col">
                  <span className="sr-only">More</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((a) => {
                const issues = open.get(a.id) ?? 0;
                const star = starred.has(a.id);
                const base = `/app/apps/${a.id}`;
                const menu: MenuItem[] = [
                  { label: "Open", href: base },
                  { label: "Setup", href: `${base}/setup` },
                  { label: "Send logs", href: `${base}/logs` },
                  { label: "Alert rules", href: `${base}/alerts` },
                  ...(manager
                    ? [{ label: "Settings", href: `${base}/settings` }]
                    : []),
                  { separator: true },
                  {
                    label: star ? "Unstar" : "Star",
                    action: starAppFromMenu,
                    fields: { appId: a.id, on: star ? "0" : "1" },
                  },
                  ...(manager
                    ? [
                        { separator: true } as const,
                        {
                          label: "Remove",
                          action: removeAppFromMenu,
                          fields: { appId: a.id },
                          confirm: `Remove ${a.name} and its keys?`,
                          danger: true,
                        },
                      ]
                    : []),
                ];
                const owner = marks.project(a.projectId);
                return (
                  <ContextRow
                    key={a.id}
                    as="tr"
                    items={menu}
                    label={`More for ${a.name}`}
                    className="sheet-row"
                  >
                    <td className={cell}>
                      <div className="flex gap-2.5">
                        <AppMark mark={marks.ofApp(a)} className="mt-0.5" />
                        <div className="min-w-0">
                          <Link
                            href={base}
                            className="font-medium underline-offset-4 hover:underline"
                          >
                            {a.name}
                          </Link>
                          {star && (
                            <span
                              className="text-brand ml-1.5"
                              aria-label="Starred"
                            >
                              ★
                            </span>
                          )}
                          <span className="text-muted block text-[13px]">
                            {a.slug}
                            {issues === 0 && a.lastEventAt !== null
                              ? ", no open issues"
                              : ""}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className={`${cell} text-muted hidden sm:table-cell`}>
                      {a.platform
                        ? (platformOf(a.platform)?.name ?? a.platform)
                        : ""}
                    </td>
                    <td
                      className={`${cell} font-display text-right text-[17px] leading-tight font-medium tabular-nums ${issues === 0 ? "text-muted" : ""}`}
                    >
                      {formatCount(issues)}
                    </td>
                    <td
                      className={`${cell} text-right whitespace-nowrap ${a.lastEventAt === null ? "" : "font-display text-[17px] leading-tight font-medium tabular-nums"}`}
                    >
                      {a.lastEventAt !== null ? (
                        <LocalTime ts={a.lastEventAt} style="when" now={now} />
                      ) : (
                        <Link
                          href={`${base}/setup`}
                          className="link text-[13.5px] whitespace-normal"
                        >
                          Waiting for the first error
                        </Link>
                      )}
                    </td>
                    <td className={`${cell} hidden md:table-cell`}>
                      {owner ? (
                        <Link href={projectPath(owner.id)} className="link">
                          {owner.name}
                        </Link>
                      ) : (
                        <span className="text-muted">None</span>
                      )}
                    </td>
                    <td className="w-10 !py-2 !pr-2 text-right align-top lg:!pr-3">
                      <RowMenuButton />
                    </td>
                  </ContextRow>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
