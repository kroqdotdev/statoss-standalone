"use client";

import { useEffect, useRef, useState } from "react";
import type { CheckDetail, DetailCheck } from "@/lib/check-detail";
import type { DeployMarker } from "@/lib/deploys";
import { formatCount, pluralize } from "@/lib/format";

/** Stored errors that say no more than the words already shown for them. */
const PLAIN_ERRORS = new Set([
  "timeout",
  "private address",
  "keyword missing",
  "keyword present",
  "no records",
  "expected record missing",
  "no reply",
  "no ping yet",
  "certificate expired",
]);

/** "14:02:31" in the page's zone. */
function clock(ts: number, tz: string, withDay: boolean): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    ...(withDay ? { day: "numeric", month: "short" } : {}),
  }).format(ts);
}

function resultLine(c: DetailCheck): string {
  if (!c.ok) {
    const what = c.problem ?? "Failed";
    return c.statusCode !== null && !what.includes(String(c.statusCode))
      ? `${what} (${c.statusCode})`
      : what;
  }
  const ms = c.latencyMs === null ? "" : `${formatCount(c.latencyMs)} ms`;
  const code = c.statusCode === null ? "" : String(c.statusCode);
  return [code, ms].filter(Boolean).join(" in ") || "Passed";
}

/**
 * What the second location added, in a clause. A row holds one of three
 * shapes: the second location failed as well (the row is what this side
 * saw, a failure or a slow pass); it got through and its reading was kept
 * (this side failed or was slower); or it got through and this side's
 * faster reading stands.
 */
function secondLine(c: DetailCheck): string | null {
  if (c.second === null) return null;
  const ms =
    c.second.latencyMs === null
      ? ""
      : ` in ${formatCount(c.second.latencyMs)} ms`;
  // A place alone in its region looks again itself.
  if (c.second.location !== null && c.second.location === c.location) {
    if (!c.second.ok) return "Checked again there: failed too";
    return c.second.kept
      ? `Checked again there: got through${ms}, the reading kept`
      : `Checked again there: got through${ms}`;
  }
  const where = c.second.location ?? "The second location";
  if (!c.second.ok)
    return c.ok ? `${where} could not get through` : `${where} saw it fail too`;
  return c.second.kept
    ? `${where} was asked and got through${ms}; its reading is the one kept`
    : `${where} was asked and got through${ms}`;
}

/**
 * "DNS 3 ms, connect 12 ms, TLS 24 ms, first byte 61 ms": where a reading's
 * time went, and for a failure how far it got. Owners also see the
 * address it reached.
 */
function phasesLine(c: DetailCheck): string | null {
  if (c.timing === null) return null;
  const parts = [
    ["DNS", c.timing.dnsMs],
    ["connect", c.timing.connectMs],
    ["TLS", c.timing.tlsMs],
    ["first byte", c.timing.firstByteMs],
  ] as const;
  const said = parts.flatMap(([label, ms]) =>
    ms === null ? [] : [`${label} ${formatCount(ms)} ms`],
  );
  if (!c.ok && c.timing.firstByteMs === null)
    said.push(
      c.timing.connectMs === null ? "no connection" : "no answer in time",
    );
  if (c.address) said.push(`via ${c.address}`);
  return said.length === 0 ? null : said.join(", ");
}

/** "First look from Falkenstein: timed out", when a second place overruled it. */
function firstLine(c: DetailCheck, manyPlaces: boolean): string | null {
  if (c.firstProblem === null) return null;
  const from =
    c.location && manyPlaces ? ` from ${c.location.split(",")[0]}` : "";
  return `First look${from}: ${c.firstProblem.toLowerCase()}`;
}

/** "Europe got through in 104 ms. Asia timed out, from Singapore." */
function othersLine(c: DetailCheck): string | null {
  if (!c.others || c.others.length === 0) return null;
  return c.others
    .map((o) => {
      const from = o.location ? `, from ${o.location.split(",")[0]}` : "";
      if (o.ok)
        return `${o.region} got through${o.latencyMs === null ? "" : ` in ${formatCount(o.latencyMs)} ms`}${from}`;
      return `${o.region}: ${(o.problem ?? "failed").toLowerCase()}${from}`;
    })
    .join(". ");
}

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <dd className="text-[20px] leading-tight font-medium">{value}</dd>
      <dt className="text-muted mt-0.5 text-[12.5px]">{label}</dt>
    </div>
  );
}

/**
 * The checks behind one bar of a strip, in a drawer on the right. Opened by
 * a click or Enter on the bar; closed by Escape, the button or a click
 * outside. The rows are fetched when it opens.
 */
export function CheckDrawer({
  url,
  monitorId,
  name,
  when,
  from,
  to,
  tz,
  deploys,
  incidents = [],
  onClose,
}: {
  /** The endpoint that answers with a CheckDetail. */
  url: string;
  monitorId: string;
  name: string;
  /** The bar's span as the strip words it, e.g. "14:00 to 14:10". */
  when: string;
  from: number;
  to: number;
  tz: string;
  deploys: DeployMarker[];
  /** Incidents that touched the bar. */
  incidents?: Array<{ id: string; title: string; href: string }>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<CheckDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const query = new URLSearchParams({
      monitor: monitorId,
      from: String(from),
      to: String(to),
    });
    fetch(`${url}?${query.toString()}`, { signal: abort.signal })
      .then(async (res) => {
        if (res.status === 429)
          throw new Error("Too many requests. Try again in a minute.");
        if (!res.ok) throw new Error("These checks could not be loaded.");
        setDetail((await res.json()) as CheckDetail);
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        setProblem(
          err instanceof Error
            ? err.message
            : "These checks could not be loaded.",
        );
      });
    return () => abort.abort();
  }, [url, monitorId, from, to]);

  return (
    <dialog
      ref={dialog}
      aria-label={`Checks for ${name}, ${when}`}
      onClose={onClose}
      onClick={(e) => {
        // The dialog element itself is the backdrop; its content sits inside.
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
      className="bg-bg text-ink border-rule m-0 ml-auto h-dvh max-h-none w-[min(27rem,100vw)] max-w-none overflow-y-auto border-l p-0 shadow-[var(--shadow-deep)] backdrop:bg-black/35"
    >
      <CheckDetailPanel
        name={name}
        when={when}
        tz={tz}
        deploys={deploys}
        incidents={incidents}
        withDay={to - from > 24 * 60 * 60 * 1000}
        detail={detail}
        problem={problem}
        onClose={() => dialog.current?.close()}
      />
    </dialog>
  );
}

/**
 * What the drawer shows for one bar: the figures, the locations, the
 * deploys and the checks. A page can also show it in place, with no dialog.
 */
export function CheckDetailPanel({
  name,
  when,
  tz,
  deploys,
  incidents = [],
  withDay,
  detail,
  problem = null,
  onClose,
}: {
  name: string;
  when: string;
  tz: string;
  deploys: DeployMarker[];
  /** Incidents that touched the bar, each linked to its page. */
  incidents?: Array<{ id: string; title: string; href: string }>;
  /** Whether the bar spans more than a day, so times carry the date. */
  withDay: boolean;
  /** Null while it loads. */
  detail: CheckDetail | null;
  problem?: string | null;
  /** Without it there is no Close button: the panel is shown in place. */
  onClose?: () => void;
}) {
  // With one location, "From X" on every row says nothing.
  const manyPlaces = (detail?.locations.length ?? 0) > 1;
  const regions = detail?.regions ?? [];
  const failed = detail ? detail.total - detail.passed : 0;

  return (
    <div className="flex min-h-full flex-col px-5 pb-5 sm:px-6">
      {/* Stays put while a long list scrolls, so Close is always in reach. */}
      <div className="bg-bg sticky top-0 z-10 -mx-5 flex items-start justify-between gap-4 px-5 py-5 sm:-mx-6 sm:px-6">
        <div className="min-w-0">
          <h2 className="page-heading text-[18px] leading-tight font-medium">
            {name}
          </h2>
          <p className="text-muted mt-1 text-[13.5px]">{when}</p>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="text-muted hover:text-ink border-rule-strong flex shrink-0 items-center rounded-md border px-3 py-1.5 text-[13px] pointer-coarse:min-h-11"
          >
            Close
          </button>
        )}
      </div>

      {problem && (
        <p className="text-fail mt-6 text-[14px]" role="alert">
          {problem}
        </p>
      )}
      {!problem && detail === null && (
        <p className="text-muted mt-6 text-[14px]" role="status">
          Loading the checks
        </p>
      )}

      {detail && (
        <>
          <dl className="border-rule mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t pt-5">
            <Figure
              value={formatCount(detail.total)}
              label={
                detail.maintenance > 0
                  ? `Checks, ${formatCount(detail.maintenance)} more during maintenance`
                  : "Checks"
              }
            />
            <Figure
              value={
                failed === 0
                  ? `${formatCount(detail.passed)} passed`
                  : `${formatCount(failed)} failed`
              }
              label={
                failed === 0
                  ? detail.slow > 0
                    ? `${formatCount(detail.slow)} slow`
                    : "all of them"
                  : detail.timeouts > 0
                    ? `${formatCount(detail.timeouts)} timed out`
                    : `of ${formatCount(detail.total)}`
              }
            />
            {detail.latency && (
              <>
                <Figure
                  value={`${formatCount(detail.latency.median)} ms`}
                  label="Median response"
                />
                <Figure
                  value={`${formatCount(detail.latency.min)} to ${formatCount(detail.latency.max)} ms`}
                  label="Fastest to slowest"
                />
              </>
            )}
          </dl>

          {regions.length > 1 && (
            <section className="border-rule mt-5 border-t pt-4">
              <h3 className="page-label text-muted text-[12px] tracking-wide uppercase">
                By region
              </h3>
              <ul className="mt-2 space-y-2 text-[14px]">
                {regions.map((r) => {
                  const failedHere = r.checks - r.passed;
                  return (
                    <li key={r.name}>
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className={`block size-2 rounded-full ${failedHere > 0 ? "bg-fail" : "bg-up"}`}
                          />
                          {r.name}
                        </span>
                        <span
                          className={
                            failedHere > 0 ? "text-fail" : "text-muted"
                          }
                        >
                          {failedHere > 0
                            ? `${formatCount(failedHere)} of ${formatCount(r.checks)} failed`
                            : `${formatCount(r.passed)} passed${r.medianMs === null ? "" : `, median ${formatCount(r.medianMs)} ms`}`}
                        </span>
                      </div>
                      <p className="text-muted pl-4 text-[12.5px]">
                        {r.places.map((p) => p.split(",")[0]).join(", ")}
                      </p>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {manyPlaces && regions.length < 2 && (
            <section className="border-rule mt-5 border-t pt-4">
              <h3 className="page-label text-muted text-[12px] tracking-wide uppercase">
                By location
              </h3>
              <ul className="mt-2 space-y-1.5 text-[14px]">
                {detail.locations.map((l) => (
                  <li
                    key={l.label}
                    className="flex items-baseline justify-between gap-4"
                  >
                    <span>
                      {l.label}
                      {!l.counted && (
                        <span className="text-muted">, up and down only</span>
                      )}
                    </span>
                    <span className="text-muted">
                      median {formatCount(l.medianMs)} ms over{" "}
                      {pluralize(l.checks, "check")}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {incidents.length > 0 && (
            <section className="border-rule mt-5 border-t pt-4">
              <h3 className="page-label text-muted text-[12px] tracking-wide uppercase">
                Incidents
              </h3>
              <ul className="mt-2 space-y-1.5 text-[14px]">
                {incidents.map((i) => (
                  <li key={i.id}>
                    <a href={i.href} className="link">
                      {i.title}
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {deploys.length > 0 && (
            <section className="border-rule mt-5 border-t pt-4">
              <h3 className="page-label text-muted text-[12px] tracking-wide uppercase">
                Deploys
              </h3>
              <ul className="mt-2 space-y-1.5 text-[14px]">
                {deploys.map((d) => (
                  <li
                    key={d.id}
                    className="flex items-baseline justify-between gap-4"
                  >
                    <span>{d.version}</span>
                    <span className="text-muted">
                      {clock(d.ts, tz, withDay)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="border-rule mt-5 border-t pt-4">
            <h3 className="page-label text-muted text-[12px] tracking-wide uppercase">
              {detail.listed === "trouble"
                ? "Checks that did not pass cleanly"
                : detail.listed === "partial"
                  ? "The checks still kept"
                  : "Every check"}
            </h3>
            {detail.listed === "none" ? (
              <p className="text-muted mt-2 text-[13.5px] leading-relaxed">
                The single checks from then are no longer kept. The figures
                above come from the hourly and daily totals.
              </p>
            ) : detail.checks.length === 0 ? (
              <p className="text-muted mt-2 text-[13.5px]">
                {formatCount(detail.passed)} passed, none of them slow.
              </p>
            ) : (
              <ol className="mt-2">
                {detail.checks.map((c) => {
                  const second = secondLine(c);
                  const others = othersLine(c);
                  const phases = phasesLine(c);
                  const first = firstLine(c, manyPlaces);
                  return (
                    <li
                      key={c.ts}
                      className="border-rule grid grid-cols-[auto_1fr] gap-x-3 border-b py-2 text-[13.5px] last:border-b-0"
                    >
                      <span
                        aria-hidden="true"
                        className={`mt-[6px] size-2 rounded-full ${
                          c.maintenance
                            ? "bg-rule-strong"
                            : !c.ok
                              ? c.problem === "Timed out"
                                ? "bg-timeout"
                                : "bg-fail"
                              : c.slow
                                ? "bg-slow"
                                : "bg-up"
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="flex items-baseline justify-between gap-3">
                          <span className={c.ok ? "" : "font-medium"}>
                            {resultLine(c)}
                            {c.slow ? ", slow" : ""}
                            {c.maintenance ? ", during maintenance" : ""}
                          </span>
                          <span className="text-muted shrink-0 tabular-nums">
                            {clock(c.ts, tz, withDay)}
                          </span>
                        </div>
                        {((c.location && manyPlaces && !first) ||
                          first ||
                          second) && (
                          <p className="text-muted mt-0.5 text-[12.5px] leading-snug">
                            {[
                              first ??
                                (c.location && manyPlaces
                                  ? `From ${c.location}`
                                  : null),
                              second,
                            ]
                              .filter(Boolean)
                              .join(". ")}
                          </p>
                        )}
                        {c.firstError && !PLAIN_ERRORS.has(c.firstError) && (
                          <p className="text-muted mt-0.5 text-[12.5px] leading-snug break-words">
                            {c.firstError}
                          </p>
                        )}
                        {phases && (
                          <p className="text-muted mt-0.5 text-[12.5px] leading-snug tabular-nums">
                            {phases}
                          </p>
                        )}
                        {others && (
                          <p className="text-muted mt-0.5 text-[12.5px] leading-snug">
                            {others}.
                          </p>
                        )}
                        {!c.ok && c.error && !PLAIN_ERRORS.has(c.error) && (
                          <p className="text-muted mt-0.5 text-[12.5px] leading-snug break-words">
                            {c.error}
                          </p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
            {detail.listed === "partial" && (
              <p className="text-muted mt-3 text-[12.5px] leading-relaxed">
                The older single checks in this span are no longer kept. The
                figures above come from the hourly and daily totals and cover
                all of it.
              </p>
            )}
            {detail.listed === "trouble" && (
              <p className="text-muted mt-3 text-[12.5px] leading-relaxed">
                {formatCount(detail.passed)} checks passed in this span; a
                shorter range lists every one.
                {detail.checks.length >= 300
                  ? " The latest 300 are shown."
                  : ""}
              </p>
            )}
          </section>

          <p className="text-muted mt-auto pt-6 text-[12px]">Times are {tz}.</p>
        </>
      )}
    </div>
  );
}
