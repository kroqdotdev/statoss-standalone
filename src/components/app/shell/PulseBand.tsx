import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { LocalTime } from "@/components/LocalTime";
import { formatDuration, pluralize } from "@/lib/format";
import { calmOf, type Pulse, type Slot } from "@/lib/shell";

/**
 * Across the top of every dashboard page: the last day of every monitor as
 * one strip, each ten minutes coloured by the worst check in it, and one
 * line on what is wrong now, with links into it. Quiet when all is well.
 */

const SLOT_CLASS: Record<Slot, string> = {
  f: "bg-fail",
  t: "bg-timeout",
  s: "bg-slow",
  u: "bg-up-soft",
  n: "bg-none",
};

const SLOT_WORD: Record<Slot, string> = {
  f: "failed checks",
  t: "timeouts",
  s: "slow checks",
  u: "all up",
  n: "no checks",
};

/** The strip for a screen reader: how many of its slots had trouble. */
export function told(slots: Slot[]): string {
  const n = (k: Slot) => slots.filter((s) => s === k).length;
  const parts = (["f", "t", "s"] as const)
    .filter((k) => n(k) > 0)
    .map(
      (k) => `${SLOT_WORD[k]} in ${n(k)} of ${slots.length} ten-minute spells`,
    );
  if (parts.length > 0) return parts.join(", ");
  return n("u") > 0 ? SLOT_WORD.u : "no checks yet";
}

function Seg({ children }: { children: ReactNode }) {
  return (
    <span className="border-rule-strong flex items-center gap-1.5 border-l px-3.5 leading-tight first:border-l-0 first:pl-0 max-lg:border-l-0 max-lg:pr-3 max-lg:pl-0">
      {children}
    </span>
  );
}

function Dot({ tone }: { tone: "fail" | "slow" | "up" | "maintenance" }) {
  const c =
    tone === "fail"
      ? "bg-fail ring-fail-tint ring-[3px]"
      : tone === "slow"
        ? "bg-slow"
        : tone === "maintenance"
          ? "bg-transparent ring-2 ring-inset ring-slow"
          : "bg-up";
  return (
    <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${c}`} />
  );
}

export function PulseBand({ pulse, now }: { pulse: Pulse; now: number }) {
  const hasStrip = pulse.slots.length > 0;
  if (!hasStrip && pulse.onCall === null) return null;
  const down = pulse.down.slice(0, 2);
  const moreDown = pulse.down.length - down.length;
  const slow = pulse.slow.slice(0, 1);
  const moreSlow = pulse.slow.length - slow.length;
  const { up, calm } = calmOf(pulse);
  // "No open alerts" needs only that nothing is down or slow; calm also
  // needs a monitor that has had a check.
  const quiet = pulse.down.length === 0 && pulse.slow.length === 0;
  const held = pulse.maintenance;
  return (
    <div className="border-rule bg-bg/90 sticky top-0 z-20 border-b backdrop-blur-md print:hidden">
      {hasStrip && (
        <Link
          href="/app"
          aria-label="Now: the last 24 hours of every monitor"
          className="flex h-[9px] gap-px"
        >
          {pulse.slots.map((s, i) => (
            <span key={i} className={`min-w-0 flex-1 ${SLOT_CLASS[s]}`} />
          ))}
        </Link>
      )}
      {hasStrip && (
        <p className="sr-only">The last 24 hours: {told(pulse.slots)}.</p>
      )}
      <div className="mx-auto flex max-w-[72rem] flex-wrap items-center gap-y-1 px-5 py-2 text-[14px] sm:px-8">
        {down.map((t) => (
          <Seg key={t.monitorId}>
            <Dot tone="fail" />
            <Link href={`/app/${t.pageId}`} className="hover:underline">
              <strong className="font-semibold">{t.name} down</strong>{" "}
              {formatDuration(now - t.since)}
            </Link>
          </Seg>
        ))}
        {moreDown > 0 && (
          <Seg>
            <Link href="/app" className="hover:underline">
              {moreDown} more down
            </Link>
          </Seg>
        )}
        {slow.map((t) => (
          <Seg key={t.monitorId}>
            <Dot tone="slow" />
            <Link href={`/app/${t.pageId}`} className="hover:underline">
              {t.name} slow {formatDuration(now - t.since)}
            </Link>
          </Seg>
        ))}
        {moreSlow > 0 && (
          <Seg>
            <Link href="/app" className="hover:underline">
              {moreSlow} more slow
            </Link>
          </Seg>
        )}
        {held.length > 0 && (
          <Seg>
            <Dot tone="maintenance" />
            {held.length === 1 ? (
              <Link href={`/app/${held[0].pageId}`} className="hover:underline">
                {held[0].name} in maintenance until{" "}
                <LocalTime ts={held[0].until} style="when" now={now} />
              </Link>
            ) : (
              <Link href="/app/projects" className="hover:underline">
                {held.length} monitors in maintenance
              </Link>
            )}
          </Seg>
        )}
        {calm && up > 0 && (
          <Seg>
            <Dot tone="up" />
            {up < pulse.monitors
              ? `${up} of ${pulse.monitors} monitors up`
              : pulse.monitors === 1
                ? "The monitor is up"
                : `All ${pulse.monitors} monitors up`}
          </Seg>
        )}
        {pulse.waiting > 0 && (
          <Seg>
            <span className="text-muted">
              {calm && up > 0
                ? `${pulse.waiting} waiting for a first check`
                : `${pluralize(pulse.waiting, "monitor")} waiting for a first check`}
            </span>
          </Seg>
        )}
        {pulse.unacknowledged !== null && pulse.unacknowledged > 0 && (
          <Seg>
            <Link href="/app/on-call" className="hover:underline">
              <strong className="font-semibold">
                {pulse.unacknowledged}{" "}
                {pulse.unacknowledged === 1 ? "alert" : "alerts"}
              </strong>{" "}
              not acknowledged
            </Link>
          </Seg>
        )}
        {pulse.unacknowledged === 0 && quiet && (
          <Seg>
            <span className="text-muted">No open alerts</span>
          </Seg>
        )}
        {pulse.onCall !== null && pulse.onCall.length > 0 && (
          <Seg>
            <span className="text-muted">
              On call:{" "}
              {pulse.onCall.length === 1 ? (
                <>
                  {pulse.onCall[0].name}
                  {pulse.onCall[0].until !== null && (
                    <>
                      {" "}
                      until{" "}
                      <LocalTime
                        ts={pulse.onCall[0].until}
                        style="weekdayClock"
                      />
                    </>
                  )}
                </>
              ) : (
                pulse.onCall.map((o, i) => (
                  <Fragment key={o.schedule}>
                    {i > 0 && ", "}
                    {o.name}
                  </Fragment>
                ))
              )}
            </span>
          </Seg>
        )}
        {hasStrip && (
          <span className="text-muted ml-auto hidden pl-4 text-[12px] lg:inline">
            Last 24 hours
          </span>
        )}
      </div>
    </div>
  );
}
