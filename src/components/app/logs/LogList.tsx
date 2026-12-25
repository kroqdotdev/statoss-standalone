"use client";

import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import {
  NO_PENDING,
  TAIL_EVERY_MS,
  listReducer,
  tailMode,
  tailSaid,
  type Line,
} from "@/lib/logs-view";
import { ContextRow } from "@/components/app/Menu";
import type { AppMarkData } from "@/lib/app-mark";
import { LineRow, useDated } from "./LogBits";
import { LinePanel, type PanelTab } from "./LinePanel";

/**
 * The Logs area's list, newest first, on one sheet: a line a row (time,
 * level, service, body), paged older from its last line, with live tail
 * on top. Live tail asks every 2 seconds; while the list is scrolled away
 * from its top, a line is open or new lines wait, they are counted as
 * "N new" instead of shown, and it stops asking while the tab is hidden.
 * A line the tail brings lies on paper for a moment as it arrives; the
 * lines the page came with and the older ones asked for do not.
 */

export interface ListScope {
  /** The apps' ids, comma separated, as the routes take them. */
  apps: string;
  env: string;
  q: string;
  from: number;
  to: number;
}

const UNREACHABLE = "Logs are not available right now. Try again shortly.";
const NONE: ReadonlySet<string> = new Set();

function scopeQuery(s: ListScope, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    apps: s.apps,
    env: s.env,
    q: s.q,
    ...extra,
  }).toString();
}

export function LogList({
  initial,
  more,
  scope,
  tailAfter,
  now,
  appNames,
  appMarks = {},
  projectNames = {},
  path,
  appPaths = {},
  empty,
  listClassName = "",
}: {
  initial: Line[];
  more: boolean;
  scope: ListScope;
  /** Live tail's starting token; null when the window does not end now. */
  tailAfter: string | null;
  now: number;
  /** The team's apps by id, for the rows' titles and the open line. */
  appNames: Record<string, string>;
  /** Their marks, drawn on the rows; none where every line is one app's. */
  appMarks?: Record<string, AppMarkData>;
  /** With every project: each app's project by the app's id, for titles and the open line. */
  projectNames?: Record<string, string>;
  /** The Logs address of the page's scope, where the open line's searches go. */
  path: string;
  /** Where a search of one app goes instead: its project's Logs, by the app's id. */
  appPaths?: Record<string, string>;
  /** Shown when there are no lines. */
  empty: ReactNode;
  /** More for the sheet the lines are on: a height it scrolls within. */
  listClassName?: string;
}) {
  const [state, dispatch] = useReducer(listReducer, {
    lines: initial,
    more,
    pending: NO_PENDING,
  });
  const [live, setLive] = useState(tailAfter !== null);
  const [hidden, setHidden] = useState(false);
  const [away, setAway] = useState(false);
  const [open, setOpen] = useState<{ line: Line; tab: PanelTab } | null>(null);
  const [tailProblem, setTailProblem] = useState<string | null>(null);
  const [older, setOlder] = useState<"idle" | "loading" | string>("idle");
  /** The lines the tail brought last, by id: they arrive on paper. */
  const [arrived, setArrived] = useState<ReadonlySet<string>>(NONE);
  const listed = useRef<ReadonlySet<string>>(NONE);
  useEffect(() => {
    listed.current = new Set(state.lines.map((l) => l.id));
  }, [state.lines]);
  const dated = useDated(state.lines, now);
  const after = useRef(tailAfter);
  const top = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  const mode = tailMode({
    live: live && tailAfter !== null,
    hidden,
    away,
    open: open !== null || state.pending.count > 0,
  });
  const showing = useRef(false);
  useEffect(() => {
    showing.current = mode === "showing";
  }, [mode]);
  const polling = mode === "showing" || mode === "held";
  const tailQuery = scopeQuery(scope);

  // Stops asking while the tab is hidden, and goes on when it is back.
  useEffect(() => {
    const seen = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);

  // Away from the top: the list's top edge is above the window's.
  useEffect(() => {
    const el = top.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) =>
      setAway(!e.isIntersecting && e.boundingClientRect.top < 0),
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let wait = TAIL_EVERY_MS;
      try {
        const res = await fetch(
          `/app/logs/tail?${tailQuery}&after=${encodeURIComponent(after.current ?? "")}`,
          { cache: "no-store" },
        );
        const body = (await res.json()) as {
          logs?: Line[];
          after?: string;
          error?: string;
        };
        if (stopped) return;
        if (res.ok && body.logs && body.after) {
          after.current = body.after;
          setTailProblem(null);
          if (showing.current) {
            // Only lines the list does not hold yet: a row already there
            // must not flash again.
            const fresh = body.logs
              .map((l) => l.id)
              .filter((id) => !listed.current.has(id));
            if (fresh.length > 0) setArrived(new Set(fresh));
          }
          dispatch({ type: "tail", lines: body.logs, show: showing.current });
        } else {
          setTailProblem(body.error ?? UNREACHABLE);
          // Too broad, or a search or apps no longer there: asking again
          // answers the same.
          if (res.status < 500) {
            setLive(false);
            return;
          }
          wait = TAIL_EVERY_MS * 5;
        }
      } catch {
        if (stopped) return;
        setTailProblem(UNREACHABLE);
        wait = TAIL_EVERY_MS * 5;
      }
      if (!stopped) timer = setTimeout(tick, wait);
    };
    timer = setTimeout(tick, TAIL_EVERY_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [polling, tailQuery]);

  const catchUp = () => {
    // The lines that waited arrive together.
    setArrived(new Set(state.pending.lines.map((l) => l.id)));
    dispatch({ type: "catchUp" });
    const el = top.current;
    if (el)
      window.scrollTo({
        top: el.getBoundingClientRect().top + window.scrollY - 96,
      });
  };

  const loadOlder = async () => {
    const last = state.lines[state.lines.length - 1];
    if (!last) return;
    setOlder("loading");
    try {
      const res = await fetch(
        `/app/logs/more?${scopeQuery(scope, {
          from: String(scope.from),
          to: String(scope.to),
          before: last.id,
        })}`,
        { cache: "no-store" },
      );
      const body = (await res.json()) as {
        logs?: Line[];
        more?: boolean;
        error?: string;
      };
      if (!res.ok || !body.logs) {
        setOlder(body.error ?? UNREACHABLE);
        return;
      }
      dispatch({ type: "older", lines: body.logs, more: Boolean(body.more) });
      setOlder("idle");
    } catch {
      setOlder(UNREACHABLE);
    }
  };

  const openLine = (line: Line, tab: PanelTab = "line") => {
    if (document.activeElement instanceof HTMLElement && !open)
      opener.current = document.activeElement;
    setOpen({ line, tab });
  };
  // Focus goes back to what opened the line once the panel is gone, and
  // the page behind it is no longer inert.
  const refocus = useRef(false);
  const close = () => {
    refocus.current = true;
    setOpen(null);
  };
  useEffect(() => {
    if (open !== null || !refocus.current) return;
    refocus.current = false;
    opener.current?.focus();
  }, [open]);

  const said = tailSaid({
    pending: state.pending.count,
    mode,
    problem: tailProblem,
  });

  return (
    <div>
      <div ref={top} aria-hidden="true" className="h-px" />
      <p role="status" className="sr-only">
        {said}
      </p>
      {(tailAfter !== null || state.pending.count > 0) && (
        <div className="mb-2 flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          {tailAfter !== null && (
            <button
              type="button"
              aria-pressed={live}
              onClick={() => {
                setLive((l) => !l);
                setTailProblem(null);
              }}
              className={`btn-sm inline-flex items-center gap-1.5 ${live ? "btn-secondary" : "btn-ghost"}`}
            >
              <span
                aria-hidden="true"
                className={`size-2 rounded-full ${
                  mode === "showing"
                    ? "bg-up animate-pulse"
                    : live
                      ? "bg-timeout"
                      : "bg-faint"
                }`}
              />
              Live
            </button>
          )}
          {mode === "held" && state.pending.count === 0 && (
            <span className="text-muted">Paused</span>
          )}
          {state.pending.count > 0 && (
            <button
              type="button"
              onClick={catchUp}
              className="btn-primary btn-sm tabular-nums"
            >
              {state.pending.count.toLocaleString("en")} new
            </button>
          )}
          {tailProblem && <span className="text-muted">{tailProblem}</span>}
        </div>
      )}
      {state.lines.length === 0 ? (
        empty
      ) : (
        // The ends' rows take the sheet's corners, so an edge or the paper
        // under the pointer does not square them off.
        <ul aria-label="Lines" className={`sheet sheet-list ${listClassName}`}>
          {state.lines.map((l) => (
            <ContextRow
              key={l.id}
              as="li"
              className={
                arrived.has(l.id)
                  ? "animate-[line-in_1200ms_var(--ease-out)]"
                  : undefined
              }
              label={`More for the line at ${l.time}`}
              items={[
                {
                  label: "Open the line",
                  onSelect: () => openLine(l, "line"),
                },
                {
                  label: "Show in context",
                  onSelect: () => openLine(l, "context"),
                },
                { separator: true },
                {
                  label: "Copy the line",
                  onSelect: () => {
                    navigator.clipboard?.writeText(l.body).catch(() => {});
                  },
                },
                {
                  label: "Copy as JSON",
                  onSelect: () => {
                    navigator.clipboard
                      ?.writeText(JSON.stringify(l, null, 2))
                      .catch(() => {});
                  },
                },
              ]}
            >
              <LineRow
                line={l}
                now={now}
                appName={appNames[l.appId]}
                appMark={appMarks[l.appId]}
                projectName={projectNames[l.appId]}
                onOpen={openLine}
                current={open?.line.id === l.id}
                dated={dated}
              />
            </ContextRow>
          ))}
        </ul>
      )}
      {state.more && state.lines.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={loadOlder}
            disabled={older === "loading"}
            className="btn-secondary btn-sm"
          >
            Older lines
          </button>
          {older !== "idle" && older !== "loading" && (
            <span className="text-muted text-[13px]">{older}</span>
          )}
        </div>
      )}
      {open && (
        <LinePanel
          line={open.line}
          tab={open.tab}
          now={now}
          appNames={appNames}
          appMarks={appMarks}
          projectNames={projectNames}
          path={path}
          appPaths={appPaths}
          onOpen={openLine}
          onClose={close}
        />
      )}
    </div>
  );
}
