"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Fragment,
  useEffect,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from "react";
import type { AppMarkData } from "@/lib/app-mark";
import { AppMark } from "./AppMark";
import { Folded } from "./FilterFold";
import {
  DEFAULT_RANGE,
  FILTER_COOKIE,
  RANGES,
  filterQuery,
  type AppPick,
  type Filter,
  type Range,
} from "@/lib/filters";

/**
 * Apps, environment and time, above Issues, Events, Releases, Logs and
 * Dashboards. Each change goes into the address; the environment and the
 * range are also kept in a cookie, so the next screen opens with them. The
 * apps are the address's alone. The bar shows a change at once, while the
 * page under it loads; its list of apps closes on Escape, with focus back
 * on its button, and is dimmed and marked busy while a change is on its
 * way. In that list an app's name shows it alone, in one click; its
 * checkbox adds it to the ones shown or takes it away.
 *
 * On a phone a list's bar folds (FilterFold): the apps stay, and the
 * environment and the range go behind one "Filters" control, which counts
 * the filters behind it that differ from their defaults and says what they
 * are. It is a <details>, so it opens without script and from the
 * keyboard, and it stays open while a range or an environment is picked:
 * those change the address in place. A search sent loads the page anew,
 * with the control closed over the list.
 */

interface BarApp {
  id: string;
  name: string;
  starred: boolean;
  mark?: AppMarkData;
  /** With every project: the project it is in, which the list groups by. */
  group?: string;
}

/** The range the cookie holds now, for an area that keeps its own. */
function savedRange(): string | undefined {
  const raw = document.cookie
    .split("; ")
    .find((c) => c.startsWith(`${FILTER_COOKIE}=`));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(
      decodeURIComponent(raw.slice(FILTER_COOKIE.length + 1)),
    ) as { range?: unknown };
    return typeof parsed.range === "string" ? parsed.range : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keeps the environment and the range for the next screen. The apps are
 * never kept: they are the address's. An area with its own ranges leaves
 * the range that is there.
 */
function save(f: Filter, ownRange: boolean): void {
  const value = encodeURIComponent(
    JSON.stringify({
      env: f.env,
      range: ownRange ? savedRange() : f.range,
    }),
  );
  document.cookie = `${FILTER_COOKIE}=${value}; path=/app; max-age=${60 * 60 * 24 * 90}; samesite=lax`;
}

function appsLabel(pick: AppPick, apps: BarApp[]): string {
  if (pick === "all") return "All apps";
  if (pick === "my") return "My apps";
  if (pick.length === 1)
    return apps.find((a) => a.id === pick[0])?.name ?? "1 app";
  return `${pick.length} apps`;
}

export function FilterBar({
  filter,
  apps,
  environments,
  appPicker = true,
  ranges,
  windowed = false,
  behind,
}: {
  filter: Filter;
  apps: BarApp[];
  environments: string[];
  /** Off on a page about one app, where a choice of apps changes nothing. */
  appPicker?: boolean;
  /**
   * An area's own ranges (Logs): offered instead of the shared ones and
   * kept out of the cookie. `current` is null under a window of its own,
   * which picking a range ends.
   */
  ranges?: {
    options: readonly string[];
    fallback: string;
    current: string | null;
  };
  /**
   * The shared ranges under a window of the page's own (Explore's chart):
   * none is shown picked, and picking one ends the window.
   */
  windowed?: boolean;
  /**
   * Folds the bar on a phone, inside a FILTER_ROW: what the screen's own
   * folded filters say where they differ from their defaults ("First
   * seen", "Warning"), none of them as []. Left out, nothing folds.
   */
  behind?: readonly string[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [openApps, setOpenApps] = useState(false);
  const [pending, startNav] = useTransition();
  const box = useRef<HTMLDivElement>(null);
  const appsButton = useRef<HTMLButtonElement>(null);

  // The cookie follows the environment and range shown, for the next screen.
  const own = ranges !== undefined;
  useEffect(() => save(filter, own), [filter, own]);

  useEffect(() => {
    if (!openApps) return;
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node))
        setOpenApps(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const inside = box.current?.contains(document.activeElement);
      setOpenApps(false);
      if (inside) appsButton.current?.focus();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [openApps]);

  const [shown, setShown] = useOptimistic(filter);
  const [ownRange, setOwnRange] = useOptimistic(ranges?.current ?? null);
  const [inWindow, setInWindow] = useOptimistic(windowed);
  const apply = (
    next: Filter,
    range?: string,
    ranged = range !== undefined,
  ) => {
    save(next, own);
    // The page's own parameters (a tab, a search) stay; the list starts
    // again from its first page.
    const query = new URLSearchParams(searchParams.toString());
    for (const key of ["apps", "env", "page", "view", "before", "after"])
      query.delete(key);
    if (!own) query.delete("range");
    for (const [k, v] of new URLSearchParams(filterQuery(next).slice(1)))
      if (k !== "range" || !own) query.set(k, v);
    // A range picked ends a window of the page's own.
    if (ranged) for (const key of ["from", "to"]) query.delete(key);
    if (ranges && range !== undefined) {
      query.delete("range");
      if (range !== ranges.fallback) query.set("range", range);
    }
    const search = query.toString();
    startNav(() => {
      setShown(next);
      if (ranged) setInWindow(false);
      if (range !== undefined) setOwnRange(range);
      router.replace(`${pathname}${search ? `?${search}` : ""}`, {
        scroll: false,
      });
    });
  };

  // With every project the list is by project, then name; inside one,
  // the starred first.
  const grouped = apps.some((a) => a.group !== undefined);
  const ordered = [...apps].sort((a, b) =>
    grouped
      ? (a.group ?? "").localeCompare(b.group ?? "") ||
        a.name.localeCompare(b.name)
      : Number(b.starred) - Number(a.starred) || a.name.localeCompare(b.name),
  );
  const picked = new Set(Array.isArray(shown.apps) ? shown.apps : []);
  /** Around the environment and the range: folded on a phone, or nothing. */
  const Fold = behind ? Folded : Fragment;
  /** The one app shown alone, if the pick is that. */
  const only =
    Array.isArray(shown.apps) && shown.apps.length === 1 ? shown.apps[0] : null;
  const onlyApp = only ? apps.find((a) => a.id === only) : undefined;

  // What "Filters" says on a phone: how many of the filters behind it
  // differ from their defaults, then the range, the environment and the
  // screen's own. A window of the page's own picks no range.
  const range = own ? ownRange : inWindow ? null : shown.range;
  const said = [range, shown.env, ...(behind ?? [])].filter((x): x is string =>
    Boolean(x),
  );
  const changed =
    Number(range !== null && range !== (ranges?.fallback ?? DEFAULT_RANGE)) +
    Number(shown.env !== null) +
    (behind?.length ?? 0);

  return (
    <div
      // Folded, its controls are laid out by the row it is in.
      className={`flex flex-wrap items-center gap-2 ${behind ? "max-sm:contents" : ""}`}
      role="group"
      aria-label="Filters"
      aria-busy={pending}
    >
      {appPicker && (
        <div ref={box} className="relative">
          <button
            ref={appsButton}
            type="button"
            aria-haspopup="true"
            aria-expanded={openApps}
            onClick={() => setOpenApps((o) => !o)}
            className="btn-secondary btn-sm max-w-[16rem] min-w-[8.5rem] justify-between"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {onlyApp?.mark && <AppMark mark={onlyApp.mark} size="sm" />}
              <span className="truncate">{appsLabel(shown.apps, apps)}</span>
            </span>
            <span aria-hidden="true" className="text-muted ml-2">
              ▾
            </span>
          </button>
          {openApps && (
            <div
              aria-busy={pending}
              className={`border-rule bg-bg-raised absolute left-0 z-20 mt-1 w-[17rem] max-w-[calc(100vw-2rem)] rounded-lg border p-1.5 shadow-[var(--shadow)] transition-opacity ${
                pending ? "opacity-60" : ""
              }`}
            >
              {(["all", "my"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => {
                    apply({ ...shown, apps: p });
                    setOpenApps(false);
                  }}
                  // A row of the list, as the apps under it are: the pick
                  // in force is selected, never tinted.
                  className={`sheet-row block w-full rounded-md px-2.5 py-1.5 text-left text-[14px] ${
                    shown.apps === p ? "sheet-row-selected" : ""
                  }`}
                >
                  {p === "all" ? "All apps" : "My apps"}
                  <span className="text-muted ml-2 text-[12.5px]">
                    {p === "all" ? `${apps.length}` : "starred"}
                  </span>
                </button>
              ))}
              <div className="border-rule my-1 border-t" />
              <div className="max-h-[16rem] overflow-y-auto">
                {ordered.map((a, i) => (
                  <Fragment key={a.id}>
                    {grouped && a.group !== ordered[i - 1]?.group && (
                      <p className="text-muted truncate px-2.5 pt-2 pb-0.5 text-[12.5px] font-medium first:pt-1">
                        {a.group}
                      </p>
                    )}
                    <div
                      className={`sheet-row flex items-center rounded-md text-[14px] ${
                        only === a.id ? "sheet-row-selected" : ""
                      }`}
                    >
                      <label className="flex cursor-pointer items-center self-stretch py-1.5 pr-1.5 pl-2.5 pointer-coarse:min-h-11 pointer-coarse:px-3">
                        <input
                          type="checkbox"
                          checked={picked.has(a.id)}
                          aria-label={`Show ${a.name} with the others picked`}
                          onChange={(e) => {
                            const next = new Set(picked);
                            if (e.target.checked) next.add(a.id);
                            else next.delete(a.id);
                            apply({
                              ...shown,
                              apps: next.size > 0 ? [...next] : "all",
                            });
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        aria-current={only === a.id ? "true" : undefined}
                        aria-label={`Only ${a.name}${a.starred ? ", starred" : ""}`}
                        onClick={() => {
                          apply({ ...shown, apps: [a.id] });
                          setOpenApps(false);
                          // The list is gone: focus goes back to its button.
                          appsButton.current?.focus();
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-2.5 pl-1 text-left pointer-coarse:min-h-11"
                      >
                        {a.mark && <AppMark mark={a.mark} />}
                        <span className="min-w-0 flex-1 truncate">
                          {a.name}
                        </span>
                        {a.starred && (
                          <span
                            className="text-brand text-[12px]"
                            aria-hidden="true"
                          >
                            ★
                          </span>
                        )}
                      </button>
                    </div>
                  </Fragment>
                ))}
                {apps.length === 0 && (
                  <p className="text-muted px-2.5 py-1.5 text-[13.5px]">
                    No apps yet.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {behind && (
        <details
          data-filters-more
          className="group/more min-w-[6.5rem] flex-1 basis-0 sm:hidden"
        >
          <summary className="btn-secondary btn-sm w-fit max-w-full list-none justify-start gap-1.5 [&::-webkit-details-marker]:hidden">
            {/* The spaces are for the name read out; the gap sets them apart. */}
            Filters{" "}
            {changed > 0 && <span className="tabular-nums">{changed}</span>}{" "}
            {said.length > 0 && (
              <span className="text-muted min-w-0 truncate font-normal">
                {said.join(", ")}
              </span>
            )}
            <span
              aria-hidden="true"
              className="text-muted ml-0.5 group-open/more:rotate-180"
            >
              ▾
            </span>
          </summary>
        </details>
      )}
      <Fold>
        <label className="sr-only" htmlFor="filter-env">
          Environment
        </label>
        <select
          id="filter-env"
          value={shown.env ?? ""}
          onChange={(e) => apply({ ...shown, env: e.target.value || null })}
          className="field h-8 w-auto py-0 text-[14px]"
        >
          <option value="">All environments</option>
          {environments.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
        <div
          className="border-rule bg-bg-sunken inline-flex gap-0.5 rounded-[9px] border p-[3px]"
          role="radiogroup"
          aria-label="Time"
        >
          {(ranges?.options ?? RANGES).map((r) => {
            const on = range === r;
            return (
              <button
                key={r}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() =>
                  own
                    ? apply(shown, r)
                    : apply({ ...shown, range: r as Range }, undefined, true)
                }
                className={`rounded-md px-2.5 py-1 text-[13px] font-medium tabular-nums transition-colors pointer-coarse:min-h-10 ${
                  on
                    ? "bg-bg-raised text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                    : "text-muted hover:text-ink"
                }`}
              >
                {r}
              </button>
            );
          })}
        </div>
      </Fold>
    </div>
  );
}
