import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { IssuesHeader } from "@/app/app/issues/header";
import { AppTag } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import type { App } from "@/db/schema";
import { appRules, MAX_RULES, ruleSummary } from "@/lib/issue-alerts";
import { appLogRules, logRuleSummary, MAX_LOG_RULES } from "@/lib/log-alerts";
import { ON_CALL_OFF, onCallOn } from "@/lib/on-call";
import { placeLine } from "@/lib/on-call-place";
import { projectScope } from "@/lib/scope";
import { canManage } from "@/lib/teams";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/alerts">,
): Promise<Metadata> {
  return projectTitle(props.params, "Alert rules");
}

/** A rule of either kind, as the list shows it. */
interface Row {
  id: string;
  app: App;
  kind: "Issue rule" | "Log rule";
  name: string;
  /** The rule's own page, where it is edited and removed. */
  href: string;
  /** ", off", ", firing". */
  state: ReactNode;
  /** The rule in a line, as its app's page says it. */
  summary: string;
  /** Where its alerts open: "On Shop EU." or "On-call for Shop." */
  page: string;
  lastFiredAt: number | null;
  problem: string | null;
}

/**
 * A project's alert rules: its apps' issue rules and log rules in one
 * list, each with its app. A rule is made and changed on its app's own
 * pages, which this list links to.
 */
export default async function ProjectAlertRulesPage(
  props: PageProps<"/app/projects/[projectId]/alerts">,
) {
  const { projectId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const scope = projectScope(db, team.id, projectId);
  if (!scope) notFound();
  const apps = scope.apps;
  const manager = canManage(team);
  const onCall = onCallOn();

  if (!onCall) {
    return (
      <div>
        <IssuesHeader scope={scope} />
        <div className="max-w-[44rem]">
          <p className="text-muted text-[14.5px]">{ON_CALL_OFF}</p>
        </div>
      </div>
    );
  }

  // The project's apps always can: their rules open alerts on the
  // project's on-call (src/lib/rule-page.ts).
  const canAdd = manager;
  // Each app's rules, its issue rules first; the apps by name.
  const rows: Row[] = [];
  /** What each app may still be given: an issue rule, a log rule. */
  const room = new Map<string, { issue: boolean; log: boolean }>();
  for (const a of apps) {
    const base = `/app/apps/${a.id}`;
    const issueRules = appRules(db, a.id);
    const logRules = appLogRules(db, a.id);
    room.set(a.id, {
      issue: issueRules.length < MAX_RULES,
      log: logRules.length < MAX_LOG_RULES,
    });
    for (const { rule, source, page } of issueRules)
      rows.push({
        id: rule.id,
        app: a,
        kind: "Issue rule",
        name: source.name,
        href: `${base}/alerts/${rule.id}`,
        state: !rule.enabled && (
          <span className="text-muted font-normal">, off</span>
        ),
        summary: ruleSummary(rule),
        page: placeLine(page),
        lastFiredAt: rule.lastFiredAt,
        problem: null,
      });
    for (const { rule, source, page } of logRules)
      rows.push({
        id: rule.id,
        app: a,
        kind: "Log rule",
        name: source.name,
        href: `${base}/log-alerts/${rule.id}`,
        state: !rule.enabled ? (
          <span className="text-muted font-normal">, off</span>
        ) : (
          rule.firing && <span className="text-fail font-normal">, firing</span>
        ),
        summary: logRuleSummary(rule),
        page: placeLine(page),
        lastFiredAt: rule.lastFiredAt,
        problem: rule.lastError
          ? `Not checked${rule.retryAt === null ? " until edited" : ""}: ${rule.lastError}.`
          : null,
      });
  }
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const only = apps.length === 1 ? apps[0] : null;
  /** The links that start a new rule for an app, where it has room. */
  const newRule = (a: App, className: string) => (
    <>
      {room.get(a.id)?.issue && (
        <Link href={`/app/apps/${a.id}/alerts/new`} className={className}>
          New alert rule
        </Link>
      )}
      {room.get(a.id)?.log && (
        <Link href={`/app/apps/${a.id}/log-alerts/new`} className={className}>
          New log alert
        </Link>
      )}
    </>
  );

  return (
    <div>
      <IssuesHeader scope={scope} />
      <div className="max-w-[44rem]">
        {apps.length === 0 ? (
          <EmptyState>No apps yet.</EmptyState>
        ) : rows.length === 0 ? (
          <EmptyState>
            None.
            {only &&
              !only.rulesSeeded &&
              !only.pageId &&
              " The usual rule is added with the app's first issue."}
          </EmptyState>
        ) : (
          <ul aria-label="Alert rules" className="sheet sheet-list">
            {rows.map((r) => {
              const menu: MenuItem[] = [
                ...(manager ? [{ label: "Edit", href: r.href }] : []),
                { label: "The app", href: `/app/apps/${r.app.id}/alerts` },
              ];
              return (
                <ContextRow
                  key={`${r.kind}:${r.id}`}
                  as="li"
                  items={menu}
                  label={`More for ${r.name}`}
                  className="sheet-row flex items-start gap-3 px-4 py-3 lg:px-5"
                >
                  <div className="min-w-0 flex-1 text-[14.5px]">
                    <p className="font-medium break-words">
                      {manager ? (
                        <Link
                          href={r.href}
                          className="underline-offset-4 hover:underline"
                        >
                          {r.name}
                        </Link>
                      ) : (
                        r.name
                      )}
                      {r.state}
                    </p>
                    <p className="text-muted mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px]">
                      <AppTag
                        mark={scope.marker.ofApp(r.app)}
                        name={r.app.name}
                        className="text-ink font-medium"
                      />
                      <span>{r.kind}</span>
                    </p>
                    <p className="text-muted mt-1 text-[13.5px] break-words">
                      {r.summary}. {r.page}
                      {r.lastFiredAt !== null && (
                        <>
                          {" "}
                          Last alert{" "}
                          <LocalTime
                            ts={r.lastFiredAt}
                            style="when"
                            now={now}
                          />
                          .
                        </>
                      )}
                    </p>
                    {r.problem && (
                      <p className="text-fail mt-0.5 text-[13.5px] break-words">
                        {r.problem}
                      </p>
                    )}
                  </div>
                  <RowMenuButton />
                </ContextRow>
              );
            })}
          </ul>
        )}
        {canAdd && only && (
          <p className="mt-4 flex flex-wrap gap-2">
            {newRule(only, "btn-secondary btn-sm")}
          </p>
        )}
        {canAdd && apps.length > 1 && (
          <section aria-labelledby="new-rule" className="mt-10">
            <h2 id="new-rule" className="display-sm text-[1.25rem]">
              New rule
            </h2>
            <ul className="sheet sheet-list mt-3">
              {apps.map((a) => (
                <li
                  key={a.id}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2.5 text-[14.5px] lg:px-5"
                >
                  <AppTag
                    mark={scope.marker.ofApp(a)}
                    name={a.name}
                    className="font-medium"
                  />
                  <span className="flex flex-wrap gap-x-4 gap-y-1">
                    {newRule(a, "link")}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
