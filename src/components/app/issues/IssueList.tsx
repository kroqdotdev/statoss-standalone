"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ActionState } from "@/app/app/actions";
import { changeIssue, mergeIssueGroup } from "@/app/app/issues/actions";
import { ActionMenu } from "@/components/app/ActionMenu";
import { AppTag, ScopeTag } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { LevelMark } from "@/components/app/LevelMark";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { LocalTime } from "@/components/LocalTime";
import type { AppMarkData } from "@/lib/app-mark";
import { formatUtcStamp } from "@/lib/format";
import { useViewerZone } from "@/lib/viewer-zone";

/**
 * The issue list: one sheet holding the bar of picked actions and a table
 * with a row per issue, two lines each: what it is, then whose, its id,
 * where and when. A checkbox picks several for the bar, each row has its
 * menu, and the keyboard: j and k move, x picks, Enter opens, e resolves,
 * Escape lets go.
 */

export interface ListRow {
  id: string;
  shortId: string;
  appName: string;
  /** The app's mark inside a project; the project's in a list of every project's. */
  mark: AppMarkData;
  /** The issue's project, in a list of every project's; null inside one. */
  projectName: string | null;
  /** The list inside the issue's project, or inside a project with this app alone. */
  ownerHref: string;
  title: string;
  culprit: string;
  /** As the app's schema shows it: a label, a CSS colour and the severity range it ranks in. */
  level: { label: string; color: string; like: string };
  category: { label: string; color: string } | null;
  status: string;
  substatus: string;
  priority: string;
  unread: boolean;
  firstSeen: number;
  lastSeen: number;
  events: number | null;
  users: number | null;
  spark: number[] | null;
  assignee: string | null;
}

const SPARK_W = 120;
const SPARK_H = 28;

/**
 * The trend over the range, a bar a bucket on a baseline; the last bar is
 * now. Ink, whatever the level: the mark beside the title says that.
 */
function Spark({ bars }: { bars: number[] }) {
  const max = Math.max(1, ...bars);
  const step = SPARK_W / Math.max(1, bars.length);
  const w = Math.min(3, Math.max(1, step - 1));
  return (
    <svg
      width={SPARK_W}
      height={SPARK_H}
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      aria-hidden="true"
      className="block"
    >
      <rect
        x={0}
        y={SPARK_H - 1}
        width={SPARK_W}
        height={1}
        className="fill-[var(--rule-strong)]"
      />
      {bars.map((n, i) => {
        if (n === 0) return null;
        const h = Math.max(2, Math.round((n / max) * (SPARK_H - 1)));
        return (
          <rect
            key={i}
            x={(i + 1) * step - w}
            y={SPARK_H - 1 - h}
            width={w}
            height={h}
            rx={1}
            className={
              i === bars.length - 1
                ? "fill-[var(--ink)]"
                : "fill-[var(--chart-ink)]"
            }
          />
        );
      })}
    </svg>
  );
}

/**
 * When it was last seen, and first: the first only where the line has the
 * room, and always in what pointing at it says.
 */
function Seen({
  first,
  last,
  now,
}: {
  first: number;
  last: number;
  now: number;
}) {
  const zone = useViewerZone("UTC");
  const known = [first, last].every((t) =>
    Number.isFinite(new Date(t).getTime()),
  );
  return (
    <span
      className="shrink-0"
      title={
        known
          ? `Last seen ${formatUtcStamp(last, zone)}, first seen ${formatUtcStamp(first, zone)}`
          : undefined
      }
    >
      Last <LocalTime ts={last} style="when" now={now} />
      <span className="sr-only @3xl:not-sr-only">
        , first <LocalTime ts={first} style="when" now={now} />
      </span>
    </span>
  );
}

function count(n: number | null): string {
  if (n === null) return "?";
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  return n.toLocaleString("en");
}

function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("") || "?"
  );
}

const PRIORITIES: Array<[string, string]> = [
  ["high", "High"],
  ["medium", "Medium"],
  ["low", "Low"],
];

export function IssueList({
  rows,
  now,
  members,
  me,
  searched = false,
  clearHref,
}: {
  rows: ListRow[];
  now: number;
  members: { id: string; name: string }[];
  /** The person signed in, for "Assign to me". */
  me: string;
  /** The list is a search's answer: an empty one says nothing matches. */
  searched?: boolean;
  /** The list without the search, offered when nothing matches. */
  clearHref?: string;
}) {
  const router = useRouter();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [at, setAt] = useState(-1);
  const [state, dispatch, pending] = useActionState<ActionState, FormData>(
    changeIssue,
    {},
  );
  const [mergeState, dispatchMerge, merging] = useActionState<
    ActionState,
    FormData
  >(mergeIssueGroup, {});
  const list = useRef<HTMLTableSectionElement>(null);
  /** Set by j and k: focus follows the row they land on. */
  const follow = useRef(false);

  const send = (
    ids: string[],
    change: string,
    extra: Record<string, string> = {},
  ) => {
    if (ids.length === 0) return;
    const data = new FormData();
    for (const id of ids) data.append("issueId", id);
    data.set("change", change);
    for (const [k, v] of Object.entries(extra)) data.set(k, v);
    startTransition(() => dispatch(data));
    // Every action lets go of the picks: issues it moved out of this tab
    // must not stay picked, unseen, for the next one.
    setPicked(new Set());
  };

  const merge = () => {
    const data = new FormData();
    for (const id of shown) data.append("issueId", id);
    startTransition(() => dispatchMerge(data));
    setPicked(new Set());
  };

  // Keys act on the list unless someone is typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        (target &&
          (target.isContentEditable ||
            ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(
              target.tagName,
            ) ||
            // A focused row opens itself on Enter.
            (e.key === "Enter" && target.closest("a"))))
      )
        return;
      if (rows.length === 0) return;
      // The row the keys point at, unless the list changed under them.
      const row = at >= 0 ? rows[at] : undefined;
      if (e.key === "j") {
        e.preventDefault();
        setAt((i) => Math.min(rows.length - 1, i + 1));
        follow.current = true;
      } else if (e.key === "k") {
        e.preventDefault();
        setAt((i) => Math.max(0, i - 1));
        follow.current = true;
      } else if (e.key === "x" && row) {
        const id = row.id;
        setPicked((p) => {
          const next = new Set(p);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      } else if (e.key === "Enter" && row) {
        router.push(`/app/issues/${row.id}`);
      } else if (e.key === "e" && row) {
        send([row.id], "resolve");
      } else if (e.key === "Escape") {
        setPicked(new Set());
        setAt(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Only j and k move the page: a tap on a row must not scroll it away
  // from under the finger.
  useEffect(() => {
    if (at < 0 || !follow.current) return;
    follow.current = false;
    const row = list.current?.querySelector<HTMLElement>(`[data-row="${at}"]`);
    row?.scrollIntoView({ block: "nearest" });
    row?.querySelector<HTMLElement>("a[data-open]")?.focus();
  }, [at]);

  // Only picks still in the list count, whatever else the set holds.
  const shown = rows.filter((r) => picked.has(r.id)).map((r) => r.id);
  const ids = shown;
  const allPicked = rows.length > 0 && rows.every((r) => picked.has(r.id));
  const problem = state.error ?? mergeState.error;
  const anySpark = rows.some((r) => r.spark !== null);

  /** The row's menu: what the bar does to a selection, for this one issue. */
  const menuOf = (r: ListRow): MenuItem[] => [
    { label: "Open", href: `/app/issues/${r.id}` },
    { separator: true },
    ...(r.status === "unresolved"
      ? [{ label: "Resolve", onSelect: () => send([r.id], "resolve") }]
      : [
          {
            label: r.status === "resolved" ? "Unresolve" : "Unarchive",
            onSelect: () => send([r.id], "unresolve"),
          },
        ]),
    ...(r.status !== "archived"
      ? [{ label: "Archive", onSelect: () => send([r.id], "archive") }]
      : []),
    { label: "Mark reviewed", onSelect: () => send([r.id], "review") },
    {
      label: "Assign to me",
      onSelect: () => send([r.id], "assign", { assignee: me }),
    },
    { separator: true },
    ...PRIORITIES.filter(([p]) => p !== r.priority).map(([p, label]) => ({
      label: `Priority ${label.toLowerCase()}`,
      onSelect: () => send([r.id], "priority", { priority: p }),
    })),
    { separator: true },
    {
      label: "Copy the id",
      onSelect: () => {
        navigator.clipboard?.writeText(r.shortId).catch(() => {});
      },
    },
  ];

  if (rows.length === 0)
    return (
      <div>
        {problem && (
          <p role="alert" className="text-fail mb-2 text-[13.5px]">
            {problem}
          </p>
        )}
        <EmptyState
          action={
            searched && clearHref ? (
              <Link href={clearHref} className="btn-secondary btn-sm">
                Clear the search
              </Link>
            ) : undefined
          }
        >
          {searched ? "No issues match." : "No issues in this time."}
        </EmptyState>
      </div>
    );

  return (
    <div className="sheet">
      <div
        role="region"
        aria-label="Selected issues"
        className="border-rule flex min-h-11 flex-wrap items-center gap-2 border-b py-1 pr-3 pl-4 lg:pl-5 pointer-coarse:pl-2!"
      >
        <label className="flex items-center gap-2 text-[13.5px]">
          <span className="flex items-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center">
            <input
              type="checkbox"
              checked={allPicked}
              aria-label="Pick every issue on this page"
              className="accent-[var(--brand)] pointer-coarse:size-5"
              onChange={(e) =>
                setPicked(
                  e.target.checked ? new Set(rows.map((r) => r.id)) : new Set(),
                )
              }
            />
          </span>
          {shown.length > 0 && (
            <span>
              <span className="font-display text-[15px] font-medium tabular-nums">
                {shown.length}
              </span>{" "}
              picked
            </span>
          )}
        </label>
        {shown.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={pending}
              onClick={() => send(ids, "resolve")}
            >
              Resolve
            </button>
            <ActionMenu
              label="Archive"
              disabled={pending}
              choices={[
                { value: "archive", label: "For good" },
                { value: "archive-day", label: "For a day" },
                { value: "archive-week", label: "For a week" },
              ]}
              onChoose={(v) => send(ids, v)}
            />
            <ActionMenu
              label="Priority"
              disabled={pending}
              choices={PRIORITIES.map(([value, label]) => ({ value, label }))}
              onChoose={(v) => send(ids, "priority", { priority: v })}
            />
            <ActionMenu
              label="Assign"
              disabled={pending}
              choices={[
                { value: "none", label: "Nobody" },
                ...members.map((m) => ({ value: m.id, label: m.name })),
              ]}
              onChoose={(v) =>
                send(ids, "assign", { assignee: v === "none" ? "" : v })
              }
            />
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={pending}
              onClick={() => send(ids, "review")}
            >
              Mark reviewed
            </button>
            {shown.length > 1 && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={merging}
                onClick={merge}
              >
                Merge
              </button>
            )}
            <button
              type="button"
              className="btn-ghost btn-sm ml-auto"
              onClick={() => setPicked(new Set())}
            >
              Clear
            </button>
          </div>
        )}
        {problem && (
          <p role="alert" className="text-fail text-[13.5px]">
            {problem}
          </p>
        )}
      </div>
      {/* Fixed columns: the issue takes what the others leave, so a long
          title is cut short instead of pushing the counts off the page, and
          the counts keep their width however wide the sheet is. The head
          sits under the bar, so its corners stay square. */}
      <table className="sheet-table table-fixed [&>thead>tr>th]:rounded-none!">
        <thead>
          <tr>
            <th scope="col" className="w-9 pointer-coarse:w-[3.25rem]">
              <span className="sr-only">Picked</span>
            </th>
            <th scope="col">Issue</th>
            {anySpark && (
              <th scope="col" className="hidden w-[8.5rem] md:table-cell">
                Trend
              </th>
            )}
            <th scope="col" className="w-14 text-right! sm:w-[4.5rem]">
              Events
            </th>
            <th scope="col" className="hidden w-16 text-right! sm:table-cell">
              Users
            </th>
            {/* From xl: at lg the sidebar comes in too, and the issue
                would be left a phone's width. */}
            <th scope="col" className="hidden w-20 xl:table-cell">
              Priority
            </th>
            <th scope="col" className="hidden w-20 xl:table-cell">
              Assignee
            </th>
            <th scope="col" className="w-10 pointer-coarse:w-12">
              <span className="sr-only">More</span>
            </th>
          </tr>
        </thead>
        <tbody ref={list}>
          {rows.map((r, i) => (
            <ContextRow
              key={r.id}
              as="tr"
              data-row={i}
              items={menuOf(r)}
              label={`More for ${r.shortId}`}
              // The row the keys point at is selected: paper and the plum
              // edge. A picked row is paper alone; its tick says the rest.
              className={`group sheet-row align-middle ${
                i === at
                  ? "sheet-row-selected"
                  : picked.has(r.id)
                    ? "[&>td]:bg-surface-hover"
                    : ""
              }`}
            >
              <td className="pr-0! pointer-coarse:py-0! pointer-coarse:pl-2!">
                <span className="flex items-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center">
                  <input
                    type="checkbox"
                    className="accent-[var(--brand)] pointer-coarse:size-5"
                    checked={picked.has(r.id)}
                    aria-label={`Pick ${r.shortId}`}
                    onChange={(e) =>
                      setPicked((p) => {
                        const next = new Set(p);
                        if (e.target.checked) next.add(r.id);
                        else next.delete(r.id);
                        return next;
                      })
                    }
                  />
                </span>
              </td>
              <td className="min-w-0">
                <div className="flex items-start gap-2.5">
                  <LevelMark
                    like={r.level.like}
                    color={r.level.color}
                    label={r.level.label}
                    className="mt-[5px] size-2.5"
                  />
                  <div className="@container min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2 max-sm:items-start">
                      {/* One line; two on a phone, where one would cut
                          every title to its first words. */}
                      <Link
                        href={`/app/issues/${r.id}`}
                        data-open
                        className={`min-w-0 text-[15px] leading-5 underline-offset-4 hover:underline max-sm:line-clamp-2 max-sm:break-words sm:truncate ${r.unread ? "font-semibold" : "font-normal"}`}
                        onFocus={() => setAt(i)}
                      >
                        {r.title}
                      </Link>
                      {r.substatus === "regressed" &&
                        r.status === "unresolved" && (
                          <span className="chip bg-fail-tint text-fail h-[19px] shrink-0 text-[12px]">
                            Regressed
                          </span>
                        )}
                      {r.substatus === "new" && r.status === "unresolved" && (
                        <span className="chip bg-bg-sunken text-muted h-[19px] shrink-0 text-[12px]">
                          New
                        </span>
                      )}
                    </div>
                    {/* One line; it wraps where the row is narrow. Whose it is, the id
                        and when are always whole; the category and the
                        culprit show where the row has room for them, and
                        the culprit is the one cut short. */}
                    <div className="text-muted mt-px flex min-w-0 items-center gap-x-3 text-[13px] leading-[18px] whitespace-nowrap @max-md:flex-wrap @md:h-[18px]">
                      <Link
                        href={r.ownerHref}
                        title={
                          r.projectName
                            ? `Issues in ${r.projectName}`
                            : `Only ${r.appName}`
                        }
                        className="text-ink hover:text-brand flex max-w-full min-w-0 items-center font-medium @md:max-w-[45%] @md:shrink-0"
                        onFocus={() => setAt(i)}
                      >
                        {r.projectName ? (
                          <ScopeTag
                            mark={r.mark}
                            project={r.projectName}
                            app={r.appName}
                            size="sm"
                          />
                        ) : (
                          <AppTag mark={r.mark} name={r.appName} size="sm" />
                        )}
                      </Link>
                      {/* Whole wherever it fits: the category and the culprit
                          give way long before it does, and it is cut only
                          when the row has no room left for it. */}
                      <span
                        className="max-w-full min-w-0 truncate font-mono text-[12.5px] tabular-nums @md:max-w-[50%]"
                        title={r.shortId}
                      >
                        {r.shortId}
                      </span>
                      <span className="hidden min-w-0 shrink-[99] items-center gap-x-3 overflow-hidden @xl:flex">
                        {(r.category || r.culprit) && (
                          <span className="flex min-w-0 items-center gap-x-3 overflow-hidden">
                            {r.category && (
                              <span className="flex shrink-0 items-center gap-1 @max-3xl:hidden">
                                <span
                                  aria-hidden="true"
                                  style={{ background: r.category.color }}
                                  className="inline-block size-1.5 shrink-0 rounded-full"
                                />
                                <span className="truncate">
                                  {r.category.label}
                                </span>
                              </span>
                            )}
                            {r.culprit && (
                              <span className="min-w-0 truncate">
                                {r.culprit}
                              </span>
                            )}
                          </span>
                        )}
                      </span>
                      <Seen first={r.firstSeen} last={r.lastSeen} now={now} />
                    </div>
                  </div>
                </div>
              </td>
              {anySpark && (
                <td className="hidden py-0! md:table-cell">
                  {r.spark && <Spark bars={r.spark} />}
                </td>
              )}
              <td className="font-display text-right text-[16px] font-medium tabular-nums">
                {count(r.events)}
              </td>
              <td
                className={`font-display hidden text-right text-[16px] font-medium tabular-nums sm:table-cell ${r.users === 0 ? "text-muted" : ""}`}
              >
                {count(r.users)}
              </td>
              <td className="hidden text-[14px] capitalize xl:table-cell">
                {r.priority}
              </td>
              <td className="hidden py-0! xl:table-cell">
                {r.assignee ? (
                  <span
                    className="bg-brand-tint text-brand flex size-6 items-center justify-center rounded-full text-[10.5px] font-semibold"
                    title={r.assignee}
                    role="img"
                    aria-label={`Assigned to ${r.assignee}`}
                  >
                    {initials(r.assignee)}
                  </span>
                ) : (
                  // Nobody's: the empty place shows only on the row in hand.
                  <span
                    className="border-rule-strong block size-6 rounded-full border border-dashed opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 group-data-[menu-open=true]:opacity-100"
                    title="Not assigned"
                  >
                    <span className="sr-only">Not assigned</span>
                  </span>
                )}
              </td>
              <td className="py-0! pr-2! pl-0! text-right pointer-coarse:pr-1!">
                <RowMenuButton />
              </td>
            </ContextRow>
          ))}
        </tbody>
      </table>
    </div>
  );
}
