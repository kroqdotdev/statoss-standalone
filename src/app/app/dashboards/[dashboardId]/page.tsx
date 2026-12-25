import { requireTeam } from "@/lib/session";
import {
  ERRORS_OFF_LINE,
  ErrorsOff,
  errorsOff,
} from "@/components/app/ErrorsOff";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AreaFilters } from "@/components/app/AreaFilters";
import { BigNumber } from "@/components/app/charts/BigNumber";
import { LogStream } from "@/components/app/charts/LogStream";
import {
  SeriesChart,
  type ChartMarker,
} from "@/components/app/charts/SeriesChart";
import { TopTable } from "@/components/app/charts/TopTable";
import {
  AddWidget,
  RemoveDashboardForm,
  RenameDashboardForm,
  WidgetChoicesProvider,
  WidgetControls,
  type WidgetChoices,
} from "@/components/app/DashboardForms";
import { EmptyState } from "@/components/app/EmptyState";
import { MenuButton } from "@/components/app/Menu";
import { PageHeader } from "@/components/app/PageHeader";
import { getDrizzle, type Db } from "@/db";
import { WIDGET_KINDS, type DashboardWidget } from "@/db/schema";
import { releaseMarkers } from "@/lib/app-dashboard";
import { appSchemas } from "@/lib/app-schema";
import { clickhouse, type ChClient } from "@/lib/clickhouse";
import {
  DASHBOARD_NAME_MAX,
  KIND_NAMES,
  WIDGET_BODY_MAX,
  WIDGET_TITLE_MAX,
  WIDGETS_MAX,
  dashboardWidgets,
  teamDashboard,
  widgetQuery,
  widgetTitle,
} from "@/lib/dashboards";
import { rangeMs } from "@/lib/filters";
import { areaContext } from "@/lib/filters-server";
import { STREAM_LINES } from "@/lib/log-widgets";
import { FIELDS_MAX } from "@/lib/schema-sql";
import {
  EMPTY_QUERY,
  GROUP_BYS,
  GROUP_NAMES,
  LOG_GROUP_BYS,
  MEASURE_NAMES,
  MEASURES,
  runWidget,
  widgetApps,
  type WidgetQuery,
  type WidgetResult,
} from "@/lib/widgets";
import { deleteDashboardFromMenu } from "../dashboard-actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Dashboard" };

/** Buckets a chart is drawn in, by its width. */
const BUCKETS = { half: 30, full: 60 } as const;

type Shown =
  | { state: "text" }
  | { state: "failed" }
  | { state: "unread" }
  | { state: "nologs" }
  | { state: "off" }
  | { state: "done"; result: WidgetResult; markers: ChartMarker[] };

/** One widget's numbers; a failure costs only that widget. */
async function readWidget(
  ch: ChClient | null,
  db: Db,
  ctx: { teamId: string; chosen: string[]; env: string | null },
  span: { from: number; to: number },
  w: DashboardWidget,
  q: WidgetQuery | null,
): Promise<Shown> {
  if (w.kind === "text") return { state: "text" };
  if (!q) return { state: "unread" };
  if (!ch) return { state: errorsOff() ? "off" : "failed" };
  const chart = w.kind === "bar" || w.kind === "line";
  const apps = widgetApps(db, ctx.teamId, q, ctx.chosen);
  try {
    const result = await runWidget(
      ch,
      db,
      { apps, env: ctx.env, ...span },
      q,
      w.kind === "stream"
        ? { lines: STREAM_LINES }
        : chart
          ? { series: BUCKETS[w.width] }
          : w.kind === "table"
            ? { rows: true }
            : {},
    );
    const markers = chart
      ? releaseMarkers(db, apps, span.from, span.to).map((r) => ({
          at: r.at,
          label: r.version,
        }))
      : [];
    return { state: "done", result, markers };
  } catch (err) {
    console.error("[dashboards] widget not read", err);
    return { state: "failed" };
  }
}

/** A log widget's search in the Logs area, over the apps it names. */
function logsHref(q: WidgetQuery): string {
  const params = new URLSearchParams();
  if (q.search) params.set("q", q.search);
  if (q.apps.length > 0) params.set("apps", q.apps.join(","));
  const s = params.toString();
  return `/app/logs${s ? `?${s}` : ""}`;
}

function TextBody({ body }: { body: string }) {
  return (
    <div className="space-y-2 text-[14.5px] leading-relaxed">
      {body.split(/\n\s*\n/).map((p, i) => (
        <p key={i} className="break-words whitespace-pre-line">
          {p}
        </p>
      ))}
    </div>
  );
}

export default async function DashboardPage(
  props: PageProps<"/app/dashboards/[dashboardId]">,
) {
  const { dashboardId } = await props.params;
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const d = teamDashboard(db, team.id, dashboardId);
  if (!d) notFound();
  const context = await areaContext(
    team.id,
    session.user.id,
    await props.searchParams,
  );
  const widgets = dashboardWidgets(db, d.id);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const span = { from: now - rangeMs(context.filter.range), to: now };
  const ch = clickhouse();
  const queries = widgets.map((w) => widgetQuery(w));
  const shown = await Promise.all(
    widgets.map((w, i) =>
      readWidget(
        ch,
        db,
        { teamId: team.id, chosen: context.chosen, env: context.filter.env },
        span,
        w,
        queries[i],
      ),
    ),
  );
  const schemas = appSchemas(db, context.apps);
  const choices: WidgetChoices = {
    dashboardId: d.id,
    apps: context.apps.map((a) => {
      const s = schemas.get(a.id);
      return {
        id: a.id,
        name: a.name,
        levels: (s?.levels ?? [])
          .filter((l) => l.mergedInto === null)
          .map((l) => ({ key: l.key, label: l.label, severity: l.severity })),
        categories: (s?.categories ?? [])
          .filter((c) => c.mergedInto === null && !c.hidden)
          .map((c) => ({ key: c.key, label: c.label })),
        fields: (s?.fields ?? [])
          .filter((f) => f.mergedInto === null)
          .map((f) => ({ key: f.key, label: f.label })),
      };
    }),
    chosen: context.chosen,
    kinds: WIDGET_KINDS.map((k) => ({
      value: k,
      label: KIND_NAMES[k],
    })),
    measures: MEASURES.map((m) => ({
      value: m,
      label: MEASURE_NAMES[m],
    })),
    groupBys: GROUP_BYS.filter((g) => g !== "service").map((g) => ({
      value: g,
      label: GROUP_NAMES[g],
    })),
    logGroupBys: LOG_GROUP_BYS.map((g) => ({
      value: g,
      label: g === "field" ? "An attribute" : GROUP_NAMES[g],
    })),
    titleMax: WIDGET_TITLE_MAX,
    bodyMax: WIDGET_BODY_MAX,
    fieldsMax: FIELDS_MAX,
  };
  return (
    <div data-page="wide">
      <PageHeader
        crumbs={[{ href: "/app/dashboards", label: "Dashboards" }]}
        title={d.name}
        sub={`${widgets.length} ${widgets.length === 1 ? "widget" : "widgets"}`}
        actions={
          <MenuButton
            label={`More for ${d.name}`}
            items={[
              { label: "Rename", href: "#name" },
              {
                label: "Remove dashboard",
                action: deleteDashboardFromMenu,
                fields: { dashboardId: d.id },
                confirm: "Its widgets go with it.",
                danger: true,
              },
            ]}
          />
        }
      />
      <AreaFilters context={context} />
      {errorsOff() && widgets.some((w) => w.kind !== "text") && (
        <ErrorsOff className="mt-6" />
      )}
      <WidgetChoicesProvider value={choices}>
        {widgets.length === 0 ? (
          <EmptyState className="mt-6">No widgets yet.</EmptyState>
        ) : (
          <div className="mt-6 grid gap-x-4 gap-y-8 md:grid-cols-2">
            {widgets.map((w, i) => {
              const q = queries[i];
              const title = widgetTitle(w, q);
              const s = shown[i];
              // A widget: its title on the paper, what it shows on a sheet,
              // and its controls on the paper under it.
              return (
                <section
                  key={w.id}
                  data-widget={w.kind}
                  className={`flex min-w-0 flex-col ${w.width === "full" ? "md:col-span-2" : ""}`}
                >
                  <h2 className="display-sm mb-3 text-[1.25rem] break-words">
                    {title}
                  </h2>
                  <div className="sheet flex-1">
                    {s.state === "text" ? (
                      <div className="p-4">
                        <TextBody body={w.body ?? ""} />
                      </div>
                    ) : s.state === "unread" ? (
                      <p className="text-muted p-4 text-[13.5px]">
                        Its query does not read. Edit it.
                      </p>
                    ) : s.state === "off" ? (
                      <p className="text-muted p-4 text-[13.5px]">
                        {ERRORS_OFF_LINE}
                      </p>
                    ) : s.state === "nologs" ? (
                      <p className="text-muted p-4 text-[13.5px]">
                        This team has no logs.
                      </p>
                    ) : s.state === "failed" ? (
                      <p className="text-muted p-4 text-[13.5px]">
                        {q?.measure === "logs" ? "Logs" : "Events"} are not
                        available right now.
                      </p>
                    ) : w.kind === "stream" ? (
                      <LogStream
                        lines={s.result.lines ?? []}
                        href={logsHref(q!)}
                        now={now}
                      />
                    ) : w.kind === "number" ? (
                      <div className="px-4 py-4 sm:px-5">
                        <BigNumber
                          label={MEASURE_NAMES[q!.measure]}
                          value={s.result.total}
                        />
                      </div>
                    ) : w.kind === "table" ? (
                      <TopTable
                        rows={s.result.rows}
                        unit={MEASURE_NAMES[q!.measure]}
                      />
                    ) : (
                      <div className="p-4">
                        <SeriesChart
                          series={s.result.series}
                          from={s.result.from}
                          to={s.result.to}
                          bucketMs={s.result.bucketMs}
                          kind={w.kind === "line" ? "line" : "bar"}
                          markers={s.markers}
                          // An app's releases, not a project's deploys.
                          markerNoun="Release"
                          now={now}
                          title={title}
                          noun={MEASURE_NAMES[q!.measure].toLowerCase()}
                        />
                      </div>
                    )}
                  </div>
                  <WidgetControls
                    widgetId={w.id}
                    first={i === 0}
                    last={i === widgets.length - 1}
                    values={{
                      kind: w.kind,
                      title: w.title,
                      width: w.width,
                      body: w.body ?? "",
                      query: q ?? EMPTY_QUERY,
                    }}
                  />
                </section>
              );
            })}
          </div>
        )}
        <div className="mt-6">
          {widgets.length >= WIDGETS_MAX ? (
            <p className="text-muted text-[13.5px]">
              A dashboard holds {WIDGETS_MAX} widgets.
            </p>
          ) : (
            <AddWidget />
          )}
        </div>
      </WidgetChoicesProvider>
      <div className="border-rule mt-12 max-w-[40rem] space-y-8 border-t pt-8">
        <section id="name" className="scroll-mt-24">
          <h2 className="display-sm text-[1.25rem]">Name</h2>
          <div className="mt-3">
            <RenameDashboardForm
              dashboardId={d.id}
              name={d.name}
              max={DASHBOARD_NAME_MAX}
            />
          </div>
        </section>
        <section className="border-rule border-t pt-6">
          <p className="text-muted mb-3 text-[13.5px]">
            Its widgets go with it.
          </p>
          <RemoveDashboardForm dashboardId={d.id} />
        </section>
      </div>
    </div>
  );
}
