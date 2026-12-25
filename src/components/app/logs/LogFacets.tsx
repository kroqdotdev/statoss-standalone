import Link from "next/link";
import { AppMark } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { LocalTime } from "@/components/LocalTime";
import type { AppMarkData } from "@/lib/app-mark";
import { withTerm, withoutTerm } from "@/lib/log-query";
import type { LogFacets as Facets, LogPattern } from "@/lib/logs";
import {
  LEVEL_NAMES,
  LEVEL_ORDER,
  levelColor,
  areaHref,
  facetTerm,
  type Params,
} from "@/lib/logs-view";
import { RangeMark } from "./LogBits";

/**
 * The facets beside the list and the patterns tab: each value a link that adds `key:value` to the search, or
 * `-key:value` to leave it out, and takes it off again when it is there.
 * Every link goes to `path`, the Logs address of the page's scope.
 */

/** A value's share of the lines, behind its row: volume, so ink and never a hue. */
const SHARE = "absolute inset-y-0 left-0 rounded-sm bg-chart-tint";

function termIn(q: string, term: string): "in" | "out" | null {
  const words = q.split(/\s+/);
  if (words.includes(term)) return "in";
  if (words.includes(`-${term}`)) return "out";
  return null;
}

function FacetValue({
  facet,
  value,
  label,
  count,
  share,
  q,
  path,
  params,
  like,
}: {
  facet: string;
  value: string;
  label: string;
  count: number;
  share: number;
  q: string;
  path: string;
  params: Params;
  like?: (typeof LEVEL_ORDER)[number];
}) {
  // A value the search box cannot say gets no links.
  const term = facetTerm(
    facet,
    value,
    ["level", "service", "env"].includes(facet),
  );
  const state = term ? termIn(q, term) : null;
  const go = (next: string) => areaHref(path, params, { q: next || null });
  const body = (
    <>
      <span
        aria-hidden="true"
        className={SHARE}
        style={{ width: `${Math.max(2, Math.min(1, share) * 100)}%` }}
      />
      <span className="relative flex min-w-0 items-center gap-1.5">
        {like && <RangeMark like={like} className="size-2" />}
        <span
          className={`truncate ${state === "out" ? "line-through" : ""} ${value === "" ? "text-muted" : ""}`}
        >
          {label}
        </span>
      </span>
      <span className="text-muted relative tabular-nums">
        {count.toLocaleString("en")}
      </span>
    </>
  );
  // A value the search holds is selected: paper and the plum edge.
  const row = `relative flex min-w-0 flex-1 items-center justify-between gap-2 rounded-sm px-1.5 py-0.5 text-[12.5px] pointer-coarse:min-h-11 ${
    state === "in" ? "sheet-row-selected font-medium" : ""
  }`;
  return (
    <li className="flex items-center gap-0.5">
      {term ? (
        <Link
          href={go(
            state === "in"
              ? withoutTerm(q, facet, value)
              : withTerm(q, facet, value),
          )}
          className={`${row} sheet-row`}
          aria-current={state === "in" ? "true" : undefined}
          title={state === "in" ? `Remove ${term}` : term}
        >
          {body}
        </Link>
      ) : (
        <span className={row}>{body}</span>
      )}
      {term && (
        <Link
          href={go(
            state === "out"
              ? withoutTerm(q, facet, value)
              : withTerm(q, facet, value, true),
          )}
          aria-label={
            state === "out" ? `Put back ${label}` : `Leave out ${label}`
          }
          title={state === "out" ? "Put back" : "Leave out"}
          className="text-muted hover:text-ink hover:bg-hover flex w-6 shrink-0 items-center justify-center rounded-sm py-0.5 text-[13px] pointer-coarse:min-h-11 pointer-coarse:w-11"
        >
          {state === "out" ? "+" : "−"}
        </Link>
      )}
    </li>
  );
}

function Group({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="min-w-0">
      <h3
        className="text-muted truncate text-[12.5px] font-medium"
        title={title}
      >
        {title}
      </h3>
      <ul className="mt-1 space-y-0.5">{children}</ul>
    </section>
  );
}

/**
 * An attribute's values behind its key and how many there are, opened with
 * a click; open already while the search names the key.
 */
function AttributeGroup({
  name,
  count,
  open,
  children,
}: {
  name: string;
  count: number;
  open: boolean;
  children: React.ReactNode;
}) {
  return (
    <details className="group min-w-0" open={open || undefined}>
      <summary className="text-muted hover:text-ink flex cursor-pointer list-none items-center gap-1.5 rounded-sm text-[12.5px] font-medium pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <span
          aria-hidden="true"
          className="inline-block w-3 text-[10px] transition-transform group-open:rotate-90"
        >
          ▸
        </span>
        <span className="min-w-0 truncate" title={name}>
          {name}
        </span>
        <span className="text-muted ml-auto tabular-nums">{count}</span>
      </summary>
      <ul className="mt-1 space-y-0.5">{children}</ul>
    </details>
  );
}

/** Whether the search already holds a term, or leaves one out, on this key. */
function searchNames(q: string, key: string): boolean {
  const lower = key.toLowerCase();
  return q.split(/\s+/).some((w) => {
    const word = w.replace(/^-/, "").toLowerCase();
    return word.startsWith(`${lower}:`);
  });
}

/**
 * Whose lines: an app inside a project, where a click shows it alone; a
 * project with every project, where a click opens that project's Logs.
 */
export interface FacetOwner {
  key: string;
  name: string;
  mark?: AppMarkData;
  count: number;
  href: string;
  /** What the link does, as its tooltip: "Only Checkout API". */
  title: string;
}

function OwnerValue({ owner, share }: { owner: FacetOwner; share: number }) {
  return (
    // The other groups' rows end in a "leave out" control; the gap here
    // keeps the counts in one column.
    <li className="flex items-center gap-0.5 pr-6 pointer-coarse:pr-11">
      <Link
        href={owner.href}
        title={owner.title}
        className="sheet-row relative flex min-w-0 flex-1 items-center justify-between gap-2 rounded-sm px-1.5 py-0.5 text-[12.5px] pointer-coarse:min-h-11"
      >
        <span
          aria-hidden="true"
          className={SHARE}
          style={{ width: `${Math.max(2, Math.min(1, share) * 100)}%` }}
        />
        <span className="relative flex min-w-0 items-center gap-1.5">
          {owner.mark && <AppMark mark={owner.mark} size="sm" />}
          <span className="truncate">{owner.name}</span>
        </span>
        <span className="text-muted relative tabular-nums">
          {owner.count.toLocaleString("en")}
        </span>
      </Link>
    </li>
  );
}

export function LogFacetList({
  facets,
  q,
  path,
  params,
  owners = [],
  ownedBy = "App",
}: {
  facets: Facets;
  q: string;
  /** The Logs address of the page's scope. */
  path: string;
  params: Params;
  /** Whose the lines are, most lines first; none where one app has them all. */
  owners?: FacetOwner[];
  /** What the owners are: apps inside a project, projects with every one. */
  ownedBy?: "App" | "Project";
}) {
  const total = Math.max(1, facets.lines);
  return (
    <div className="space-y-5">
      {facets.sampled && (
        <p className="text-muted text-[12.5px]">
          Counted over the newest {facets.lines.toLocaleString("en")} lines.
        </p>
      )}
      {owners.length > 0 && (
        <Group title={ownedBy}>
          {owners.map((o) => (
            <OwnerValue key={o.key} owner={o} share={o.count / total} />
          ))}
        </Group>
      )}
      {facets.levels.length > 0 && (
        <Group title="Level">
          {facets.levels.map((l) => (
            <FacetValue
              key={l.level}
              facet="level"
              value={l.level}
              label={LEVEL_NAMES[l.level]}
              count={l.count}
              share={l.count / total}
              q={q}
              path={path}
              params={params}
              like={l.level}
            />
          ))}
        </Group>
      )}
      {facets.services.length > 0 && (
        <Group title="Service">
          {facets.services.map((s) => (
            <FacetValue
              key={s.value}
              facet="service"
              value={s.value}
              label={s.value || "None"}
              count={s.count}
              share={s.count / total}
              q={q}
              path={path}
              params={params}
            />
          ))}
        </Group>
      )}
      {facets.environments.length > 0 && (
        <Group title="Environment">
          {facets.environments.map((e) => (
            <FacetValue
              key={e.value}
              facet="env"
              value={e.value}
              label={e.value || "None"}
              count={e.count}
              share={e.count / total}
              q={q}
              path={path}
              params={params}
            />
          ))}
        </Group>
      )}
      {facets.attributes.map((a) => (
        <AttributeGroup
          key={a.key}
          name={a.key}
          count={a.values.length}
          open={searchNames(q, a.key)}
        >
          {a.values.map((v) => (
            <FacetValue
              key={v.value}
              facet={a.key}
              value={v.value}
              label={v.value || "Empty"}
              count={v.count}
              share={v.count / Math.max(1, a.count)}
              q={q}
              path={path}
              params={params}
            />
          ))}
          {a.values.length === 0 && (
            <li className="text-muted px-1.5 text-[12.5px]">
              {a.count.toLocaleString("en")} lines, values too long to list
            </li>
          )}
        </AttributeGroup>
      ))}
      {facets.lines === 0 && (
        <p className="text-muted text-[12.5px]">No lines to count.</p>
      )}
    </div>
  );
}

/** A pattern as its links name it: the text, cut. */
function patternName(p: LogPattern): string {
  const text = p.text || p.sample;
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** A pattern's lines by level as one thin stacked bar. */
function LevelMix({
  levels,
  count,
}: {
  levels: LogPattern["levels"];
  count: number;
}) {
  const parts = LEVEL_ORDER.filter((l) => levels[l] > 0);
  return (
    <span
      className="bg-bg-sunken flex h-1.5 w-24 shrink-0 gap-px overflow-hidden rounded-full"
      role="img"
      aria-label={parts
        .map((l) => `${LEVEL_NAMES[l]} ${levels[l].toLocaleString("en")}`)
        .join(", ")}
      title={parts
        .map((l) => `${LEVEL_NAMES[l]} ${levels[l].toLocaleString("en")}`)
        .join(", ")}
    >
      {parts.map((l) => (
        <span
          key={l}
          style={{
            width: `${(levels[l] / Math.max(1, count)) * 100}%`,
            background: levelColor(l),
          }}
        />
      ))}
    </span>
  );
}

export function LogPatternList({
  patterns,
  q,
  path,
  params,
  now,
}: {
  patterns: LogPattern[];
  q: string;
  /** The Logs address of the page's scope. */
  path: string;
  params: Params;
  now: number;
}) {
  if (patterns.length === 0)
    return <EmptyState>No patterns in this time.</EmptyState>;
  return (
    <ul aria-label="Patterns" className="sheet sheet-list">
      {patterns.map((p) => (
        <li key={p.hash} className="px-4 py-3">
          <div className="flex items-start gap-3">
            <p className="min-w-0 flex-1 font-mono text-[13px] break-all">
              {p.text.length > 300 ? `${p.text.slice(0, 300)}…` : p.text}
            </p>
            <span className="shrink-0 text-[15px] tabular-nums">
              {p.count.toLocaleString("en")}
            </span>
          </div>
          <p className="text-muted mt-1 truncate font-mono text-[12px]">
            {p.sample.slice(0, 300)}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px]">
            <LevelMix levels={p.levels} count={p.count} />
            <span className="text-muted">
              Last{" "}
              <LocalTime ts={Date.parse(p.lastSeen)} style="when" now={now} />
            </span>
            <Link
              href={areaHref(path, params, {
                q: withTerm(q, "pattern", p.hash),
                tab: null,
              })}
              aria-label={`Only this: ${patternName(p)}`}
              className="link"
            >
              Only this
            </Link>
            <Link
              href={areaHref(path, params, {
                q: withTerm(q, "pattern", p.hash, true),
              })}
              aria-label={`Hide this: ${patternName(p)}`}
              className="link"
            >
              Hide this
            </Link>
          </div>
        </li>
      ))}
    </ul>
  );
}
