import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { and, eq } from "drizzle-orm";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { EmptyState } from "@/components/app/EmptyState";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { teamApp } from "@/lib/apps";
import { appRules, MAX_RULES, ruleSummary } from "@/lib/issue-alerts";
import { appLogRules, logRuleSummary, MAX_LOG_RULES } from "@/lib/log-alerts";
import { ON_CALL_OFF, onCallOn } from "@/lib/on-call";
import { placeHref, placeLine, placeTitle } from "@/lib/on-call-place";
import { visiblePage } from "@/lib/page-visibility";
import { canManage } from "@/lib/teams";
import { deleteLogRuleFromMenu } from "../../log-rule-actions";
import { deleteRuleFromMenu } from "../../rule-actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Alert rules" };

function RuleRow({
  name,
  href,
  state,
  meta,
  problem,
  menu,
}: {
  name: string;
  /** The rule's own page, for managers. */
  href: string | null;
  /** ", off", ", firing". */
  state: ReactNode;
  meta: ReactNode;
  problem?: string | null;
  menu: MenuItem[];
}) {
  return (
    <ContextRow
      as="li"
      items={menu}
      label={`More for ${name}`}
      className="sheet-row flex items-start gap-3 px-4 py-3 lg:px-5"
    >
      <div className="min-w-0 flex-1 text-[14.5px]">
        <p className="font-medium">
          {href ? (
            <Link href={href} className="underline-offset-4 hover:underline">
              {name}
            </Link>
          ) : (
            name
          )}
          {state}
        </p>
        <p className="text-muted mt-0.5 text-[13.5px] break-words">{meta}</p>
        {problem && (
          <p className="text-fail mt-0.5 text-[13.5px] break-words">
            {problem}
          </p>
        )}
      </div>
      <RowMenuButton />
    </ContextRow>
  );
}

/** An app's alert rules: from its issues, and from its logs, on one tab. */
export default async function AppRulesPage(
  props: PageProps<"/app/apps/[appId]/alerts">,
) {
  const { appId } = await props.params;
  const { team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a) notFound();
  const base = `/app/apps/${a.id}`;
  const manager = canManage(team);
  const onCall = onCallOn();
  const hasPages =
    db
      .select({ id: statusPage.id })
      .from(statusPage)
      .where(and(eq(statusPage.userId, team.id), visiblePage))
      .get() !== undefined;
  const rules = onCall ? appRules(db, a.id) : [];
  const logRules = onCall ? appLogRules(db, a.id) : [];
  /**
   * A rule can be added by the owner and admins: on the project's on-call,
   * or for an app in no project, on one of the team's status pages.
   */
  const canAdd = manager && (a.projectId !== null || hasPages);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const lastAlert = (at: number | null) =>
    at !== null && (
      <>
        {" "}
        Last alert <LocalTime ts={at} style="when" now={now} />.
      </>
    );

  if (!onCall)
    return (
      <p className="text-muted max-w-[44rem] text-[14.5px]">{ON_CALL_OFF}</p>
    );

  return (
    <div className="max-w-[44rem]">
      <section aria-labelledby="issue-rules">
        <h2 id="issue-rules" className="display-sm text-[1.25rem]">
          Issue rules
        </h2>
        <p className="text-muted mt-1 text-[14px]">
          When the app&apos;s issues open on-call alerts, and where they go.
        </p>
        {rules.length === 0 ? (
          <EmptyState
            className="mt-3"
            action={
              canAdd && (
                <Link
                  href={`${base}/alerts/new`}
                  className="btn-secondary btn-sm"
                >
                  New alert rule
                </Link>
              )
            }
          >
            None.
            {!a.rulesSeeded &&
              !a.pageId &&
              (a.projectId
                ? " The usual rule is added with the app's first issue."
                : " The usual rule is added once the app shows on a page.")}
          </EmptyState>
        ) : (
          <ul className="sheet sheet-list mt-3">
            {rules.map(({ rule, source, page }) => (
              <RuleRow
                key={rule.id}
                name={source.name}
                href={manager ? `${base}/alerts/${rule.id}` : null}
                state={
                  !rule.enabled && (
                    <span className="text-muted font-normal">, off</span>
                  )
                }
                meta={
                  <>
                    {ruleSummary(rule)}. {placeLine(page)}
                    {lastAlert(rule.lastFiredAt)}
                  </>
                }
                menu={
                  manager
                    ? [
                        { label: "Edit", href: `${base}/alerts/${rule.id}` },
                        { label: placeTitle(page), href: placeHref(page) },
                        { separator: true },
                        {
                          label: "Remove",
                          action: deleteRuleFromMenu,
                          fields: { appId: a.id, ruleId: rule.id },
                          confirm: `Remove ${source.name}? Its open alerts are resolved.`,
                          danger: true,
                        },
                      ]
                    : []
                }
              />
            ))}
          </ul>
        )}
        {canAdd && rules.length > 0 && rules.length < MAX_RULES && (
          <p className="mt-4">
            <Link href={`${base}/alerts/new`} className="btn-secondary btn-sm">
              New alert rule
            </Link>
          </p>
        )}
        {manager && !hasPages && !a.projectId && (
          <p className="text-muted mt-4 text-[13.5px]">
            Rules open alerts on a status page&apos;s on-call.{" "}
            <Link href="/app/new" className="link">
              New status page
            </Link>
          </p>
        )}
      </section>

      <section aria-labelledby="log-rules" className="mt-10">
        <h2 id="log-rules" className="display-sm text-[1.25rem]">
          Log rules
        </h2>
        <p className="text-muted mt-1 text-[14px]">
          Searches of the app&apos;s logs that open on-call alerts.
        </p>
        {logRules.length === 0 ? (
          <EmptyState
            className="mt-3"
            action={
              canAdd && (
                <Link
                  href={`${base}/log-alerts/new`}
                  className="btn-secondary btn-sm"
                >
                  New log alert
                </Link>
              )
            }
          >
            None.
          </EmptyState>
        ) : (
          <ul className="sheet sheet-list mt-3">
            {logRules.map(({ rule, source, page }) => (
              <RuleRow
                key={rule.id}
                name={source.name}
                href={manager ? `${base}/log-alerts/${rule.id}` : null}
                state={
                  !rule.enabled ? (
                    <span className="text-muted font-normal">, off</span>
                  ) : (
                    rule.firing && (
                      <span className="text-fail font-normal">, firing</span>
                    )
                  )
                }
                meta={
                  <>
                    {logRuleSummary(rule)}. {placeLine(page)}
                    {lastAlert(rule.lastFiredAt)}
                  </>
                }
                problem={
                  rule.lastError
                    ? `Not checked${rule.retryAt === null ? " until edited" : ""}: ${rule.lastError}.`
                    : null
                }
                menu={
                  manager
                    ? [
                        {
                          label: "Edit",
                          href: `${base}/log-alerts/${rule.id}`,
                        },
                        { separator: true },
                        {
                          label: "Remove",
                          action: deleteLogRuleFromMenu,
                          fields: { appId: a.id, ruleId: rule.id },
                          confirm: `Remove ${source.name}? Its open alert is resolved.`,
                          danger: true,
                        },
                      ]
                    : []
                }
              />
            ))}
          </ul>
        )}
        {canAdd && logRules.length > 0 && logRules.length < MAX_LOG_RULES && (
          <p className="mt-4">
            <Link
              href={`${base}/log-alerts/new`}
              className="btn-secondary btn-sm"
            >
              New log alert
            </Link>
          </p>
        )}
      </section>
    </div>
  );
}
