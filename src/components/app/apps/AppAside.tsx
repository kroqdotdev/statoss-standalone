import Link from "next/link";
import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage, type App } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { unkeptCount, type AppSchema } from "@/lib/app-schema";
import { projectPath } from "@/lib/scope";
import { pluralize } from "@/lib/format";
import { appRules, ruleSummary } from "@/lib/issue-alerts";
import { appLogRules } from "@/lib/log-alerts";
import { ON_CALL_OFF, onCallOn } from "@/lib/on-call";
import {
  onCallSettingsPath,
  placeTitle,
  type OnCallPlace,
} from "@/lib/on-call-place";
import { rulePageChoices, rulePageStart } from "@/lib/rule-page";

/** Where an app's alerts go, as the rail links it. */
interface AlertPlace {
  id: string;
  name: string;
  href: string;
}

/**
 * Where the app's alerts go: the pages its rules are on, else where its
 * first rule would go (src/lib/rule-page.ts). A status page by its name,
 * linked to it; a project's on-call as "On-call for Shop", linked to
 * On-call's alerts of the project.
 */
function alertPlaces(
  app: App,
  views: ReadonlyArray<{ page: OnCallPlace }>,
): AlertPlace[] {
  const db = getDrizzle();
  const of = (p: OnCallPlace): AlertPlace =>
    p.internal && p.projectId
      ? {
          id: p.id,
          name: placeTitle(p),
          href: onCallSettingsPath(p.projectId),
        }
      : { id: p.id, name: p.name, href: `/app/${p.id}` };
  if (views.length > 0) {
    const seen = new Map<string, AlertPlace>();
    for (const v of views)
      if (!seen.has(v.page.id)) seen.set(v.page.id, of(v.page));
    return [...seen.values()];
  }
  const choices = rulePageChoices(db, app);
  const start = rulePageStart(db, app, choices);
  const choice = choices.find((c) => c.id === start);
  if (!choice) return [];
  return [
    choice.internal && app.projectId
      ? {
          id: choice.id,
          name: choice.name,
          href: onCallSettingsPath(app.projectId),
        }
      : { id: choice.id, name: choice.name, href: `/app/${choice.id}` },
  ];
}

/**
 * What stands beside an app's page: its schema in a line, where its
 * issues alert, and the status page it shows on, each with its link. A
 * rail: it is on the paper, never on a sheet.
 */
export function AppAside({
  app,
  schema,
  teamId,
  manager,
}: {
  app: App;
  schema: AppSchema;
  teamId: string;
  /** Owners and admins may change the status page. */
  manager: boolean;
}) {
  const db = getDrizzle();
  const base = `/app/apps/${app.id}`;
  const page = app.pageId
    ? db
        .select({ id: statusPage.id, name: statusPage.name })
        .from(statusPage)
        .where(
          and(
            eq(statusPage.id, app.pageId),
            eq(statusPage.userId, teamId),
            visiblePage,
          ),
        )
        .get()
    : undefined;
  const unkept = unkeptCount(db, app.id);
  const onCall = onCallOn();
  const rules = onCall ? appRules(db, app.id) : [];
  const logRules = onCall ? appLogRules(db, app.id) : [];
  const goes = onCall ? alertPlaces(app, [...rules, ...logRules]) : [];
  return (
    <aside className="divide-rule min-w-0 space-y-7 divide-y">
      <section aria-labelledby="schema">
        <h2 id="schema" className="display-sm mb-2 text-[1.15rem]">
          Schema
        </h2>
        <p className="text-[14px]">
          {pluralize(schema.levels.filter((l) => !l.builtIn).length, "level")}{" "}
          of its own,{" "}
          {pluralize(schema.categories.length, "category", "categories")},{" "}
          {pluralize(schema.fields.length, "field")}.
          {unkept > 0 && ` ${unkept} seen, not kept.`}
        </p>
        <p className="mt-2 text-[13.5px]">
          <Link href={`${base}/schema`} className="link">
            Schema
          </Link>
        </p>
      </section>
      <section aria-labelledby="rules" className="pt-7">
        <h2 id="rules" className="display-sm mb-2 text-[1.15rem]">
          Alert rules
        </h2>
        {!onCall ? (
          <p className="text-muted text-[14px]">{ON_CALL_OFF}</p>
        ) : rules.length + logRules.length === 0 ? (
          <p className="text-muted text-[14px]">None.</p>
        ) : (
          <p className="text-[14px] break-words">
            {rules.length > 0 && (
              <>
                {rules[0].source.name}: {ruleSummary(rules[0].rule)}.
                {rules.length + logRules.length > 1 &&
                  ` And ${pluralize(rules.length + logRules.length - 1, "more rule")}.`}
              </>
            )}
            {rules.length === 0 && pluralize(logRules.length, "log rule")}
          </p>
        )}
        {goes.length > 0 && (
          <p className="mt-1 text-[14px] break-words">
            Alerts go to{" "}
            {goes.map((p, i) => (
              <span key={p.id}>
                {i > 0 && (i === goes.length - 1 ? " and " : ", ")}
                <Link href={p.href} className="link">
                  {p.name}
                </Link>
              </span>
            ))}
            .
          </p>
        )}
        <p className="mt-2 text-[13.5px]">
          <Link href={`${base}/alerts`} className="link">
            Alert rules
          </Link>
        </p>
      </section>
      <section aria-labelledby="logs" className="pt-7">
        <h2 id="logs" className="display-sm mb-2 text-[1.15rem]">
          Logs
        </h2>
        <p className="text-[13.5px]">
          <Link
            href={`${app.projectId ? projectPath(app.projectId, "logs") : "/app/logs"}?apps=${app.id}`}
            className="link"
          >
            Its log lines
          </Link>
        </p>
      </section>
      <section aria-labelledby="page" className="pt-7">
        <h2 id="page" className="display-sm mb-2 text-[1.15rem]">
          Status page
        </h2>
        {page ? (
          <p className="text-[14px] break-words">
            <Link href={`/app/${page.id}`} className="link">
              {page.name}
            </Link>
          </p>
        ) : (
          <p className="text-muted text-[14px]">None.</p>
        )}
        <p className="text-muted mt-1 text-[13px]">
          {app.projectId
            ? "Where its incidents post."
            : "Where its alerts page and incidents post."}
          {manager && (
            <>
              {" "}
              <Link href={`${base}/settings`} className="link">
                Change
              </Link>
            </>
          )}
        </p>
      </section>
    </aside>
  );
}
