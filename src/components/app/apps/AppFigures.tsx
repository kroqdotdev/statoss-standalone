import Link from "next/link";
import { changeOf, Figure, Figures } from "@/components/app/charts/Figure";
import { SeriesChart } from "@/components/app/charts/SeriesChart";
import { TopTable } from "@/components/app/charts/TopTable";
import { SheetSection } from "@/components/app/Sheet";
import type { Search } from "@/lib/app-dashboard";
import type { AppView, EventFilter } from "@/lib/app-dashboard-events";
import { formatCount } from "@/lib/format";
import { eventBars } from "@/lib/project-overview";

/** The address's keys the category and field form writes itself. */
const OWN = ["category", "field", "value"];

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/**
 * Narrows an app's figures to a category, and to a value of a field. The
 * rest of the address (the environment, the range) is kept; "Clear" goes
 * back to it alone. Nothing is drawn for an app with neither.
 */
export function EventFilterForm({
  path,
  params,
  filter,
}: {
  /** The page the form is on. */
  path: string;
  params: Search;
  filter: EventFilter;
}) {
  const { categoryOptions, fieldOptions, category, field, value } = filter;
  if (categoryOptions.length === 0 && fieldOptions.length === 0) return null;
  const kept = Object.entries(params).filter(([k]) => !OWN.includes(k));
  const cleared = new URLSearchParams(
    kept.map(([k, v]) => [k, one(v)] as [string, string]),
  ).toString();
  return (
    <form
      // Drawn afresh when the address changes, so "Clear" empties it.
      key={`${category}\u0000${field}\u0000${value}`}
      action={path}
      aria-label="Category and field"
      className="mt-2 flex flex-wrap items-center gap-2"
    >
      {kept.map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={one(v)} />
      ))}
      {categoryOptions.length > 0 && (
        <>
          <label className="sr-only" htmlFor="app-category">
            Category
          </label>
          <select
            id="app-category"
            name="category"
            defaultValue={category}
            className="field h-8 w-auto max-w-full min-w-0 py-0 text-[14px]"
          >
            <option value="">Every category</option>
            {categoryOptions.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
        </>
      )}
      {fieldOptions.length > 0 && (
        <span className="flex max-w-full min-w-0 items-center gap-1">
          <label className="sr-only" htmlFor="app-field">
            Field
          </label>
          <select
            id="app-field"
            name="field"
            defaultValue={field}
            className="field h-8 w-auto min-w-0 py-0 text-[14px]"
          >
            <option value="">Any field</option>
            {fieldOptions.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label}
              </option>
            ))}
          </select>
          <label className="sr-only" htmlFor="app-value">
            Value
          </label>
          <input
            id="app-value"
            name="value"
            defaultValue={value}
            placeholder="is"
            className="field h-8 w-32 shrink-0 text-[14px]"
          />
        </span>
      )}
      <button type="submit" className="btn-secondary btn-sm">
        Apply
      </button>
      {(category || field) && (
        <Link href={cleared ? `${path}?${cleared}` : path} className="btn-text">
          Clear
        </Link>
      )}
    </form>
  );
}

/**
 * An app's figures for the range: events, users, new issues and
 * unresolved; then, when the events could be read, events by level with
 * the deploys marked, a sheet per category, and the top issues, each
 * under its heading on the paper. What could not be read shows "?".
 */
export function AppFigures({
  view,
  issuesHref,
}: {
  view: AppView;
  /** The app's open issues, which the unresolved figure opens. */
  issuesHref: string;
}) {
  const { events, counts, win, now, markers, markerNoun } = view;
  const { eventsBefore, fresh, than } = view;
  // Nothing in either window has nothing to compare.
  const moved = (n: number, before: number | null | undefined) =>
    before === null || before === undefined || n + before === 0
      ? null
      : changeOf(n, before, than);
  return (
    <>
      {!events && (
        <p className="text-muted mt-6 text-[14.5px]">
          Events are not available right now.
        </p>
      )}
      <section aria-label="Totals" className="mt-6">
        <Figures>
          <Figure
            value={events ? formatCount(events.levels.total) : "?"}
            label="events"
            change={events && moved(events.levels.total, eventsBefore)}
            spark={events && eventBars([events])}
          />
          <Figure
            value={events ? formatCount(events.users) : "?"}
            label="users"
          />
          <Figure
            value={formatCount(counts.fresh)}
            label="new issues"
            change={moved(counts.fresh, fresh?.before)}
            spark={fresh?.bars}
          />
          <Figure
            value={formatCount(counts.unresolved)}
            label="open issues"
            href={issuesHref}
          />
        </Figures>
      </section>
      {events && (
        <>
          <SheetSection title="Events by level" className="mt-10">
            <div className="p-4">
              <SeriesChart
                series={events.levels.series}
                from={win.from}
                to={win.to}
                bucketMs={events.levels.bucketMs}
                markers={markers}
                markerNoun={markerNoun}
                now={now}
                title="Events"
              />
            </div>
          </SheetSection>
          {events.sections.length > 0 && (
            <section className="mt-10">
              <h2 className="display-sm text-[1.25rem]">Categories</h2>
              {/* Each category's name on the paper, its chart and issues on its own sheet. */}
              <div className="mt-3 grid gap-x-4 gap-y-6 lg:grid-cols-2">
                {events.sections.map((s) => (
                  <section key={s.row.key} className="flex min-w-0 flex-col">
                    <h3 className="mb-2 flex items-center gap-2 text-[15px] font-medium">
                      <span
                        aria-hidden="true"
                        className="inline-block size-2.5 shrink-0 rounded-[2px]"
                        style={{ background: s.row.color ?? undefined }}
                      />
                      <span className="min-w-0 truncate">{s.row.label}</span>
                      {/* Its chart says the total; without one, the heading does. */}
                      {!s.series && (
                        <span className="text-muted ml-auto shrink-0 text-[13px] font-normal tabular-nums">
                          {s.row.value.toLocaleString("en")}
                        </span>
                      )}
                    </h3>
                    <div className="sheet flex-1">
                      <div className="p-4">
                        <SeriesChart
                          series={s.series ? [s.series] : []}
                          from={win.from}
                          to={win.to}
                          bucketMs={events.levels.bucketMs}
                          markers={markers}
                          markerNoun={markerNoun}
                          now={now}
                          height={72}
                          title={`${s.row.label}, events`}
                        />
                      </div>
                      <div className="border-rule border-t">
                        <TopTable
                          rows={s.issues}
                          unit="Events"
                          empty="No issues in this time."
                          head={false}
                        />
                      </div>
                    </div>
                  </section>
                ))}
              </div>
              {events.more > 0 && (
                <p className="text-muted mt-3 text-[13.5px]">
                  {events.more} more{" "}
                  {events.more === 1 ? "category" : "categories"}.
                </p>
              )}
            </section>
          )}
          <SheetSection title="Top issues" className="mt-10">
            <TopTable rows={events.top} unit="Events" />
          </SheetSection>
        </>
      )}
    </>
  );
}
