"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { AppTag, ScopeTag } from "@/components/app/AppMark";
import { CopyButton } from "@/components/app/CopyButton";
import { LevelMark } from "@/components/app/LevelMark";
import type { AppMarkData } from "@/lib/app-mark";
import { LEVEL_NAMES, levelOf, msOf, type Line } from "@/lib/logs-view";
import { useInertBehind, useNarrow } from "./layers";
import { RangeMark, LineRow, LogTime, useDated } from "./LogBits";

/**
 * One line opened beside the list, or over the page on a phone, where it
 * is modal: its body, the issues of its trace, its fields and attributes,
 * its JSON, and, in context, the 25 lines either side of it from its app
 * and service with it marked and in view. The list behind keeps its place.
 * Escape closes it while focus is in it.
 */

export type PanelTab = "line" | "context";

interface Opened {
  line: Line;
  before: Line[];
  after: Line[];
  issues: Array<{
    id: string;
    shortId: string;
    title: string;
    appName: string;
    level: { label: string; color: string; like: string };
    status: string;
  }>;
}

type Got =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ok"; data: Opened };

const UNREACHABLE = "Logs are not available right now. Try again shortly.";
const HOUR = 60 * 60_000;

interface PanelProps {
  line: Line;
  tab: PanelTab;
  now: number;
  appNames: Record<string, string>;
  appMarks?: Record<string, AppMarkData>;
  /** With every project: each app's project, by the app's id. */
  projectNames?: Record<string, string>;
  /** The Logs address of the page's scope, where the trace's search goes. */
  path: string;
  /** Where a search of one app goes instead: its project's Logs. */
  appPaths?: Record<string, string>;
  onOpen: (line: Line, tab: PanelTab) => void;
  onClose: () => void;
}

/** The layer: stays while lines are opened from inside it. */
export function LinePanel(props: PanelProps) {
  const narrow = useNarrow();
  const layer = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useInertBehind(layer, narrow);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    props.onClose();
  };
  return (
    <div
      ref={layer}
      role="dialog"
      aria-modal={narrow ? true : undefined}
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      className="border-rule bg-bg-raised fixed inset-0 z-[55] flex flex-col shadow-[var(--shadow-deep)] lg:left-auto lg:z-40 lg:w-[40rem] lg:border-l"
    >
      <LineView
        key={`${props.line.appId}:${props.line.id}`}
        {...props}
        titleId={titleId}
      />
    </div>
  );
}

/** One line: fetched afresh, its heading focused, each time a line opens. */
function LineView({
  line,
  tab: startTab,
  now,
  appNames,
  appMarks = {},
  projectNames = {},
  path,
  appPaths = {},
  onOpen,
  onClose,
  titleId,
}: PanelProps & { titleId: string }) {
  const [tab, setTab] = useState<PanelTab>(startTab);
  const [got, setGot] = useState<Got>({ state: "loading" });
  const heading = useRef<HTMLHeadingElement>(null);
  const marked = useRef<HTMLLIElement>(null);

  useEffect(() => {
    let live = true;
    fetch(
      `/app/logs/line?app=${encodeURIComponent(line.appId)}&id=${encodeURIComponent(line.id)}`,
      { cache: "no-store" },
    )
      .then(async (res) => {
        const body = (await res.json()) as Opened & { error?: string };
        if (!live) return;
        if (!res.ok)
          setGot({ state: "error", message: body.error ?? UNREACHABLE });
        else setGot({ state: "ok", data: body });
      })
      .catch(() => {
        if (live) setGot({ state: "error", message: UNREACHABLE });
      });
    return () => {
      live = false;
    };
  }, [line.appId, line.id]);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  // In context, the line stays in the middle of its neighbours.
  useEffect(() => {
    if (tab === "context" && got.state === "ok")
      marked.current?.scrollIntoView({ block: "center" });
  }, [tab, got.state]);

  const shown = got.state === "ok" ? got.data.line : line;
  const like = levelOf(shown.severity);
  const at = msOf(shown.time);
  const appName = appNames[shown.appId] ?? shown.appSlug;
  const appMark = appMarks[shown.appId];
  const projectName = projectNames[shown.appId];
  const fields: Array<[string, string, string | null]> = [
    ["Project", projectName ?? "", null],
    ["App", appName, `/app/apps/${shown.appId}`],
    ["Service", shown.service, null],
    ["Environment", shown.environment, null],
    ["Release", shown.release, null],
    ["Source", shown.source, null],
    [
      "Trace",
      shown.traceId,
      shown.traceId
        ? `${path}?${new URLSearchParams({
            q: `trace:${shown.traceId}`,
            apps: "all",
            from: String(at - HOUR),
            to: String(at + HOUR),
          })}`
        : null,
    ],
    ["Span", shown.spanId, null],
    [
      "Pattern",
      shown.pattern,
      `${appPaths[shown.appId] ?? path}?${new URLSearchParams({ q: `pattern:${shown.pattern}`, apps: shown.appId })}`,
    ],
  ];
  const attributes = Object.entries(shown.attributes).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  // The lines around it, oldest to newest as the list below draws them.
  const around =
    got.state === "ok"
      ? [...got.data.before, got.data.line, ...got.data.after]
      : [];
  const dated = useDated(around, now);

  return (
    <>
      <div className="border-rule flex items-start gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2
            id={titleId}
            ref={heading}
            tabIndex={-1}
            className="font-mono text-[14px] font-medium tabular-nums outline-none"
          >
            <LogTime time={shown.time} now={now} />
          </h2>
          <p className="text-muted mt-0.5 flex flex-wrap items-center gap-x-2 text-[13px]">
            <span className="inline-flex items-center gap-1.5">
              <RangeMark like={like} className="size-2" />
              {shown.levelLabel || LEVEL_NAMES[like]}
            </span>
            {appMark && projectName ? (
              <ScopeTag
                mark={appMark}
                project={projectName}
                app={appName}
                size="sm"
              />
            ) : appMark ? (
              <AppTag mark={appMark} name={appName} size="sm" />
            ) : (
              <span>{appName}</span>
            )}
            {shown.service && (
              <span className="break-all">{shown.service}</span>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="btn-ghost btn-sm shrink-0"
          aria-label="Close the line"
        >
          Close
        </button>
      </div>
      <div
        className="border-rule flex gap-1 border-b px-3"
        role="group"
        aria-label="Show"
      >
        {(["line", "context"] as const).map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
            className={`-mb-px border-b-2 px-3 py-2 text-[14px] whitespace-nowrap ${
              tab === t
                ? "border-brand text-ink font-medium"
                : "text-muted hover:text-ink border-transparent"
            }`}
          >
            {t === "line" ? "Line" : "Show in context"}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {tab === "line" ? (
          <div className="space-y-6">
            <pre className="font-mono text-[13px] break-words whitespace-pre-wrap">
              {shown.body}
            </pre>
            {shown.traceId && (
              <section>
                <h3 className="text-[14px] font-medium">
                  Issues in this trace
                </h3>
                {got.state === "loading" ? (
                  <p className="text-muted mt-1 text-[13px]">
                    Loading the issues
                  </p>
                ) : got.state === "error" ? (
                  <p className="text-muted mt-1 text-[13px]">{got.message}</p>
                ) : got.data.issues.length === 0 ? (
                  <p className="text-muted mt-1 text-[13px]">None.</p>
                ) : (
                  <ul className="mt-1.5 space-y-1.5 text-[13.5px]">
                    {got.data.issues.map((i) => (
                      <li key={i.id} className="flex min-w-0 items-start gap-2">
                        <LevelMark
                          like={i.level.like}
                          color={i.level.color}
                          label={i.level.label}
                          className="mt-1.5 size-2.5"
                        />
                        <span className="min-w-0">
                          <Link
                            href={`/app/issues/${i.id}`}
                            className="link break-words"
                          >
                            {i.title}
                          </Link>
                          <span className="text-muted">
                            {" "}
                            {i.shortId}, {i.appName}
                            {i.status !== "unresolved" ? `, ${i.status}` : ""}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
              {fields
                .filter(([, v]) => v !== "")
                .map(([k, v, href]) => (
                  <div key={k} className="contents">
                    <dt className="text-muted">{k}</dt>
                    <dd className="min-w-0 font-mono break-all">
                      {href ? (
                        <Link href={href} className="link">
                          {v}
                        </Link>
                      ) : (
                        v
                      )}
                    </dd>
                  </div>
                ))}
            </dl>
            {attributes.length > 0 && (
              <section>
                <h3 className="text-[14px] font-medium">Attributes</h3>
                {/* Key over value on a phone, side by side from sm up. */}
                <dl className="mt-1.5 grid grid-cols-1 gap-x-3 text-[13px] sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)] sm:gap-y-1">
                  {attributes.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted mt-1.5 font-mono break-all sm:mt-0">
                        {k}
                      </dt>
                      <dd className="min-w-0 font-mono break-all">{v}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            <section>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-[14px] font-medium">JSON</h3>
                <CopyButton text={JSON.stringify(shown, null, 2)} />
              </div>
              <pre className="bg-bg-sunken border-rule mt-2 max-h-[24rem] overflow-auto rounded-md border p-3 font-mono text-[12.5px]">
                {JSON.stringify(shown, null, 2)}
              </pre>
            </section>
          </div>
        ) : got.state === "loading" ? (
          <p className="text-muted text-[13.5px]">Loading the lines</p>
        ) : got.state === "error" ? (
          <p className="text-muted text-[13.5px]">{got.message}</p>
        ) : (
          <>
            <p className="text-muted mb-2 text-[13px]">
              {shown.service ? `${appName}, ${shown.service}` : appName}
            </p>
            {/* The panel is the surface: the rows run to its edges, and
                every line is of the one service named above them. */}
            <ul
              aria-label="Lines around it"
              className="border-rule -mx-4 divide-y divide-[var(--rule)] border-y"
            >
              {got.data.before.map((l) => (
                <li key={l.id}>
                  <LineRow
                    line={l}
                    now={now}
                    onOpen={(x) => onOpen(x, "context")}
                    dated={dated}
                    owner={false}
                  />
                </li>
              ))}
              <li ref={marked}>
                <LineRow
                  line={shown}
                  now={now}
                  onOpen={() => setTab("line")}
                  current
                  dated={dated}
                  owner={false}
                />
              </li>
              {got.data.after.map((l) => (
                <li key={l.id}>
                  <LineRow
                    line={l}
                    now={now}
                    onOpen={(x) => onOpen(x, "context")}
                    dated={dated}
                    owner={false}
                  />
                </li>
              ))}
            </ul>
            {got.data.before.length === 0 && got.data.after.length === 0 && (
              <p className="text-muted mt-2 text-[13px]">
                No lines either side.
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
